/**
 * Cloudflare Worker: CC Orchestrations Mission Control Fleet Dashboard
 * Hosted at https://cc-orchestrations.<domain> behind wildcard Cloudflare Access (*.<domain>).
 *
 * Features:
 *  - Auto-discovers all active rw-* Cloudflare Tunnels in the org's account
 *  - Probes /health, /orchestration/status, and /github-auth/status in parallel
 *  - Live 1s ticking dual clocks (Orchestrator vs Claude Code), urgency color-coding,
 *    model & effort, per-turn token usage, context fill meter, 24h/48h/7d turn counts,
 *    live PreToolUse activity, icon-tagged back-and-forth chat ticker, Barge-In Pause/Resume,
 *    and inline Operator Feedback replies (waiting_operator)
 *  - Smart adaptive AJAX polling (5s while active/attention, 15s when idle) + (N) tab alert
 */

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function cleanDomain(raw = '') {
  return String(raw || '').trim().replace(/^\*\./, '').replace(/\/+$/, '');
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
    },
  });
}

export async function deriveWorkerToken(baseSecret, slug) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(baseSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(slug));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isAuthorizedRequest(request, env) {
  if (env.ALLOW_UNAUTHENTICATED === '1') return true;
  if (request.headers.get('cf-access-jwt-assertion')) return true;
  return false;
}

async function fetchJsonWithTimeout(url, headers = {}, method = 'GET', body = undefined, timeoutMs = 5000) {
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    init.body = body;
  }
  const res = await fetch(url, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

export async function listWorkerTunnels(env) {
  const accountId = String(env.CF_ACCOUNT_ID || '').trim();
  const apiToken = String(env.CF_API_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
  if (!accountId || !apiToken) {
    throw new Error('Missing required Cloudflare Worker configuration (CF_ACCOUNT_ID or CF_API_TOKEN secret).');
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?is_deleted=false&per_page=100`;
  const res = await fetchJsonWithTimeout(url, {
    Authorization: `Bearer ${apiToken}`,
    Accept: 'application/json',
  }, 'GET', undefined, 8000);

  if (!res.ok || !res.data?.success) {
    const cfMsg = res.data?.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    throw new Error(`Cloudflare Tunnel API failed: ${cfMsg}`);
  }

  const tunnels = Array.isArray(res.data.result) ? res.data.result : [];
  return tunnels
    .filter((t) => typeof t?.name === 'string' && t.name.startsWith('rw-'))
    .map((t) => ({
      slug: t.name.slice(3),
      tunnelName: t.name,
      tunnelId: t.id || '',
      tunnelStatus: t.status || 'unknown',
      createdAt: t.created_at || '',
    }))
    .filter((t) => VALID_SLUG_RE.test(t.slug));
}

export async function probeWorker(tunnel, env) {
  const domain = cleanDomain(env.CF_DOMAIN);
  const workerBase = `https://${tunnel.slug}.${domain}`;
  const cfHeaders = {};
  if (env.CF_ACCESS_CLIENT_ID) cfHeaders['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID;
  if (env.CF_ACCESS_CLIENT_SECRET) cfHeaders['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET;

  const fullMode = Boolean(env.MCP_BASE_SECRET);
  let authHeaders = cfHeaders;
  if (fullMode) {
    const token = await deriveWorkerToken(env.MCP_BASE_SECRET, tunnel.slug);
    authHeaders = { ...cfHeaders, Authorization: `Bearer ${token}` };
  }

  const [healthRes, orchRes, ghRes] = await Promise.allSettled([
    fetchJsonWithTimeout(`${workerBase}/health`, cfHeaders, 'GET', undefined, 4500),
    fullMode
      ? fetchJsonWithTimeout(`${workerBase}/orchestration/status`, authHeaders, 'GET', undefined, 4500)
      : Promise.resolve(null),
    fullMode
      ? fetchJsonWithTimeout(`${workerBase}/github-auth/status`, authHeaders, 'GET', undefined, 4500)
      : Promise.resolve(null),
  ]);

  const healthOk = healthRes.status === 'fulfilled'
    && healthRes.value?.ok === true
    && healthRes.value?.data?.ok === true;

  const orchData = orchRes.status === 'fulfilled' && orchRes.value?.ok ? orchRes.value.data : null;
  const ghData = ghRes.status === 'fulfilled' && ghRes.value?.ok ? ghRes.value.data : null;

  const operatorFeedback = orchData?.operatorFeedback || {
    waiting: false,
    id: '',
    question: '',
    requestedAt: '',
    requestedBy: '',
    reply: '',
    repliedAt: '',
  };

  const telemetry = orchData?.telemetry || {
    orchestrator: { name: '', model: '', effort: '', lastSentAt: '', lastSender: '' },
    claude: {
      model: '',
      effort: '',
      lastReplyAt: '',
      lastTurnStartedAt: '',
      currentTool: '',
      currentToolTarget: '',
      currentToolAt: '',
      contextLimit: 200000,
      contextUsed: 0,
      contextPct: 0,
      lastTurnTokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 },
    },
    rolling: { turns24h: 0, turns48h: 0, turns7d: 0, tokens24h: 0, tokens48h: 0, tokens7d: 0 },
    recentMessages: [],
  };

  const policy = orchData?.policy || { priority: 'P2', maxTurnsPerHour: 0, maxTokensPerHour: 0, boostUntil: '' };
  const rationing = orchData?.rationing || {
    priority: policy.priority || 'P2',
    planMode: 'normal',
    allowed: true,
    throttled: false,
    retryAfterSec: 0,
    reason: '',
    boosted: false,
    boostUntil: '',
    turns1h: 0,
    tokens1h: 0,
    effectiveMaxTurnsPerHour: 20,
    effectiveMaxTokensPerHour: 0,
    weeklyPace: null,
  };

  return {
    slug: tunnel.slug,
    tunnelName: tunnel.tunnelName,
    tunnelStatus: tunnel.tunnelStatus,
    online: healthOk,
    fullStatusAvailable: Boolean(orchData),
    claudeState: orchData?.state || (healthOk ? 'unknown' : 'offline'),
    claudeActivity: orchData?.claudeActivity || (healthOk ? 'unknown' : 'offline'),
    orchestrationPaused: Boolean(orchData?.orchestrationPaused),
    pausedReason: orchData?.pausedReason || '',
    pausedAt: orchData?.pausedAt || '',
    lastSessionId: orchData?.lastSessionId || '',
    promptMessage: orchData?.promptMessage || '',
    operatorFeedback,
    policy,
    rationing,
    telemetry,
    githubConnected: ghData ? Boolean(ghData.connected) : null,
    githubAccount: ghData?.account || '',
    urls: {
      terminal: `${workerBase}/terminal`,
      control: `${workerBase}/control`,
      githubAuth: `${workerBase}/github-auth`,
    },
  };
}

function workerUrgencyRank(w) {
  if (!w.online) return 5;
  if (w.operatorFeedback?.waiting || w.claudeState === 'waiting_operator' || w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input') {
    return 0;
  }
  if (w.claudeActivity === 'working' && !w.orchestrationPaused) return 1;
  if (w.orchestrationPaused) return 2;
  if (w.claudeActivity === 'idle') return 3;
  return 4;
}

export async function handleFleetApi(env) {
  const domain = cleanDomain(env.CF_DOMAIN);
  const org = String(env.ORG_NAME || '').trim();
  const missing = [];
  if (!env.CF_ACCOUNT_ID) missing.push('CF_ACCOUNT_ID');
  if (!domain) missing.push('CF_DOMAIN');
  if (!env.CF_API_TOKEN) missing.push('CF_API_TOKEN');
  if (!env.CF_ACCESS_CLIENT_ID) missing.push('CF_ACCESS_CLIENT_ID');
  if (!env.CF_ACCESS_CLIENT_SECRET) missing.push('CF_ACCESS_CLIENT_SECRET');

  if (missing.length > 0) {
    return jsonResponse({
      ok: false,
      error: `Fleet dashboard is missing required bindings/secrets: ${missing.join(', ')}. Run ./scripts/deploy-fleet-dashboard.sh to sync secrets from Google Secret Manager.`,
      missing,
      org,
      domain,
      workers: [],
    }, 503);
  }

  try {
    const tunnels = await listWorkerTunnels(env);
    const workers = await Promise.all(tunnels.map((t) => probeWorker(t, env)));
    workers.sort((a, b) => {
      const ra = workerUrgencyRank(a);
      const rb = workerUrgencyRank(b);
      if (ra !== rb) return ra - rb;
      return a.slug.localeCompare(b.slug);
    });

    const attentionCount = workers.filter((w) => w.online && workerUrgencyRank(w) === 0).length;
    const workingCount = workers.filter((w) => w.online && w.claudeActivity === 'working').length;
    const fleetRolling = workers.reduce((acc, w) => {
      const r = w.telemetry?.rolling || {};
      acc.turns24h += Number(r.turns24h || 0);
      acc.turns48h += Number(r.turns48h || 0);
      acc.turns7d += Number(r.turns7d || 0);
      acc.tokens24h += Number(r.tokens24h || 0);
      acc.tokens7d += Number(r.tokens7d || 0);
      return acc;
    }, { turns24h: 0, turns48h: 0, turns7d: 0, tokens24h: 0, tokens7d: 0 });

    // Pick the freshest Claude planUsage & Orchestrator planUsage across active workers
    let fleetClaudePlan = null;
    let fleetClaudePlanTs = 0;
    let fleetOrchPlan = null;
    let fleetOrchPlanTs = 0;
    let fleetPlanMode = 'normal';
    let fleetWeeklyPace = null;
    for (const w of workers) {
      const cp = w.telemetry?.claude?.planUsage;
      if (cp && (cp.fiveHourPct !== null || cp.sevenDayPct !== null)) {
        const ts = cp.updatedAt ? Date.parse(cp.updatedAt) : 1;
        if (ts >= fleetClaudePlanTs) {
          fleetClaudePlanTs = ts;
          fleetClaudePlan = cp;
          fleetPlanMode = w.rationing?.planMode || 'normal';
          fleetWeeklyPace = w.rationing?.weeklyPace || null;
        }
      }
      const op = w.telemetry?.orchestrator?.planUsage;
      if (op && (op.fiveHourPct !== null || op.sevenDayPct !== null)) {
        const ts = op.updatedAt ? Date.parse(op.updatedAt) : 1;
        if (ts >= fleetOrchPlanTs) {
          fleetOrchPlanTs = ts;
          fleetOrchPlan = { name: w.telemetry?.orchestrator?.name || 'Codex', ...op };
        }
      }
    }

    return jsonResponse({
      ok: true,
      org,
      domain,
      mode: env.MCP_BASE_SECRET ? 'full' : 'lite',
      checkedAt: new Date().toISOString(),
      onlineCount: workers.filter((w) => w.online).length,
      totalCount: workers.length,
      attentionCount,
      workingCount,
      fleetRolling,
      fleetPlan: {
        claude: fleetClaudePlan,
        planMode: fleetPlanMode,
        weeklyPace: fleetWeeklyPace,
        orchestrator: fleetOrchPlan,
      },
      workers,
    });
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      org,
      domain,
      workers: [],
    }, 502);
  }
}

export async function handleWorkerAction(request, env, slug, action) {
  if ((request.headers.get('x-requested-with') || '').toLowerCase() !== 'fetch') {
    return jsonResponse({ ok: false, error: 'Missing X-Requested-With: fetch header' }, 403);
  }
  if (!VALID_SLUG_RE.test(slug)) {
    return jsonResponse({ ok: false, error: 'Invalid worker slug' }, 400);
  }
  if (!env.MCP_BASE_SECRET) {
    return jsonResponse({ ok: false, error: 'Worker actions require Full Live Status mode (MCP_BASE_SECRET).' }, 501);
  }

  let bodyObj = {};
  try {
    const raw = await request.text();
    if (raw.trim()) bodyObj = JSON.parse(raw);
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const domain = cleanDomain(env.CF_DOMAIN);
  const token = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
  const endpoint = action === 'feedback-reply'
    ? `https://${slug}.${domain}/orchestration/feedback-reply`
    : (action === 'policy'
        ? `https://${slug}.${domain}/orchestration/policy`
        : `https://${slug}.${domain}/orchestration/${action}`);

  let payload = { source: 'fleet-dashboard' };
  if (action === 'feedback-reply') {
    payload = {
      reply: typeof bodyObj.reply === 'string' ? bodyObj.reply : '',
      approve: Boolean(bodyObj.approve),
      repliedBy: 'fleet-dashboard',
    };
  } else if (action === 'policy') {
    payload = {
      priority: bodyObj.priority,
      maxTurnsPerHour: bodyObj.maxTurnsPerHour,
      maxTokensPerHour: bodyObj.maxTokensPerHour,
      boostMinutes: bodyObj.boostMinutes,
      clearBoost: Boolean(bodyObj.clearBoost),
    };
  }

  const res = await fetchJsonWithTimeout(
    endpoint,
    {
      'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
      'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    'POST',
    JSON.stringify(payload),
    6000
  );

  if (!res.ok) {
    return jsonResponse({
      ok: false,
      error: res.data?.error || `Worker '${slug}' returned HTTP ${res.status}`,
    }, res.status || 502);
  }
  return jsonResponse({ ok: true, ...res.data });
}

function renderDashboardHtml(env) {
  const domain = cleanDomain(env.CF_DOMAIN) || 'mytunnels.fyi';
  const org = String(env.ORG_NAME || '').trim();
  const baseTitle = org ? `CC Orchestrations — ${org}` : 'CC Orchestrations';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(baseTitle)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      margin: 0;
      padding: 24px 16px 56px;
    }
    .wrap { max-width: 1180px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid #21262d;
    }
    h1 { font-size: 22px; margin: 0 0 8px; letter-spacing: -0.015em; display: flex; align-items: center; gap: 10px; }
    .sub { font-size: 13px; color: #8b949e; display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
    .controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      padding: 3px 9px;
      border-radius: 999px;
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
      white-space: nowrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      font-weight: 600;
      padding: 3px 9px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .badge.ok { background: #23863626; color: #7ee787; border: 1px solid #2ea043; }
    .badge.blue { background: #1f6feb2e; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.warn { background: #d2992233; color: #e3b341; border: 1px solid #d29922; }
    .badge.purple { background: #8957e533; color: #d2a8ff; border: 1px solid #8957e5; }
    .badge.muted { background: #21262d; color: #8b949e; border: 1px solid #30363d; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
    .dot.green { background: #3fb950; box-shadow: 0 0 8px #3fb950aa; }
    .dot.amber { background: #e3b341; box-shadow: 0 0 8px #e3b341aa; }
    .dot.purple { background: #bc8cff; box-shadow: 0 0 8px #bc8cffaa; }
    .dot.blue { background: #58a6ff; }
    .dot.off { background: #6e7681; }
    .pulse { animation: pulseAnim 1.7s ease-in-out infinite; }
    @keyframes pulseAnim {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.88); }
    }
    button, a.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 12px;
      border-radius: 8px;
      font-size: 12.5px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      border: 1px solid #30363d;
      background: #21262d;
      color: #e6edf3;
      transition: background 0.12s ease;
    }
    button:hover, a.btn:hover { background: #30363d; }
    a.btn.primary, button.primary { background: #238636; border-color: #2ea043; color: #fff; }
    a.btn.primary:hover, button.primary:hover { background: #2ea043; }
    button.pause { background: #b6232426; border-color: #f85149; color: #ff7b72; }
    button.pause:hover { background: #b6232450; }
    button.resume { background: #23863626; border-color: #2ea043; color: #7ee787; }
    button.resume:hover { background: #23863650; }
    button:disabled { opacity: 0.55; cursor: wait; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
      gap: 18px;
    }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-top: 3px solid #30363d;
      border-radius: 12px;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
    }
    .card.state-attention { border-top-color: #e3b341; box-shadow: 0 0 0 1px #d2992255, 0 8px 24px rgba(210, 153, 34, 0.14); }
    .card.state-working { border-top-color: #3fb950; box-shadow: 0 0 0 1px #2ea04344, 0 8px 24px rgba(46, 160, 67, 0.12); }
    .card.state-barge { border-top-color: #bc8cff; box-shadow: 0 0 0 1px #8957e544, 0 8px 24px rgba(137, 87, 229, 0.12); }
    .card.state-idle { border-top-color: #58a6ff; }
    .card.state-offline { opacity: 0.68; border-top-color: #484f58; }

    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .worker-name { font-size: 17px; font-weight: 700; display: flex; align-items: center; gap: 8px; }

    /* Dual Split Panel (Left = Orchestrator, Right = Claude Code) */
    .split {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .side {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }
    .side.active-green { border-color: #2ea04388; background: #23863612; }
    .side.active-amber { border-color: #d2992299; background: #d2992214; }
    .side.active-blue { border-color: #1f6feb88; background: #1f6feb12; }
    .side.active-purple { border-color: #8957e588; background: #8957e514; }
    .side-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #8b949e; }
    .side-model { font-size: 12px; color: #e6edf3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .side-clock { font-size: 12px; font-variant-numeric: tabular-nums; color: #9da7b3; }
    .side-clock.live-green { color: #7ee787; font-weight: 600; }
    .side-clock.live-amber { color: #e3b341; font-weight: 600; }
    .side-clock.live-blue { color: #79c0ff; }
    .side-clock.live-purple { color: #d2a8ff; font-weight: 600; }

    /* Live Tool Activity Strip */
    .tool-strip {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      padding: 6px 10px;
      border-radius: 8px;
      background: #23863618;
      border: 1px solid #2ea04355;
      color: #7ee787;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Operator Feedback Callout */
    .feedback-box {
      background: #d2992218;
      border: 1px solid #d2992288;
      border-radius: 10px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .feedback-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; color: #e3b341; }
    .feedback-q { font-size: 13px; color: #f0f6fc; line-height: 1.4; }
    .feedback-form { display: flex; gap: 6px; flex-wrap: wrap; }
    .feedback-form input {
      flex: 1 1 160px;
      min-width: 0;
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 12.5px;
    }
    .feedback-form input:focus { outline: none; border-color: #e3b341; }

    /* Context & Usage Meter */
    .meter-wrap { display: flex; flex-direction: column; gap: 5px; }
    .meter-row { display: flex; justify-content: space-between; align-items: center; font-size: 11.5px; color: #8b949e; gap: 8px; flex-wrap: wrap; }
    .meter-track { width: 100%; height: 6px; border-radius: 999px; background: #21262d; overflow: hidden; }
    .meter-fill { height: 100%; border-radius: 999px; transition: width 0.3s ease; }
    .meter-fill.low { background: #2ea043; }
    .meter-fill.mid { background: #d29922; }
    .meter-fill.high { background: #f85149; }

    /* Back-and-Forth Mini Chat Ticker with Role Icons */
    .ticker {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .tick-row {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 12px;
      line-height: 1.3;
      min-width: 0;
    }
    .tick-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 6px;
      flex-shrink: 0;
      min-width: 48px;
    }
    .tick-icon.ag { background: #1f6feb28; color: #79c0ff; border: 1px solid #1f6feb55; }
    .tick-icon.human { background: #8957e528; color: #d2a8ff; border: 1px solid #8957e555; }
    .tick-icon.claude { background: #23863628; color: #7ee787; border: 1px solid #2ea04355; }
    .tick-icon.operator_req { background: #d2992228; color: #e3b341; border: 1px solid #d2992255; }
    .tick-text {
      flex: 1 1 auto;
      color: #c9d1d9;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tick-age {
      font-size: 11px;
      color: #6e7681;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }
    .tick-empty { font-size: 12px; color: #6e7681; text-align: center; padding: 4px 0; }

    .meta { display: flex; gap: 6px; flex-wrap: wrap; }
    .actions { display: flex; gap: 7px; flex-wrap: wrap; margin-top: 2px; }
    .actions a.btn.primary { flex: 1 1 120px; }
    .banner {
      padding: 11px 14px;
      border-radius: 8px;
      margin-bottom: 16px;
      font-size: 13px;
      display: none;
    }
    .banner.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
    .banner.info { display: block; background: #1f6feb22; border: 1px solid #1f6feb; color: #79c0ff; }
    .empty {
      grid-column: 1 / -1;
      text-align: center;
      padding: 48px 20px;
      color: #8b949e;
      background: #161b22;
      border: 1px dashed #30363d;
      border-radius: 12px;
    }
    .toggle-label { font-size: 12px; color: #8b949e; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }

    /* Fleet Plan Usage & Rationing Bar */
    .plan-bar {
      display: none;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
      padding: 14px 16px;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
    }
    .plan-bar.visible { display: grid; }
    .plan-cell { display: flex; flex-direction: column; gap: 5px; }
    .plan-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: #c9d1d9; }
    .plan-sub { font-size: 11.5px; color: #8b949e; display: flex; justify-content: space-between; gap: 8px; }
    .prio-select {
      padding: 3px 7px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 11.5px;
      font-weight: 700;
      cursor: pointer;
    }
    .prio-select.p0 { border-color: #f85149; color: #ff7b72; }
    .prio-select.p1 { border-color: #d29922; color: #e3b341; }
    .prio-select.p2 { border-color: #1f6feb; color: #79c0ff; }
    .prio-select.p3 { border-color: #6e7681; color: #9da7b3; }
    .ration-strip {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      padding: 7px 10px;
      border-radius: 8px;
      background: #1f6feb18;
      border: 1px solid #1f6feb66;
      color: #79c0ff;
    }
    .ration-strip.throttled { background: #d2992218; border-color: #d2992277; color: #e3b341; }
    .ration-strip.boosted { background: #23863618; border-color: #2ea04377; color: #7ee787; }
    .side-sub { font-size: 11px; color: #8b949e; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>CC Orchestrations <span id="attention-badge" class="badge warn" style="display:none"></span></h1>
        <div class="sub">
          ${org ? `<span class="pill">Org: ${escapeHtml(org)}</span>` : ''}
          <span class="pill">Domain: ${escapeHtml(domain)}</span>
          <span id="summary-pill" class="pill">Loading fleet...</span>
          <span id="fleet-turns-pill" class="pill" style="display:none"></span>
          <span id="heartbeat-pill" class="pill"><span class="dot green pulse"></span>Live</span>
        </div>
      </div>
      <div class="controls">
        <label class="toggle-label">
          <input id="auto-refresh" type="checkbox" checked />
          Live AJAX
        </label>
        <button id="refresh-btn" type="button">Refresh</button>
      </div>
    </header>

    <section id="plan-bar" class="plan-bar"></section>
    <div id="banner" class="banner" role="status"></div>
    <main id="fleet-grid" class="grid">
      <div class="empty">Discovering active <code>rw-*</code> Railway workers...</div>
    </main>
  </div>

  <script>
    const BASE_TITLE = ${JSON.stringify(baseTitle)};
    const gridEl = document.getElementById('fleet-grid');
    const planBarEl = document.getElementById('plan-bar');
    const summaryEl = document.getElementById('summary-pill');
    const fleetTurnsEl = document.getElementById('fleet-turns-pill');
    const attentionEl = document.getElementById('attention-badge');
    const heartbeatEl = document.getElementById('heartbeat-pill');
    const bannerEl = document.getElementById('banner');
    const refreshBtn = document.getElementById('refresh-btn');
    const autoEl = document.getElementById('auto-refresh');

    let latestData = null;
    let lastSyncedMs = 0;
    let currentIntervalMs = 15000;
    let pollTimer = null;
    const replyDrafts = new Map();

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtTokens(n) {
      const v = Number(n || 0);
      if (v >= 1_000_000) return (v / 1_000_000).toFixed(1) + 'M';
      if (v >= 1_000) return (v / 1_000).toFixed(1) + 'k';
      return String(v);
    }

    function fmtElapsed(iso) {
      if (!iso) return '—';
      const ms = Date.now() - Date.parse(iso);
      if (!Number.isFinite(ms) || ms < 0) return '0s';
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return sec + 's';
      const min = Math.floor(sec / 60);
      const remS = sec % 60;
      if (min < 60) return min + 'm ' + String(remS).padStart(2, '0') + 's';
      const hr = Math.floor(min / 60);
      const remM = min % 60;
      if (hr < 24) return hr + 'h ' + remM + 'm';
      return Math.floor(hr / 24) + 'd ' + (hr % 24) + 'h';
    }

    function fmtUntil(iso) {
      if (!iso) return '—';
      const ms = Date.parse(iso) - Date.now();
      if (!Number.isFinite(ms)) return '—';
      if (ms <= 0) return 'now';
      const min = Math.floor(ms / 60000);
      if (min < 60) return min + 'm';
      const hr = Math.floor(min / 60);
      const remM = min % 60;
      if (hr < 24) return hr + 'h ' + remM + 'm';
      return Math.floor(hr / 24) + 'd ' + (hr % 24) + 'h';
    }

    function renderPlanBar(data) {
      const fp = data.fleetPlan || {};
      const cp = fp.claude;
      const op = fp.orchestrator;
      if (!cp && !op) {
        planBarEl.className = 'plan-bar';
        planBarEl.innerHTML = '';
        return;
      }

      const modeMap = {
        sprint: { cls: 'ok', label: '🚀 Reset Sprint' },
        conserve: { cls: 'warn', label: '🛡️ Conserve' },
        hard_cap: { cls: 'warn', label: '⛔ Hard Cap' },
        normal: { cls: 'blue', label: '✓ On Pace' },
      };
      const pm = modeMap[fp.planMode || 'normal'] || modeMap.normal;
      const cells = [];

      if (cp && cp.fiveHourPct !== null) {
        const pct = Math.min(100, Math.max(0, Number(cp.fiveHourPct)));
        const rem = Math.max(0, Math.round((100 - pct) * 10) / 10);
        const fill = pct >= 85 ? 'high' : (pct >= 70 ? 'mid' : 'low');
        cells.push(
          '<div class="plan-cell">' +
            '<div class="plan-head"><span>✦ Claude 5h Window</span><span>' + pct + '% used · ' + rem + '% left</span></div>' +
            '<div class="meter-track"><div class="meter-fill ' + fill + '" style="width:' + pct + '%"></div></div>' +
            '<div class="plan-sub"><span>Resets in ' + esc(fmtUntil(cp.fiveHourResetsAt)) + '</span><span>Rolling 5-hour quota</span></div>' +
          '</div>'
        );
      }

      if (cp && cp.sevenDayPct !== null) {
        const pct = Math.min(100, Math.max(0, Number(cp.sevenDayPct)));
        const rem = Math.max(0, Math.round((100 - pct) * 10) / 10);
        const fill = pct >= 85 ? 'high' : (pct >= 70 ? 'mid' : 'low');
        const pace = fp.weeklyPace;
        const paceStr = pace ? ('Pace: ' + (pace.deltaPct >= 0 ? '+' : '') + pace.deltaPct + '% vs week') : 'Weekly quota';
        cells.push(
          '<div class="plan-cell">' +
            '<div class="plan-head"><span>✦ Claude 7d Weekly</span><span class="badge ' + pm.cls + '">' + pm.label + '</span></div>' +
            '<div class="meter-track"><div class="meter-fill ' + fill + '" style="width:' + pct + '%"></div></div>' +
            '<div class="plan-sub"><span>' + pct + '% used · ' + rem + '% left · resets ' + esc(fmtUntil(cp.sevenDayResetsAt)) + '</span><span>' + esc(paceStr) + '</span></div>' +
          '</div>'
        );
      }

      if (op && (op.fiveHourPct !== null || op.sevenDayPct !== null)) {
        const parts = [];
        if (op.fiveHourPct !== null) parts.push('5h: ' + op.fiveHourPct + '% (' + Math.max(0, Math.round((100 - op.fiveHourPct) * 10) / 10) + '% left)');
        if (op.sevenDayPct !== null) parts.push('7d: ' + op.sevenDayPct + '% (' + Math.max(0, Math.round((100 - op.sevenDayPct) * 10) / 10) + '% left)');
        const primaryPct = Number(op.fiveHourPct ?? op.sevenDayPct ?? 0);
        const fill = primaryPct >= 85 ? 'high' : (primaryPct >= 70 ? 'mid' : 'low');
        cells.push(
          '<div class="plan-cell">' +
            '<div class="plan-head"><span>🧭 ' + esc(op.name || 'Codex') + ' Plan</span><span>' + esc(parts.join(' · ')) + '</span></div>' +
            '<div class="meter-track"><div class="meter-fill ' + fill + '" style="width:' + Math.min(100, primaryPct) + '%"></div></div>' +
            '<div class="plan-sub"><span>Resets in ' + esc(fmtUntil(op.fiveHourResetsAt || op.sevenDayResetsAt)) + '</span><span>Orchestrator quota</span></div>' +
          '</div>'
        );
      }

      planBarEl.className = cells.length ? 'plan-bar visible' : 'plan-bar';
      planBarEl.innerHTML = cells.join('');
    }

    function showBanner(type, text) {
      if (!text) {
        bannerEl.className = 'banner';
        bannerEl.textContent = '';
        return;
      }
      bannerEl.className = 'banner ' + type;
      bannerEl.textContent = text;
    }

    function roleMeta(sender) {
      switch (sender) {
        case 'ag': return { cls: 'ag', label: '🧭 AG' };
        case 'human': return { cls: 'human', label: '👤 YOU' };
        case 'claude': return { cls: 'claude', label: '✦ CC' };
        case 'operator_req': return { cls: 'operator_req', label: '🔔 ASK' };
        default: return { cls: 'ag', label: '• ' + sender };
      }
    }

    function captureDrafts() {
      gridEl.querySelectorAll('input[data-reply-input]').forEach((inp) => {
        replyDrafts.set(inp.dataset.replyInput, inp.value);
      });
    }

    function getCardStateClass(w) {
      if (!w.online) return { cardCls: 'state-offline', dotCls: 'off', badgeCls: 'muted', badgeText: 'Offline (' + w.tunnelStatus + ')' };
      if (w.operatorFeedback?.waiting || w.claudeState === 'waiting_operator') {
        return { cardCls: 'state-attention', dotCls: 'amber pulse', badgeCls: 'warn', badgeText: 'Needs Operator' };
      }
      if (w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input') {
        return { cardCls: 'state-attention', dotCls: 'amber pulse', badgeCls: 'warn', badgeText: w.claudeActivity === 'waiting_permission' ? 'Permission Prompt' : 'Waiting Input' };
      }
      if (w.orchestrationPaused) {
        return { cardCls: 'state-barge', dotCls: 'purple', badgeCls: 'purple', badgeText: 'Barge-In' + (w.pausedReason ? ' (' + w.pausedReason + ')' : '') };
      }
      if (w.claudeActivity === 'working') {
        return { cardCls: 'state-working', dotCls: 'green pulse', badgeCls: 'ok', badgeText: 'Claude Working' };
      }
      return { cardCls: 'state-idle', dotCls: 'blue', badgeCls: 'blue', badgeText: 'AG Active · ' + (w.claudeActivity || 'idle') };
    }

    function renderWorkers(data) {
      // Preserve active input focus & typed text across live AJAX refreshes
      const activeEl = document.activeElement;
      const focusedSlug = activeEl?.dataset?.replyInput || '';
      const selStart = activeEl?.selectionStart ?? null;
      captureDrafts();

      const workers = Array.isArray(data.workers) ? data.workers : [];
      summaryEl.textContent = data.onlineCount + ' online / ' + data.totalCount + ' total';

      if (data.attentionCount > 0) {
        attentionEl.style.display = 'inline-flex';
        attentionEl.textContent = '🔔 ' + data.attentionCount + ' Needs Attention';
        document.title = '(' + data.attentionCount + ') ' + BASE_TITLE;
      } else {
        attentionEl.style.display = 'none';
        document.title = BASE_TITLE;
      }

      const fr = data.fleetRolling || {};
      if (data.mode === 'full') {
        fleetTurnsEl.style.display = 'inline-flex';
        fleetTurnsEl.textContent = 'Fleet Turns: 24h ' + (fr.turns24h || 0) + ' · 48h ' + (fr.turns48h || 0) + ' · 7d ' + (fr.turns7d || 0) + (fr.tokens24h ? ' (' + fmtTokens(fr.tokens24h) + ' tok/24h)' : '');
      }
      renderPlanBar(data);

      if (workers.length === 0) {
        gridEl.innerHTML = '<div class="empty">No active <code>rw-*</code> tunnels found in this Cloudflare account yet.</div>';
        return;
      }

      gridEl.innerHTML = workers.map((w) => {
        const st = getCardStateClass(w);
        const tel = w.telemetry || {};
        const orch = tel.orchestrator || {};
        const cc = tel.claude || {};
        const roll = tel.rolling || {};
        const fb = w.operatorFeedback || {};
        const rat = w.rationing || { priority: 'P2', planMode: 'normal', throttled: false, boosted: false, turns1h: 0, effectiveMaxTurnsPerHour: 20 };
        const prio = rat.priority || 'P2';
        const msgs = Array.isArray(tel.recentMessages) ? tel.recentMessages.slice(-4) : [];

        // Orchestrator (left) vs Claude (right) labels & highlight
        const orchLabel = [orch.name || 'AG', orch.model, orch.effort ? '(' + orch.effort + ')' : ''].filter(Boolean).join(' · ');
        const orchSubParts = [];
        if (orch.turnsThisSession > 0) orchSubParts.push(orch.turnsThisSession + ' sends');
        if (orch.sessionTokens?.total > 0) orchSubParts.push(fmtTokens(orch.sessionTokens.total) + ' tok');
        if (orch.contextPct !== null && orch.contextPct !== undefined) orchSubParts.push('ctx ' + orch.contextPct + '%');
        const orchSubText = orchSubParts.join(' · ');

        const ccModelShort = (cc.model || 'claude').replace(/^claude-/, '');
        const ccLabel = [ccModelShort, cc.effort && cc.effort !== 'default' ? '(' + cc.effort + ')' : ''].filter(Boolean).join(' · ');
        const ccHourlyCapStr = rat.effectiveMaxTurnsPerHour > 0
          ? '1h: ' + (rat.turns1h || 0) + '/' + rat.effectiveMaxTurnsPerHour + ' turns'
          : '1h: ' + (rat.turns1h || 0) + ' turns (unlimited)';

        // Rationing / Boost strip
        let rationStripHtml = '';
        if (w.online && w.fullStatusAvailable) {
          if (rat.throttled) {
            rationStripHtml = '<div class="ration-strip throttled"><span>🛡️ <strong>Rationed (' + esc(prio) + ')</strong>: ' + esc(rat.reason || ('next send in ' + rat.retryAfterSec + 's')) + '</span><button type="button" data-boost-slug="' + esc(w.slug) + '">⚡ Boost 30m</button></div>';
          } else if (rat.boosted) {
            rationStripHtml = '<div class="ration-strip boosted"><span>⚡ <strong>Boosted</strong> (' + esc(fmtUntil(rat.boostUntil)) + ' left)</span><button type="button" data-clear-boost="' + esc(w.slug) + '">Clear</button></div>';
          }
        }

        const prioSelectHtml = (w.online && w.fullStatusAvailable)
          ? '<select class="prio-select ' + esc(prio.toLowerCase()) + '" data-priority-select="' + esc(w.slug) + '" title="Worker Priority & Quota Rationing">' +
              ['P0', 'P1', 'P2', 'P3'].map((p) => '<option value="' + p + '"' + (p === prio ? ' selected' : '') + '>' + p + '</option>').join('') +
            '</select>'
          : '';

        const isWorking = w.online && w.claudeActivity === 'working';
        const isAttention = w.online && (fb.waiting || w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input');
        const leftSideCls = w.orchestrationPaused ? 'active-purple' : (fb.waiting ? 'active-amber' : (!isWorking && w.online && w.claudeActivity === 'idle' ? 'active-blue' : ''));
        const rightSideCls = isWorking ? 'active-green' : (w.claudeActivity === 'waiting_permission' ? 'active-amber' : '');

        const leftClockText = w.orchestrationPaused
          ? 'Paused ' + fmtElapsed(w.pausedAt)
          : (fb.waiting ? 'Waiting on you · ' + fmtElapsed(fb.requestedAt) : (orch.lastSentAt ? 'Sent ' + fmtElapsed(orch.lastSentAt) + ' ago' : 'No sends yet'));
        const leftClockCls = w.orchestrationPaused ? 'live-purple' : (fb.waiting ? 'live-amber' : (orch.lastSentAt ? 'live-blue' : ''));

        const rightClockText = isWorking
          ? 'Thinking · ' + fmtElapsed(cc.lastTurnStartedAt || orch.lastSentAt)
          : (cc.lastReplyAt ? 'Replied ' + fmtElapsed(cc.lastReplyAt) + ' ago' : 'Waiting for 1st turn');
        const rightClockCls = isWorking ? 'live-green' : '';

        // Live tool activity strip
        const toolStripHtml = (isWorking && cc.currentTool)
          ? '<div class="tool-strip"><span class="dot green pulse"></span><span>⚡ <strong>' + esc(cc.currentTool) + '</strong>' + (cc.currentToolTarget ? ': ' + esc(cc.currentToolTarget) : '') + '</span></div>'
          : '';

        // Inline Operator Feedback Box
        const draftVal = replyDrafts.get(w.slug) || '';
        const feedbackBoxHtml = fb.waiting
          ? '<div class="feedback-box">' +
              '<div class="feedback-head"><span>🔔 Operator Feedback Requested</span><span data-live-ts="' + esc(fb.requestedAt) + '" data-live-prefix="Waiting ">Waiting ' + fmtElapsed(fb.requestedAt) + '</span></div>' +
              '<div class="feedback-q">' + esc(fb.question) + '</div>' +
              '<form class="feedback-form" data-feedback-form="' + esc(w.slug) + '">' +
                '<input type="text" data-reply-input="' + esc(w.slug) + '" value="' + esc(draftVal) + '" placeholder="Type reply for orchestrator..." autocomplete="off" />' +
                '<button type="submit" class="primary">Reply</button>' +
                '<button type="button" data-approve-feedback="' + esc(w.slug) + '">Approve</button>' +
              '</form>' +
            '</div>'
          : '';

        // Context meter + token & turn metrics
        const ctxPct = Math.min(100, Math.max(0, Number(cc.contextPct || 0)));
        const meterCls = ctxPct >= 90 ? 'high' : (ctxPct >= 70 ? 'mid' : 'low');
        const lt = cc.lastTurnTokens || {};
        const lastTokStr = lt.total > 0
          ? 'Last turn: ' + fmtTokens(lt.input + (lt.cacheRead || 0)) + ' in · ' + fmtTokens(lt.output) + ' out'
          : 'Last turn: —';

        const meterHtml = w.fullStatusAvailable
          ? '<div class="meter-wrap">' +
              '<div class="meter-row">' +
                '<span>Context <strong>' + ctxPct + '%</strong> (' + fmtTokens(cc.contextUsed || 0) + ' / ' + fmtTokens(cc.contextLimit || 200000) + ')</span>' +
                '<span>' + esc(lastTokStr) + '</span>' +
              '</div>' +
              '<div class="meter-track"><div class="meter-fill ' + meterCls + '" style="width:' + ctxPct + '%"></div></div>' +
              '<div class="meter-row">' +
                '<span>Turns — 24h: <strong>' + (roll.turns24h || 0) + '</strong> · 48h: <strong>' + (roll.turns48h || 0) + '</strong> · 7d: <strong>' + (roll.turns7d || 0) + '</strong></span>' +
                (roll.tokens24h ? '<span>24h: ' + fmtTokens(roll.tokens24h) + ' tok</span>' : '') +
              '</div>' +
            '</div>'
          : '';

        // Back-and-forth mini ticker with role icons
        let tickerRows = msgs.map((m) => {
          const rm = roleMeta(m.sender);
          return (
            '<div class="tick-row">' +
              '<span class="tick-icon ' + rm.cls + '">' + rm.label + '</span>' +
              '<span class="tick-text" title="' + esc(m.text) + '">' + esc(m.text) + '</span>' +
              '<span class="tick-age" data-live-ts="' + esc(m.ts) + '">' + fmtElapsed(m.ts) + '</span>' +
            '</div>'
          );
        }).join('');
        if (isWorking) {
          tickerRows += '<div class="tick-row"><span class="tick-icon claude">⚡ CC</span><span class="tick-text">' + esc(cc.currentTool ? cc.currentTool + (cc.currentToolTarget ? ': ' + cc.currentToolTarget : '') : 'Thinking...') + '</span><span class="tick-age" data-live-ts="' + esc(cc.lastTurnStartedAt || orch.lastSentAt) + '">' + fmtElapsed(cc.lastTurnStartedAt || orch.lastSentAt) + '</span></div>';
        }
        const tickerHtml = w.fullStatusAvailable
          ? '<div class="ticker">' + (tickerRows || '<div class="tick-empty">No recent back-and-forth turns yet</div>') + '</div>'
          : '';

        // Secondary pills (Session + GitHub)
        const metaPills = [];
        if (w.lastSessionId) metaPills.push('<span class="pill">Session: ' + esc(w.lastSessionId.slice(0, 12)) + '</span>');
        if (w.githubConnected === true) metaPills.push('<span class="badge ok">GH: ' + esc(w.githubAccount || 'OK') + '</span>');
        else if (w.githubConnected === false) metaPills.push('<span class="badge warn">GH: Not Connected</span>');
        if (!w.fullStatusAvailable) metaPills.push('<span class="pill">Tunnel: ' + esc(w.tunnelStatus) + '</span>');

        const quickToggle = (w.online && w.fullStatusAvailable)
          ? (w.orchestrationPaused
              ? '<button type="button" class="resume" data-toggle="resume" data-slug="' + esc(w.slug) + '">▶ Resume AG</button>'
              : '<button type="button" class="pause" data-toggle="pause" data-slug="' + esc(w.slug) + '">⏸ Pause AG</button>')
          : '';

        return (
          '<section class="card ' + st.cardCls + '">' +
            '<div class="card-head">' +
              '<div class="worker-name"><span class="dot ' + st.dotCls + '"></span>' + esc(w.slug) + prioSelectHtml + '</div>' +
              '<span class="badge ' + st.badgeCls + '">' + esc(st.badgeText) + '</span>' +
            '</div>' +
            (w.fullStatusAvailable
              ? '<div class="split">' +
                  '<div class="side ' + leftSideCls + '">' +
                    '<div class="side-top"><span>🧭 Orchestrator</span></div>' +
                    '<div class="side-model" title="' + esc(orchLabel) + '">' + esc(orchLabel) + '</div>' +
                    '<div class="side-clock ' + leftClockCls + '" data-live-ts="' + esc(w.orchestrationPaused ? w.pausedAt : (fb.waiting ? fb.requestedAt : orch.lastSentAt)) + '" data-live-prefix="' + esc(w.orchestrationPaused ? 'Paused ' : (fb.waiting ? 'Waiting ' : 'Sent ')) + '" data-live-suffix="' + esc(!w.orchestrationPaused && !fb.waiting && orch.lastSentAt ? ' ago' : '') + '">' + esc(leftClockText) + '</div>' +
                    (orchSubText ? '<div class="side-sub">' + esc(orchSubText) + '</div>' : '') +
                  '</div>' +
                  '<div class="side ' + rightSideCls + '">' +
                    '<div class="side-top"><span>✦ Claude Code</span></div>' +
                    '<div class="side-model" title="' + esc(ccLabel) + '">' + esc(ccLabel) + '</div>' +
                    '<div class="side-clock ' + rightClockCls + '" data-live-ts="' + esc(isWorking ? (cc.lastTurnStartedAt || orch.lastSentAt) : cc.lastReplyAt) + '" data-live-prefix="' + esc(isWorking ? 'Thinking · ' : (cc.lastReplyAt ? 'Replied ' : '')) + '" data-live-suffix="' + esc(!isWorking && cc.lastReplyAt ? ' ago' : '') + '">' + esc(rightClockText) + '</div>' +
                    '<div class="side-sub">' + esc(ccHourlyCapStr) + '</div>' +
                  '</div>' +
                '</div>'
              : '') +
            rationStripHtml +
            toolStripHtml +
            feedbackBoxHtml +
            meterHtml +
            tickerHtml +
            (metaPills.length ? '<div class="meta">' + metaPills.join('') + '</div>' : '') +
            '<div class="actions">' +
              '<a class="btn primary" href="' + esc(w.urls.terminal) + '" target="_blank" rel="noopener noreferrer">Open Terminal</a>' +
              '<a class="btn" href="' + esc(w.urls.control) + '" target="_blank" rel="noopener noreferrer">Control</a>' +
              '<a class="btn" href="' + esc(w.urls.githubAuth) + '" target="_blank" rel="noopener noreferrer">GitHub</a>' +
              quickToggle +
            '</div>' +
          '</section>'
        );
      }).join('');

      if (focusedSlug) {
        const inp = gridEl.querySelector('input[data-reply-input="' + focusedSlug + '"]');
        if (inp) {
          inp.focus();
          if (selStart !== null) {
            try { inp.setSelectionRange(selStart, selStart); } catch {}
          }
        }
      }
    }

    function tickClocks() {
      gridEl.querySelectorAll('[data-live-ts]').forEach((el) => {
        const ts = el.dataset.liveTs;
        if (!ts) return;
        const prefix = el.dataset.livePrefix || '';
        const suffix = el.dataset.liveSuffix || '';
        el.textContent = prefix + fmtElapsed(ts) + suffix;
      });
      if (lastSyncedMs > 0) {
        const sec = Math.max(0, Math.floor((Date.now() - lastSyncedMs) / 1000));
        const cadence = Math.round(currentIntervalMs / 1000) + 's';
        heartbeatEl.innerHTML = '<span class="dot green pulse"></span>Live (' + cadence + ') · ' + sec + 's ago';
      }
    }

    function scheduleNextPoll() {
      if (pollTimer) clearTimeout(pollTimer);
      if (!autoEl.checked) return;
      pollTimer = setTimeout(loadFleet, currentIntervalMs);
    }

    async function loadFleet() {
      refreshBtn.disabled = true;
      try {
        const res = await fetch('/api/fleet', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json().catch(() => ({ ok: false, error: 'Invalid response from /api/fleet' }));
        if (!res.ok || !data.ok) {
          showBanner('err', data.error || ('Failed to load fleet (HTTP ' + res.status + ')'));
          summaryEl.textContent = 'Error';
          return;
        }
        latestData = data;
        lastSyncedMs = Date.now();
        // Adaptive AJAX cadence: 5s when any worker is working or needs attention, 15s when calm
        currentIntervalMs = (data.workingCount > 0 || data.attentionCount > 0) ? 5000 : 15000;
        showBanner('', '');
        renderWorkers(data);
        tickClocks();
      } catch (err) {
        showBanner('err', 'Failed to refresh fleet: ' + (err && err.message ? err.message : err));
      } finally {
        refreshBtn.disabled = false;
        scheduleNextPoll();
      }
    }

    async function sendFeedbackReply(slug, payload) {
      const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/feedback-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response' }));
      if (!res.ok || !data.ok) {
        showBanner('err', data.error || 'Failed to send feedback reply');
      } else {
        replyDrafts.delete(slug);
        showBanner('info', data.message || ('Feedback sent to ' + slug));
      }
      await loadFleet();
    }

    gridEl.addEventListener('submit', async (e) => {
      const form = e.target.closest('form[data-feedback-form]');
      if (!form) return;
      e.preventDefault();
      const slug = form.dataset.feedbackForm;
      const inp = form.querySelector('input[data-reply-input]');
      const reply = (inp?.value || '').trim();
      if (!reply) return;
      await sendFeedbackReply(slug, { reply });
    });

    async function updatePolicy(slug, payload) {
      const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/policy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response' }));
      showBanner(res.ok && data.ok ? 'info' : 'err', data.message || data.error || 'Policy updated');
      await loadFleet();
    }

    gridEl.addEventListener('change', async (e) => {
      const sel = e.target.closest('select[data-priority-select]');
      if (!sel) return;
      sel.disabled = true;
      try {
        await updatePolicy(sel.dataset.prioritySelect, { priority: sel.value });
      } finally {
        sel.disabled = false;
      }
    });

    gridEl.addEventListener('click', async (e) => {
      const boostBtn = e.target.closest('button[data-boost-slug]');
      if (boostBtn) {
        boostBtn.disabled = true;
        try { await updatePolicy(boostBtn.dataset.boostSlug, { boostMinutes: 30 }); } finally { boostBtn.disabled = false; }
        return;
      }
      const clearBoostBtn = e.target.closest('button[data-clear-boost]');
      if (clearBoostBtn) {
        clearBoostBtn.disabled = true;
        try { await updatePolicy(clearBoostBtn.dataset.clearBoost, { clearBoost: true }); } finally { clearBoostBtn.disabled = false; }
        return;
      }

      const approveBtn = e.target.closest('button[data-approve-feedback]');
      if (approveBtn) {
        approveBtn.disabled = true;
        try {
          await sendFeedbackReply(approveBtn.dataset.approveFeedback, { approve: true });
        } finally {
          approveBtn.disabled = false;
        }
        return;
      }

      const btn = e.target.closest('button[data-toggle]');
      if (!btn) return;
      const slug = btn.dataset.slug;
      const action = btn.dataset.toggle;
      btn.disabled = true;
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: '{}',
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response' }));
        if (!res.ok || !data.ok) {
          showBanner('err', data.error || 'Action failed');
        } else {
          showBanner('info', data.message || ('Updated ' + slug));
        }
        await loadFleet();
      } catch (err) {
        showBanner('err', 'Action failed: ' + (err && err.message ? err.message : err));
      } finally {
        btn.disabled = false;
      }
    });

    refreshBtn.addEventListener('click', loadFleet);
    autoEl.addEventListener('change', scheduleNextPoll);

    setInterval(tickClocks, 1000);
    loadFleet();
  </script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'cc-orchestrations' });
    }

    if (!isAuthorizedRequest(request, env)) {
      return jsonResponse({
        ok: false,
        error: 'Forbidden: Cloudflare Access authentication required.',
      }, 403);
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return new Response(renderDashboardHtml(env), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/fleet') {
      return handleFleetApi(env);
    }

    const actionMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/(pause|resume|feedback-reply|policy)$/);
    if (request.method === 'POST' && actionMatch) {
      return handleWorkerAction(request, env, actionMatch[1], actionMatch[2]);
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  },
};
