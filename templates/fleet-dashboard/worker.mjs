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

import {
  RETENTION_DAYS,
  claimNextWorkOrder,
  clearExternalWaitById,
  createWorkOrder,
  getFleetExternalWaitsSummary,
  getFleetOrderbookSummary,
  listExternalWaits,
  listProgressUpdates,
  listWorkOrders,
  pruneExpiredRecords,
  recordProgressUpdate,
  updateWorkOrder,
  upsertExternalWait,
} from './orderbook.mjs';
import {
  defaultWorkerImage,
  getFleetRailwayUsage,
  provisionCloudflareTunnel,
  provisionRailwayWorker,
} from './railway.mjs';
import {
  getWorkerDocContent,
  listFleetWorkerDocs,
} from './docs.mjs';

const RESERVED_SLUGS = new Set(['cc-dispatch', 'dispatch', 'cc-orchestrations', 'www', 'api']);

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VALID_ORDER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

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

function cleanSuperDocsRepo(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) ? s : '';
}

const STALE_ORDER_MS = 15 * 60 * 1000;

function computeStaleOrder(worker, ob, nowMs = Date.now()) {
  const ao = ob?.activeOrder;
  if (!ao || (ao.status !== 'in_progress' && ao.status !== 'claimed')) return null;
  if (worker.claudeActivity === 'working' || worker.orchestrationPaused || worker.operatorFeedback?.waiting) {
    return null;
  }
  const candidates = [
    ao.updated_at,
    ao.claimed_at,
    ao.created_at,
    ob?.latestProgress?.created_at,
    worker.telemetry?.orchestrator?.lastSentAt,
    worker.telemetry?.claude?.lastReplyAt,
  ].map((t) => (t ? Date.parse(t) : NaN)).filter((n) => Number.isFinite(n));
  if (!candidates.length) return null;
  const freshestMs = Math.max(...candidates);
  const silentMs = nowMs - freshestMs;
  if (silentMs < STALE_ORDER_MS) return null;
  return {
    orderId: ao.id,
    title: ao.title,
    silentMinutes: Math.floor(silentMs / 60000),
    lastActivityAt: new Date(freshestMs).toISOString(),
  };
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

async function timingSafeEqualStr(a = '', b = '') {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function extractBearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function isValidAdminBearer(request, env) {
  const token = extractBearerToken(request);
  if (!token) return false;
  if (env.ORDERBOOK_INGEST_TOKEN && await timingSafeEqualStr(token, String(env.ORDERBOOK_INGEST_TOKEN).trim())) {
    return true;
  }
  if (env.MCP_BASE_SECRET) {
    const derived = await deriveWorkerToken(env.MCP_BASE_SECRET, 'orderbook-admin');
    if (await timingSafeEqualStr(token, derived)) return true;
  }
  return false;
}

async function isValidWorkerBearer(request, env, slug) {
  if (!VALID_SLUG_RE.test(slug)) return false;
  const token = extractBearerToken(request);
  if (!token || !env.MCP_BASE_SECRET) return false;
  const expected = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
  return timingSafeEqualStr(token, expected);
}

function hasBrowserAccessSession(request, env) {
  if (env.ALLOW_UNAUTHENTICATED === '1') return true;
  // When a caller sends an explicit Authorization: Bearer header, validate that token
  // rather than falling back to the CF Access Service Token's JWT assertion.
  if (request.headers.get('authorization')) return false;
  return Boolean(request.headers.get('cf-access-jwt-assertion'));
}

function isAuthorizedRequest(request, env) {
  if (env.ALLOW_UNAUTHENTICATED === '1') return true;
  if (request.headers.get('cf-access-jwt-assertion')) return true;
  if (extractBearerToken(request)) return true;
  return false;
}

async function authorizeAdmin(request, env, isMutation = false) {
  if (await isValidAdminBearer(request, env)) {
    return { ok: true, actor: 'api-admin' };
  }
  if (hasBrowserAccessSession(request, env)) {
    if (isMutation && (request.headers.get('x-requested-with') || '').toLowerCase() !== 'fetch') {
      return { ok: false, status: 403, error: 'Missing X-Requested-With: fetch header' };
    }
    return { ok: true, actor: 'dashboard-operator' };
  }
  return { ok: false, status: 403, error: 'Forbidden: Admin Bearer token or Cloudflare Access browser session required.' };
}

async function authorizeWorkerOrAdmin(request, env, slug, isMutation = false) {
  if (await isValidWorkerBearer(request, env, slug)) {
    return { ok: true, actor: `worker:${slug}` };
  }
  if (await isValidAdminBearer(request, env)) {
    return { ok: true, actor: 'api-admin' };
  }
  if (hasBrowserAccessSession(request, env)) {
    if (isMutation && (request.headers.get('x-requested-with') || '').toLowerCase() !== 'fetch') {
      return { ok: false, status: 403, error: 'Missing X-Requested-With: fetch header' };
    }
    return { ok: true, actor: 'dashboard-operator' };
  }
  return { ok: false, status: 403, error: `Forbidden: Bearer token for worker '${slug}' or admin access required.` };
}

async function parseJsonRequest(request) {
  const raw = await request.text();
  if (!raw.trim()) return {};
  return JSON.parse(raw);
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
  const bySlug = new Map();
  for (const t of tunnels) {
    if (typeof t?.name !== 'string') continue;
    const isCc = t.name.startsWith('cc-');
    const isLegacyRw = t.name.startsWith('rw-');
    if (!isCc && !isLegacyRw) continue;
    if (RESERVED_SLUGS.has(t.name)) continue;
    const slug = t.name.slice(3);
    if (!VALID_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) continue;
    // Prefer cc-<slug> over legacy rw-<slug> if both exist
    if (!bySlug.has(slug) || isCc) {
      bySlug.set(slug, {
        slug,
        tunnelName: t.name,
        tunnelId: t.id || '',
        tunnelStatus: t.status || 'unknown',
        createdAt: t.created_at || '',
      });
    }
  }
  return [...bySlug.values()];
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

  const superDocsRepo = cleanSuperDocsRepo(env.SUPER_DOCS_REPO);
  const docsBase = superDocsRepo ? `https://github.com/${superDocsRepo}/tree/main/crews/${encodeURIComponent(tunnel.slug)}` : '';
  const docsBlobBase = superDocsRepo ? `https://github.com/${superDocsRepo}/blob/main/crews/${encodeURIComponent(tunnel.slug)}` : '';

  const billing = orchData?.billing || {
    mode: 'interactive',
    isApiBilled: false,
    providerHost: 'claude.ai',
    defaultModel: '',
    sessionCostUsd: null,
    credentialsPresent: false,
    credentialsParked: false,
  };

  const terminal = orchData?.terminal || null;
  const claudeSettings = orchData?.claudeSettings || null;
  const workerFlavor = (orchData?.workerFlavor || terminal?.workerFlavor) === 'bare' ? 'bare' : 'corhub';
  const previewBase = domain ? `https://${tunnel.slug}-preview.${domain}` : '';
  const rawPreview = orchData?.preview || null;
  const previewFiles = Array.isArray(rawPreview?.files)
    ? rawPreview.files.map((f) => ({
        name: f.name || f.relPath || '',
        relPath: f.relPath || f.name || '',
        ext: f.ext || '',
        isDir: Boolean(f.isDir),
        size: Number(f.size || 0),
        updatedAt: f.updatedAt || '',
        url: previewBase && f.urlPath ? `${previewBase}${f.urlPath}` : '',
      }))
    : [];
  const preview = previewBase
    ? {
        url: previewBase,
        galleryUrl: `${previewBase}/__files/`,
        livePort: Number.isInteger(rawPreview?.livePort) ? rawPreview.livePort : null,
        files: previewFiles,
      }
    : null;

  return {
    slug: tunnel.slug,
    tunnelName: tunnel.tunnelName,
    tunnelStatus: tunnel.tunnelStatus,
    online: healthOk,
    fullStatusAvailable: Boolean(orchData),
    workerFlavor,
    claudeState: orchData?.state || (healthOk ? 'unknown' : 'offline'),
    claudeActivity: orchData?.claudeActivity || (healthOk ? 'unknown' : 'offline'),
    orchestrationPaused: Boolean(orchData?.orchestrationPaused),
    pausedReason: orchData?.pausedReason || '',
    pausedAt: orchData?.pausedAt || '',
    lastSessionId: orchData?.lastSessionId || '',
    promptMessage: orchData?.promptMessage || '',
    operatorFeedback,
    billing,
    terminal,
    preview,
    claudeSettings,
    policy,
    rationing,
    telemetry,
    githubConnected: ghData ? Boolean(ghData.connected) : null,
    githubAccount: ghData?.account || '',
    urls: {
      terminal: `${workerBase}/terminal`,
      control: `${workerBase}/control`,
      githubAuth: `${workerBase}/github-auth`,
      ...(previewBase ? { preview: previewBase, previewGallery: `${previewBase}/__files/` } : {}),
      ...(docsBase ? {
        docs: docsBase,
        handoff: `${docsBlobBase}/HANDOFF.md`,
        northstar: `${docsBlobBase}/northstar.md`,
        playbookLocal: `${docsBlobBase}/PLAYBOOK_local.md`,
      } : {}),
    },
  };
}

function workerUrgencyRank(w) {
  if (!w.online) return 5;
  if (w.operatorFeedback?.waiting || w.claudeState === 'waiting_operator' || w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input' || Boolean(w.staleOrder) || (Array.isArray(w.externalWaits) && w.externalWaits.length > 0)) {
    return 0;
  }
  if (w.claudeActivity === 'working' && !w.orchestrationPaused) return 1;
  if (w.orchestrationPaused) return 2;
  if (w.claudeActivity === 'idle') return 3;
  return 4;
}

export async function handleFleetApi(env, { forceFresh = false } = {}) {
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
      error: `Dispatch is missing required bindings/secrets: ${missing.join(', ')}. Run ./scripts/deploy-dispatch.sh to sync secrets from Google Secret Manager.`,
      missing,
      org,
      domain,
      workers: [],
    }, 503);
  }

  try {
    const [tunnels, obSummary, waitsSummary, rwUsage, docsSummary] = await Promise.all([
      listWorkerTunnels(env),
      env.DB ? getFleetOrderbookSummary(env.DB).catch(() => ({ byWorker: new Map(), totalQueued: 0, totalActive: 0 })) : Promise.resolve({ byWorker: new Map(), totalQueued: 0, totalActive: 0 }),
      env.DB ? getFleetExternalWaitsSummary(env.DB).catch(() => ({ byWorker: new Map(), totalOpen: 0 })) : Promise.resolve({ byWorker: new Map(), totalOpen: 0 }),
      env.RAILWAY_API_TOKEN
        ? getFleetRailwayUsage(env, { forceFresh }).catch((err) => ({ enabled: true, error: err instanceof Error ? err.message : String(err), bySlug: {} }))
        : Promise.resolve({ enabled: false, error: '', bySlug: {} }),
      listFleetWorkerDocs(env, { forceFresh }).catch((err) => ({ enabled: false, needsToken: false, repo: '', bySlug: {}, error: err instanceof Error ? err.message : String(err) })),
    ]);
    const superDocsRepo = cleanSuperDocsRepo(env.SUPER_DOCS_REPO);
    const activeDocsRepo = docsSummary?.repo || superDocsRepo;
    const workers = await Promise.all(tunnels.map(async (t) => {
      const w = await probeWorker(t, env);
      const ob = obSummary.byWorker.get(w.slug) || { queuedCount: 0, activeCount: 0, activeOrder: null, items: [], latestProgress: null };
      const externalWaits = waitsSummary.byWorker.get(w.slug) || [];
      const staleOrder = computeStaleOrder(w, ob);
      const railway = rwUsage?.bySlug?.[w.slug] || null;
      const slugFiles = Array.isArray(docsSummary?.bySlug?.[w.slug]) ? docsSummary.bySlug[w.slug] : [];
      const rootDir = slugFiles[0]?.rootDir || 'crews';
      w.urls = {
        ...w.urls,
        secrets: `https://${w.slug}.${domain}/tooling-secrets`,
      };
      if (activeDocsRepo) {
        const docsBase = `https://github.com/${activeDocsRepo}/tree/main/${rootDir}/${encodeURIComponent(w.slug)}`;
        const docsBlobBase = `https://github.com/${activeDocsRepo}/blob/main/${rootDir}/${encodeURIComponent(w.slug)}`;
        w.urls = {
          ...w.urls,
          docs: docsBase,
          handoff: `${docsBlobBase}/HANDOFF.md`,
          northstar: `${docsBlobBase}/northstar.md`,
          playbookLocal: `${docsBlobBase}/PLAYBOOK_local.md`,
        };
      }
      const docs = {
        enabled: Boolean(docsSummary?.enabled),
        needsToken: Boolean(docsSummary?.needsToken),
        repo: activeDocsRepo,
        rootDir,
        files: slugFiles,
      };
      return { ...w, orderbook: ob, externalWaits, staleOrder, railway, docs };
    }));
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
    const fleetFableStats = { turns7d: 0, tokens7d: 0 };
    for (const w of workers) {
      if (/fable/i.test(String(w.telemetry?.claude?.model || ''))) {
        fleetFableStats.turns7d += Number(w.telemetry?.rolling?.turns7d || 0);
        fleetFableStats.tokens7d += Number(w.telemetry?.rolling?.tokens7d || 0);
      }
      const cp = w.telemetry?.claude?.planUsage;
      if (cp && (cp.fiveHourPct !== null || cp.sevenDayPct !== null || cp.fableSevenDayPct !== null)) {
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
      roster: org,
      domain,
      superDocsRepo: activeDocsRepo,
      mode: env.MCP_BASE_SECRET ? 'full' : 'lite',
      checkedAt: new Date().toISOString(),
      onlineCount: workers.filter((w) => w.online).length,
      totalCount: workers.length,
      attentionCount,
      workingCount,
      fleetRolling,
      fleetOrderbook: {
        enabled: Boolean(env.DB),
        totalQueued: obSummary.totalQueued,
        totalActive: obSummary.totalActive,
        retentionDays: RETENTION_DAYS,
      },
      fleetPlan: {
        claude: fleetClaudePlan,
        planMode: fleetPlanMode,
        weeklyPace: fleetWeeklyPace,
        fableStats: fleetFableStats,
        orchestrator: fleetOrchPlan,
      },
      fleetRailway: rwUsage?.enabled
        ? {
            enabled: true,
            workspaceName: rwUsage.workspaceName || '',
            workerProjectCount: rwUsage.workerProjectCount || 0,
            currentUsd: rwUsage.currentUsd ?? null,
            estimatedUsd: rwUsage.estimatedUsd ?? null,
            breakdown: rwUsage.breakdown || null,
            estimatedBreakdown: rwUsage.estimatedBreakdown || null,
            fetchedAt: rwUsage.fetchedAt || '',
            error: rwUsage.error || '',
          }
        : { enabled: false },
      provisioning: {
        enabled: Boolean(env.RAILWAY_API_TOKEN && env.CF_ZONE_ID && env.MCP_BASE_SECRET),
        defaultImage: defaultWorkerImage(env),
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

export async function handleProvisionWorker(request, env) {
  const missing = [];
  if (!env.CF_ACCOUNT_ID) missing.push('CF_ACCOUNT_ID');
  if (!env.CF_ZONE_ID) missing.push('CF_ZONE_ID');
  if (!env.CF_API_TOKEN) missing.push('CF_API_TOKEN');
  if (!env.CF_DOMAIN) missing.push('CF_DOMAIN');
  if (!env.MCP_BASE_SECRET) missing.push('MCP_BASE_SECRET');
  if (!env.RAILWAY_API_TOKEN) missing.push('RAILWAY_API_TOKEN');
  if (missing.length) {
    return jsonResponse({
      ok: false,
      error: `Crew provisioning requires: ${missing.join(', ')}. Re-run ./scripts/deploy-dispatch.sh to sync secrets.`,
    }, 503);
  }

  let body;
  try {
    body = await parseJsonRequest(request);
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400);
  }

  const slug = String(body.slug || body.worker_slug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
    return jsonResponse({
      ok: false,
      error: 'Invalid crew slug. Use lowercase letters, digits, and hyphens (e.g. my-app).',
    }, 400);
  }

  const rawFlavor = String(body.crewType || body.busType || body.workerFlavor || 'roadwork').trim().toLowerCase();
  if (!['roadwork', 'corhub', 'coach', 'utility', 'solo', 'bare', 'express'].includes(rawFlavor)) {
    return jsonResponse({ ok: false, error: 'crewType / workerFlavor must be roadwork (corhub) or utility (bare).' }, 400);
  }
  const workerFlavor = (rawFlavor === 'bare' || rawFlavor === 'utility' || rawFlavor === 'solo' || rawFlavor === 'express') ? 'bare' : 'corhub';
  const crewType = workerFlavor === 'bare' ? 'utility' : 'roadwork';

  const billingMode = String(body.billingMode || 'interactive').trim().toLowerCase();
  if (!['interactive', 'anthropic-api', 'openrouter'].includes(billingMode)) {
    return jsonResponse({ ok: false, error: 'billingMode must be interactive, anthropic-api, or openrouter.' }, 400);
  }

  const apiKey = String(body.apiKey || '').trim();
  if ((billingMode === 'anthropic-api' || billingMode === 'openrouter') && !apiKey) {
    return jsonResponse({ ok: false, error: `API key is required for ${billingMode} billing mode.` }, 400);
  }

  const model = String(body.model || '').trim();
  const image = String(body.image || '').trim() || defaultWorkerImage(env);
  const initialWorkTitle = String(body.initialWorkTitle || '').trim();
  const initialWorkDetails = String(body.initialWorkDetails || '').trim();
  const priorityNum = Number.isFinite(Number(body.priority)) ? Math.max(0, Math.min(3, Math.round(Number(body.priority)))) : 2;
  const domain = cleanDomain(env.CF_DOMAIN);

  try {
    const tunnel = await provisionCloudflareTunnel(env, slug);
    const workerToken = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
    const railway = await provisionRailwayWorker(env, {
      slug,
      tunnelToken: tunnel.tunnelToken,
      workerToken,
      workerFlavor,
      billingMode,
      apiKey,
      model,
      image,
    });

    let initialOrder = null;
    if (initialWorkTitle && env.DB) {
      const created = await createWorkOrder(env.DB, {
        worker_slug: slug,
        title: initialWorkTitle,
        priority: priorityNum,
        payload: initialWorkDetails ? { notes: initialWorkDetails } : {},
      });
      initialOrder = created?.order || null;
    }

    const workerBase = `https://${slug}.${domain}`;
    const previewBase = `https://${slug}-preview.${domain}`;
    return jsonResponse({
      ok: true,
      slug,
      crewType,
      workerFlavor,
      billingMode,
      urls: {
        terminal: `${workerBase}/terminal`,
        control: `${workerBase}/control`,
        githubAuth: `${workerBase}/github-auth`,
        preview: previewBase,
        railway: railway.projectUrl,
      },
      tunnel: {
        id: tunnel.tunnelId,
        name: tunnel.tunnelName,
        hostname: tunnel.hostname,
        previewHostname: tunnel.previewHostname,
        existed: tunnel.existed,
      },
      railway: {
        projectId: railway.projectId,
        serviceId: railway.serviceId,
        image: railway.image,
        deploymentId: railway.deploymentId,
        existed: railway.existed,
      },
      initialOrder,
    }, 201);
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }, 502);
  }
}

function renderDashboardHtml(env) {
  const domain = cleanDomain(env.CF_DOMAIN) || 'mytunnels.fyi';
  const org = String(env.ROSTER_NAME || env.ORG_NAME || '').trim();
  const gcpProjectId = String(env.GCP_PROJECT_ID || '').trim();
  const rawRuntimeRepo = String(env.SUPER_RUNTIME_REPO || (org ? `${org}/cc-super` : '')).trim();
  const cleanRuntimeRepo = rawRuntimeRepo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const superRuntimeRepoUrl = cleanRuntimeRepo
    ? (/^https?:\/\//i.test(rawRuntimeRepo) ? rawRuntimeRepo.replace(/\.git$/i, '') : `https://github.com/${cleanRuntimeRepo}`)
    : '';
  const dispatchMeta = {
    orgName: org,
    rosterName: org,
    domain,
    gcpProjectId,
    superRuntimeRepo: cleanRuntimeRepo,
    superRuntimeRepoUrl,
  };
  const baseTitle = org ? `CC Dispatch — ${org}` : 'CC Dispatch';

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
      grid-template-columns: repeat(auto-fit, minmax(360px, 460px));
      justify-content: center;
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
      overflow: hidden;
      min-width: 0;
    }
    .card.state-attention { border-top-color: #e3b341; box-shadow: 0 0 0 1px #d2992255, 0 8px 24px rgba(210, 153, 34, 0.14); }
    .card.state-working { border-top-color: #3fb950; box-shadow: 0 0 0 1px #2ea04344, 0 8px 24px rgba(46, 160, 67, 0.12); }
    .card.state-barge { border-top-color: #bc8cff; box-shadow: 0 0 0 1px #8957e544, 0 8px 24px rgba(137, 87, 229, 0.12); }
    .card.state-idle { border-top-color: #58a6ff; }
    .card.state-offline { opacity: 0.68; border-top-color: #484f58; }

    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: nowrap; min-width: 0; }
    .worker-name { font-size: 17px; font-weight: 700; display: inline-flex; align-items: center; gap: 8px; white-space: nowrap; flex-shrink: 0; }
    .card-head-right { display: inline-flex; align-items: center; gap: 6px; flex-wrap: nowrap; min-width: 0; }
    .gh-badge { max-width: 175px; overflow: hidden; text-overflow: ellipsis; display: inline-flex; align-items: center; }
    button.help-circle {
      width: 24px;
      height: 24px;
      padding: 0;
      border-radius: 50%;
      font-size: 12px;
      font-weight: 700;
      flex-shrink: 0;
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
    }
    button.help-circle:hover { background: #30363d; color: #fff; }
    .card-sec {
      display: flex;
      flex-direction: column;
      gap: 9px;
      padding-top: 8px;
      border-top: 1px solid #21262d;
    }
    .card-sec-label {
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: #6e7681;
      text-align: center;
    }
    .session-footer {
      padding-top: 8px;
      border-top: 1px solid #21262d;
      display: flex;
      justify-content: center;
    }
    a.session-resume-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      width: 100%;
      padding: 6px 12px;
      border-radius: 8px;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #79c0ff;
      font-size: 12px;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      text-decoration: none;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    a.session-resume-btn:hover { background: #1f6feb22; border-color: #58a6ff; color: #a5d6ff; }
    .help-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; font-size: 12.5px; color: #c9d1d9; }
    .help-list li { display: flex; gap: 8px; align-items: baseline; }
    .help-key { flex-shrink: 0; font-weight: 600; color: #f0f6fc; background: #21262d; border: 1px solid #30363d; border-radius: 5px; padding: 1px 7px; font-size: 11px; white-space: nowrap; }
    .help-prompt-box { background: #0d1117; border: 1px solid #30363d; border-radius: 8px; padding: 10px 12px; }
    .help-prompt-pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.45; color: #e6edf3; }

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

    /* Work Section (Button + up to 5 work items box) */
    .work-row {
      display: flex;
      align-items: flex-start;
      gap: 8px;
    }
    .work-add-btn {
      flex-shrink: 0;
      padding: 6px 10px;
      white-space: nowrap;
      font-weight: 600;
    }
    .work-box {
      flex: 1 1 auto;
      min-width: 0;
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 7px;
      padding: 6px 9px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .work-box.clickable { cursor: pointer; }
    .work-box.clickable:hover { border-color: #388bfd; }
    .work-empty {
      font-size: 11.5px;
      line-height: 1.45;
      color: #6e7681;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .work-item {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      line-height: 1.35;
      min-width: 0;
    }
    .work-status {
      flex-shrink: 0;
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      padding: 1px 5px;
      border-radius: 4px;
      letter-spacing: 0.03em;
    }
    .work-status.active { background: #2386362b; color: #7ee787; border: 1px solid #2ea04366; }
    .work-status.waiting { background: #d299222b; color: #e3b341; border: 1px solid #d2992266; }
    .work-status.queued { background: #1f6feb26; color: #79c0ff; border: 1px solid #1f6feb55; }
    .work-title {
      flex: 1 1 auto;
      color: #e6edf3;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .work-prio {
      flex-shrink: 0;
      font-size: 10px;
      font-weight: 700;
      color: #8b949e;
      font-variant-numeric: tabular-nums;
    }
    .work-more {
      font-size: 10.5px;
      color: #79c0ff;
      text-align: right;
    }
    .work-prog {
      font-size: 11px;
      color: #8b949e;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
      cursor: pointer;
    }
    .work-prog:hover { color: #c9d1d9; }

    .meta { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; align-items: center; }
    .actions { display: flex; gap: 7px; flex-wrap: wrap; justify-content: center; align-items: center; margin-top: 2px; }
    .actions-row { display: flex; gap: 6px; flex-wrap: nowrap; justify-content: center; align-items: center; }
    .actions-row button, .actions-row a.btn { padding: 6px 10px; white-space: nowrap; }
    .actions-row .prio-face { padding: 6px 8px; }
    .actions a.btn.primary, .actions-row a.btn.primary { flex: 0 1 auto; }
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
    .plan-cell { display: flex; flex-direction: column; gap: 7px; }
    .plan-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 700; color: #e6edf3; }
    .plan-sub { font-size: 11.5px; color: #8b949e; display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .plan-bar-group { display: flex; flex-direction: column; gap: 4px; }
    .plan-bar-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 11.5px; }
    .plan-bar-label { font-weight: 600; color: #c9d1d9; }
    .plan-bar-label.fable { color: #d2a8ff; }
    .plan-bar-meta { color: #8b949e; font-variant-numeric: tabular-nums; }
    .meter-track.muted { opacity: 0.55; }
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
    .prio-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      font-size: 11.5px;
      font-weight: 700;
      color: #e6edf3;
      cursor: pointer;
    }
    .prio-wrap.p0 { border-color: #f85149; color: #ff7b72; }
    .prio-wrap.p1 { border-color: #d29922; color: #e3b341; }
    .prio-wrap.p2 { border-color: #1f6feb; color: #79c0ff; }
    .prio-wrap.p3 { border-color: #6e7681; color: #9da7b3; }
    .prio-face { padding: 2px 7px; pointer-events: none; white-space: nowrap; }
    .prio-native {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      opacity: 0;
      cursor: pointer;
    }
    .mode-strip {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    button.badge-btn {
      font-family: inherit;
      cursor: pointer;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
    }
    button.badge-btn:hover { filter: brightness(1.18); }
    a.badge { text-decoration: none; }
    a.badge:hover { filter: brightness(1.18); }
    #tip-box {
      position: fixed;
      z-index: 90;
      display: none;
      max-width: 320px;
      padding: 7px 10px;
      border-radius: 7px;
      background: #0d1117f5;
      border: 1px solid #30363d;
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.6);
      color: #e6edf3;
      font-size: 11.5px;
      line-height: 1.45;
      pointer-events: none;
      white-space: normal;
    }
    #tip-box.visible { display: block; }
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

    /* Orderbook Strip on Cards & Modal Drawer */
    .ob-strip {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12px;
    }
    .ob-strip.has-queued { border-color: #1f6feb66; }
    .ob-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-width: 0; }
    .ob-title { color: #e6edf3; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; }
    .ob-prog { color: #8b949e; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(1, 4, 9, 0.78);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 720px;
      max-height: 88vh;
      overflow-y: auto;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 14px;
      padding: 20px 22px;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.6);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid #21262d; padding-bottom: 12px; }
    .modal-head h2 { margin: 0; font-size: 17px; }
    .field { display: flex; flex-direction: column; gap: 5px; }
    .field label { font-size: 12px; font-weight: 600; color: #c9d1d9; }
    .field input, .field select, .field textarea {
      width: 100%;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 13px;
      font-family: inherit;
    }
    .field textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; min-height: 84px; resize: vertical; }
    .form-grid { display: grid; grid-template-columns: 1fr 140px; gap: 10px; }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .tab-btn.active { background: #1f6feb33; border-color: #1f6feb; color: #79c0ff; }
    .ob-list { display: flex; flex-direction: column; gap: 8px; }
    .ob-item {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12.5px;
    }
    .ob-item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .ob-strip.clickable { cursor: pointer; transition: border-color 0.15s, background 0.15s; }
    .ob-strip.clickable:hover { border-color: #388bfd; background: #131c2e; }
    .stale-strip {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      border-radius: 8px;
      background: #2b2111;
      border: 1px solid #d29922;
      color: #f0c674;
      font-size: 12px;
    }
    .ob-details { margin-top: 4px; }
    .ob-details summary { cursor: pointer; color: #79c0ff; font-size: 11.5px; user-select: none; }
    .ob-json {
      margin: 6px 0 0;
      padding: 8px 10px;
      border-radius: 7px;
      background: #090c10;
      border: 1px solid #21262d;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: #c9d1d9;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 220px;
      overflow: auto;
    }
    .ob-json a { color: #58a6ff; text-decoration: underline; }
    .docs-links { display: inline-flex; gap: 5px; flex-wrap: wrap; align-items: center; justify-content: center; font-size: 11px; color: #8b949e; }
    .docs-links a.doc-md-link, .docs-links a.preview-chip {
      color: #79c0ff;
      text-decoration: none;
      padding: 2px 7px;
      border-radius: 999px;
      background: #0d1117;
      border: 1px solid #21262d;
      transition: border-color 0.12s ease, background 0.12s ease;
    }
    .docs-links a.doc-md-link:hover, .docs-links a.preview-chip:hover {
      border-color: #58a6ff;
      background: #1f6feb22;
      color: #a5d6ff;
      text-decoration: none;
    }
    .docs-empty { font-size: 11px; color: #6e7681; }
    .docs-help-btn { width: 22px; height: 22px; font-size: 11px; flex-shrink: 0; }
    .docs-help-callout {
      background: #2b2111;
      border: 1px solid #d29922;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 12.5px;
      line-height: 1.48;
      color: #f0c674;
    }
    .docs-help-callout strong { color: #ffd97d; }
    .doc-preview-modal-box { max-width: 760px; width: 92vw; max-height: 82vh; }
    .doc-preview-head-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .doc-preview-head-actions .btn, .doc-preview-head-actions button { padding: 4px 9px; font-size: 11.5px; }
    .doc-pin-btn.pinned { background: #1f6feb33; border-color: #388bfd; color: #79c0ff; }
    .md-body {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 14px 16px;
      overflow: auto;
      max-height: 62vh;
      font-size: 13px;
      line-height: 1.55;
      color: #e6edf3;
    }
    .md-body h1, .md-body h2, .md-body h3, .md-body h4 { margin: 14px 0 8px; color: #f0f6fc; line-height: 1.3; }
    .md-body h1 { font-size: 18px; border-bottom: 1px solid #21262d; padding-bottom: 5px; margin-top: 2px; }
    .md-body h2 { font-size: 15.5px; border-bottom: 1px solid #21262d; padding-bottom: 4px; }
    .md-body h3 { font-size: 14px; }
    .md-body p { margin: 7px 0; }
    .md-body ul, .md-body ol { margin: 6px 0 10px 20px; padding: 0; }
    .md-body li { margin: 3px 0; }
    .md-body code { background: #21262d; padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: #79c0ff; }
    .md-body pre { background: #090c10; border: 1px solid #21262d; border-radius: 7px; padding: 10px 12px; overflow: auto; margin: 8px 0; }
    .md-body pre code { background: transparent; padding: 0; color: #e6edf3; font-size: 11.5px; }
    .md-body blockquote { margin: 8px 0; padding: 4px 12px; border-left: 3px solid #30363d; color: #8b949e; }
    .md-body hr { border: 0; border-top: 1px solid #21262d; margin: 12px 0; }
    .md-body a { color: #58a6ff; text-decoration: underline; }
    .alert-btn.active { background: #1f6feb33; border-color: #388bfd; color: #79c0ff; }
    a.railway-pill { text-decoration: none; color: #c9d1d9; }
    a.railway-pill:hover { border-color: #58a6ff; color: #f0f6fc; }
    .nw-preview {
      font-size: 11.5px;
      color: #8b949e;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 6px;
      padding: 6px 9px;
    }
    .nw-status {
      display: none;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 12.5px;
      line-height: 1.45;
    }
    .nw-status.info { display: block; background: #1f6feb22; border: 1px solid #1f6feb; color: #79c0ff; }
    .nw-status.ok { display: block; background: #23863626; border: 1px solid #2ea043; color: #7ee787; }
    .nw-status.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
    .nw-links { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
    .nw-help-panel {
      display: none;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 9px;
      padding: 11px 13px;
    }
    .nw-help-panel.open { display: block; }
    .nw-help-btn.active { border-color: #58a6ff; background: #1f6feb33; color: #79c0ff; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>CC Dispatch <span id="attention-badge" class="badge warn" style="display:none"></span></h1>
        <div class="sub">
          ${org ? `<span class="pill">Roster: ${escapeHtml(org)}</span>` : ''}
          <span class="pill">Domain: ${escapeHtml(domain)}</span>
          <span id="summary-pill" class="pill">Loading roster...</span>
          <span id="fleet-railway-pill" class="pill" style="display:none"></span>
          <span id="fleet-turns-pill" class="pill" style="display:none"></span>
          <span id="fleet-orders-pill" class="pill" style="display:none"></span>
          <span id="heartbeat-pill" class="pill"><span class="dot green pulse"></span>Live</span>
        </div>
      </div>
      <div class="controls">
        <button id="open-new-worker-btn" class="primary" type="button" data-tip="Provision a new isolated Crew (Cloudflare Tunnel + Railway project + /workspace volume) directly from Dispatch.">+ New Crew</button>
        <button id="open-new-order-btn" type="button">+ New Order</button>
        <button id="open-orderbook-btn" type="button">📋 Orderbook &amp; Progress</button>
        <button id="alerts-toggle-btn" class="alert-btn" type="button" title="Desktop notifications & subtle chime for Operator Feedback or Stale Orders">🔕 Alerts</button>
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
      <div class="empty">Discovering active crews in this roster...</div>
    </main>
  </div>

  <!-- Provision New Crew Modal -->
  <div id="new-worker-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2>🚀 Provision New Crew</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <button id="nw-help-btn" type="button" class="help-circle nw-help-btn" data-tip="Show field guide &amp; post-provisioning checklist" aria-label="Provision Crew Help">?</button>
          <button type="button" data-close-modal="new-worker-modal">✕</button>
        </div>
      </div>
      <div id="nw-help-panel" class="nw-help-panel">
        <ul class="help-list">
          <li><span class="help-key">Crew Slug</span><span>Lowercase letters, digits, and hyphens (e.g. <code>client-alpha</code>). Creates Railway project <code>cc-&lt;slug&gt;</code>, a persistent <code>/workspace</code> volume, private preview URL <code>https://&lt;slug&gt;-preview.${escapeHtml(domain)}</code>, and Cloudflare Tunnel <code>https://&lt;slug&gt;.${escapeHtml(domain)}</code>.</span></li>
          <li><span class="help-key">Crew Type</span><span><strong>🚧 Roadwork (Corhub)</strong> installs the full Roadwork framework in <code>/workspace/corhub/nexus</code> (Boss + 6 subagent Workers). <strong>🔧 Utility (Bare)</strong> starts with an empty <code>/workspace</code> (plain Claude Code + persistent <code>/workspace/.config</code> for OAuth &amp; GitHub).</span></li>
          <li><span class="help-key">Billing Mode</span><span><strong>Claude Sub</strong> is best for interactive, human-guided projects (persists OAuth on <code>/workspace</code>; enables Remote Control). <strong>Prefer Anthropic API or OpenRouter for recurring / factory / automated crews</strong>: API billing is built for unattended pipelines, avoids draining or hitting shared 5h/7d subscription caps &amp; rationing, and gives exact per-crew USD cost tracking (OpenRouter also unlocks multi-model / lower-cost routing). Keys go straight to Railway encrypted env vars (never stored in D1) and automatically park consumer OAuth so automated runs never fall back to your subscription.</span></li>
          <li><span class="help-key">Initial Work</span><span>Optional first task queued straight into the Dispatch Orderbook so it appears in the crew card's <strong>WORK</strong> section immediately.</span></li>
          <li><span class="help-key">Image (Adv.)</span><span>Pre-built GHCR crew image (defaults to <code>${escapeHtml(defaultWorkerImage(env))}</code>). Make sure the GHCR package is published &amp; Public (or <code>GHCR_TOKEN</code> is synced).</span></li>
          <li><span class="help-key">Next Steps</span><span>Wait ~30–60s for Railway to boot → click <strong>Connect GitHub</strong> (<code>/github-auth</code>) → click <strong>Open Terminal</strong> to sign in (if Claude Sub) &amp; start rolling.</span></li>
        </ul>
      </div>
      <form id="new-worker-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="form-grid">
          <div class="field">
            <label for="nw-slug">Crew Slug</label>
            <input id="nw-slug" name="slug" required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="e.g. client-alpha" autocomplete="off" />
          </div>
          <div class="field">
            <label for="nw-flavor">Crew Type</label>
            <select id="nw-flavor" name="workerFlavor">
              <option value="roadwork" selected>🚧 Roadwork (Corhub / Full Crew)</option>
              <option value="utility">🔧 Utility (Bare / empty /workspace)</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="nw-billing">Billing Mode</label>
          <select id="nw-billing" name="billingMode">
            <option value="interactive" selected>🔑 Claude Sub (Interactive OAuth)</option>
            <option value="anthropic-api">💳 Anthropic API Key</option>
            <option value="openrouter">🔀 OpenRouter</option>
          </select>
        </div>
        <div id="nw-preview" class="nw-preview">Railway: cc-&lt;slug&gt; (Roadwork) · URL: https://&lt;slug&gt;.${escapeHtml(domain)}/terminal</div>
        <div id="nw-api-fields" class="form-grid" style="display:none">
          <div class="field">
            <label for="nw-api-key">API Key (sent directly to Railway env, never stored in D1)</label>
            <input id="nw-api-key" name="apiKey" type="password" placeholder="sk-ant-... or sk-or-..." autocomplete="off" />
          </div>
          <div class="field">
            <label for="nw-model">Model Override (optional)</label>
            <input id="nw-model" name="model" placeholder="e.g. anthropic/claude-sonnet-4" autocomplete="off" />
          </div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="nw-work-title">Initial Work Item (optional)</label>
            <input id="nw-work-title" name="initialWorkTitle" placeholder="e.g. Stand up landing page & CI" />
          </div>
          <div class="field">
            <label for="nw-prio">Initial Work Priority</label>
            <select id="nw-prio" name="priority">
              <option value="0">P0 · Critical</option>
              <option value="1">P1 · High</option>
              <option value="2" selected>P2 · Normal</option>
              <option value="3">P3 · Background</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="nw-work-notes">Initial Work Notes (optional)</label>
          <textarea id="nw-work-notes" name="initialWorkDetails" style="min-height:58px" placeholder="Optional repo URL, acceptance criteria, or brief..."></textarea>
        </div>
        <details class="ob-details">
          <summary>Advanced: Pre-built Crew Container Image</summary>
          <div class="field" style="margin-top:8px">
            <label for="nw-image">GHCR / Docker Image</label>
            <input id="nw-image" name="image" placeholder="${escapeHtml(defaultWorkerImage(env))}" value="${escapeHtml(defaultWorkerImage(env))}" autocomplete="off" />
          </div>
        </details>
        <div id="nw-status" class="nw-status" role="status"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-worker-modal">Close</button>
          <button id="nw-submit-btn" type="submit" class="primary">🚀 Provision Crew</button>
        </div>
      </form>
    </div>
  </div>

  <!-- New Work Order Modal -->
  <div id="new-order-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2>Enqueue New Work Order</h2>
        <button type="button" data-close-modal="new-order-modal">✕</button>
      </div>
      <form id="new-order-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="form-grid">
          <div class="field">
            <label for="ord-slug">Target Crew Slug</label>
            <input id="ord-slug" name="worker_slug" list="worker-slugs-list" required placeholder="e.g. test-worker" autocomplete="off" />
            <datalist id="worker-slugs-list"></datalist>
          </div>
          <div class="field">
            <label for="ord-prio">Priority</label>
            <select id="ord-prio" name="priority">
              <option value="0">P0 · Critical</option>
              <option value="1">P1 · High</option>
              <option value="2" selected>P2 · Normal</option>
              <option value="3">P3 · Background</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="ord-title">Order Title</label>
          <input id="ord-title" name="title" required placeholder="e.g. Build marketing site for Acme Dental" />
        </div>
        <div class="field">
          <label for="ord-ref">External Ref (optional idempotency key)</label>
          <input id="ord-ref" name="external_ref" placeholder="e.g. stripe-inv-1234" />
        </div>
        <div class="field">
          <label for="ord-payload">Payload JSON (optional spec, repo URL, brief)</label>
          <textarea id="ord-payload" name="payload" placeholder='{"repo":"https://github.com/org/site","brief":"..."}'>{}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-order-modal">Cancel</button>
          <button type="submit" class="primary">Submit Work Order</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Orderbook & Progress Feed Modal -->
  <div id="orderbook-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2>📋 Dispatch Orderbook &amp; Progress Feed <span class="pill">60d retention</span></h2>
        <button type="button" data-close-modal="orderbook-modal">✕</button>
      </div>
      <div class="tabs">
        <button type="button" id="tab-orders" class="tab-btn active">Work Orders</button>
        <button type="button" id="tab-progress" class="tab-btn">Progress Feed</button>
        <select id="ob-filter-slug" class="prio-select" style="margin-left:auto">
          <option value="">All Crews</option>
        </select>
        <button type="button" id="ob-refresh-btn">Refresh</button>
      </div>
      <div id="ob-modal-body" class="ob-list">
        <div class="tick-empty">Loading...</div>
      </div>
    </div>
  </div>

  <!-- Read-Only Markdown Preview Modal (opens on ~450ms hover over any .md chip) -->
  <div id="doc-preview-modal" class="modal-backdrop">
    <div id="doc-preview-box" class="modal doc-preview-modal-box">
      <div class="modal-head">
        <h2 id="doc-preview-title" style="font-size:14.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace">📄 Document Preview</h2>
        <div class="doc-preview-head-actions">
          <button id="doc-pin-btn" class="doc-pin-btn" type="button" data-tip="Pin preview open so moving the cursor away does not close it.">📌 Pin</button>
          <a id="doc-view-gh" class="btn" href="#" target="_blank" rel="noopener noreferrer">View on GitHub ↗</a>
          <a id="doc-edit-gh" class="btn primary" href="#" target="_blank" rel="noopener noreferrer">✏️ Edit</a>
          <button type="button" data-close-modal="doc-preview-modal">✕</button>
        </div>
      </div>
      <div id="doc-preview-body" class="md-body">Loading...</div>
    </div>
  </div>

  <!-- Super Docs Concept & Setup Help Modal -->
  <div id="docs-help-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2 id="docs-help-title">📄 Super Docs Guide</h2>
        <button type="button" data-close-modal="docs-help-modal">✕</button>
      </div>
      <div class="docs-help-callout">
        <strong>Complete these docs before assigning a Super!</strong> Super Docs are read by the <strong>Super session</strong> (running in Antigravity or Codex) to define <em>how the Super should lead this crew to its intended destination</em>. Assigning a Super onto empty stubs leaves an ephemeral Super without a destination, quality bar, or escalation boundaries.
      </div>
      <div class="help-prompt-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;color:#8b949e;flex-wrap:wrap;">
          <span><strong>Guided Setup (Recommended):</strong> Paste into a <code>cc-super</code> session (Antigravity / Codex)</span>
          <div style="display:flex;gap:6px;align-items:center">
            <button id="docs-help-copy-btn" type="button" class="primary" style="padding:3px 9px;font-size:11px;">📋 Copy Prompt</button>
            <a id="docs-help-gh-link" class="btn" href="#" target="_blank" rel="noopener noreferrer" style="padding:3px 9px;font-size:11px;">Open in GitHub ↗</a>
          </div>
        </div>
        <pre id="docs-help-prompt" class="help-prompt-pre"></pre>
      </div>
      <ul class="help-list">
        <li><span class="help-key">Where They Live</span><span id="docs-help-arch">Stored in your roster&rsquo;s private <code>super-docs</code> GitHub repo under <code>crews/&lt;slug&gt;/</code> — strictly separate from the crew&rsquo;s code repo (<code>nexus-&lt;slug&gt;</code> or Utility <code>/workspace</code>). Roster-wide policy lives in <code>shared/PLAYBOOK.md</code>; every <code>.md</code> file under <code>crews/&lt;slug&gt;/</code> (including <code>notes/*.md</code>) appears automatically as a chip on this card.</span></li>
        <li><span class="help-key">How Super Uses Them</span><span>Every Super shift is <strong>ephemeral</strong> (can switch between Antigravity, Codex, or hosts anytime). On Turn 1 it runs <code>super-docs.sh hydrate &lt;slug&gt;</code> to load <code>shared/PLAYBOOK.md</code> + all crew docs, directs Claude Code in the Operator&rsquo;s voice (never revealing <code>super-docs</code> to Claude Code), and saves updated handoff/decisions via <code>super-docs.sh save</code> at shift end.</span></li>
        <li><span class="help-key">Complete Before Leading</span><span><strong><code>northstar.md</code></strong> (destination &amp; definition of done) · <strong><code>manifesto.md</code></strong> (principles, quality bar &amp; non-negotiables) · <strong><code>BRIEF.md</code></strong> (scope, stack, repos &amp; constraints) · <strong><code>PLAYBOOK_local.md</code></strong> (crew-specific rules, test/deploy gates &amp; when to escalate to you).</span></li>
        <li><span class="help-key">Auto-Updated by Super</span><span><strong><code>HANDOFF.md</code></strong> (shift-to-shift baton) and <strong><code>DECISIONS.md</code></strong> (running decision log) are maintained automatically by the Super during &amp; at the end of shifts — optional before Shift 1 unless you already have prior state or locked-in decisions to note.</span></li>
        <li><span class="help-key">How to Author</span><span>Run the <strong><code>cc-super-docs</code></strong> router in a Super session (voice-friendly, 1 question/turn): <strong>Project tier</strong> (<code>projects/&lt;project&gt;/</code>) via <code>cc-super-manifesto</code> (<code>northstar.md</code> + <code>manifesto.md</code>) → <code>cc-super-geometry</code> (<code>geometry.md</code> plane split &amp; tech stacks), then <strong>Crew tier</strong> (<code>projects/&lt;project&gt;/crews/&lt;slug&gt;/</code>) via <code>cc-super-charter</code> (self-contained <code>charter.md</code> seeded to the Crew) → <code>cc-super-brief</code> (<code>BRIEF.md</code>) → <code>cc-super-playbook</code> (<code>PLAYBOOK_local.md</code>). Hover any <code>.md</code> chip on a card to preview or click to edit in GitHub.</span></li>
      </ul>
    </div>
  </div>

  <!-- Crew Card Help Modal -->
  <div id="card-help-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2 id="card-help-title">Crew Guide</h2>
        <button type="button" data-close-modal="card-help-modal">✕</button>
      </div>
      <div id="card-help-snapshot" class="mode-strip" style="background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:8px 10px;"></div>
      <div class="help-prompt-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;color:#8b949e;">
          <span>New Machine / Cold Chat — Assign Super Prompt (zero secrets)</span>
          <button type="button" id="card-help-copy-btn" class="primary">📋 Copy Full Prompt</button>
        </div>
        <pre id="card-help-prompt" class="help-prompt-pre"></pre>
      </div>
      <ul class="help-list">
        <li><span class="help-key">Status</span><span><strong>Super status</strong> (click Paused to resume Super), <strong>Crew Type</strong> (Roadwork / Utility), live <strong>State</strong> (Shell Idle / Get On Road / Working / Idle), Claude <strong>CC Mode</strong> (Manual / Auto / Accept Edits / Plan / Bypass), and <strong>Billing</strong> mode.</span></li>
        <li><span class="help-key">Conversation</span><span>Side-by-side <strong>Super</strong> vs <strong>Claude Code</strong> liveness, context window fill &amp; turns (use <code>/autocompact 400k</code> in Terminal for ongoing token efficiency), and recent back-and-forth ticker.</span></li>
        <li><span class="help-key">Work</span><span>Click <strong>+ Work</strong> to queue a Dispatch work item for this crew; the box beside it displays up to 5 active/queued work items (click to open the full Orderbook).</span></li>
        <li><span class="help-key">Controls / Docs</span><span><strong>Assign Super</strong> (1-line copy for an active <code>cc-super</code> chat), <strong>Terminal</strong> (auto-launches Claude when idle), <strong>Control</strong>, <strong>Priority (P0–P3)</strong>, <strong>Pause Super</strong> (when active), <strong>Super Docs</strong> &amp; quick links (hover to preview, click to edit), plus <strong>🌐 Preview</strong> links whenever files exist in <code>/workspace/preview/</code> or a live dev server is running.</span></li>
        <li><span class="help-key">Session (Bottom)</span><span>Click <strong>▶ Session: &lt;id&gt;</strong> at the bottom of the card to open Terminal and resume that persisted Claude Code session directly.</span></li>
      </ul>
    </div>
  </div>

  <div id="tip-box" role="tooltip"></div>

  <script>
    const BASE_TITLE = ${JSON.stringify(baseTitle)};
    const DISPATCH_META = ${JSON.stringify(dispatchMeta)};
    const tipBoxEl = document.getElementById('tip-box');
    let tipTimer = null;
    function hideTip() {
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = null;
      if (tipBoxEl) tipBoxEl.classList.remove('visible');
    }
    function showTipFor(target) {
      const text = target && target.dataset ? target.dataset.tip : '';
      if (!text || !tipBoxEl) { hideTip(); return; }
      tipBoxEl.textContent = text;
      tipBoxEl.classList.add('visible');
      const rect = target.getBoundingClientRect();
      const tipRect = tipBoxEl.getBoundingClientRect();
      let left = rect.left + (rect.width / 2) - (tipRect.width / 2);
      left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
      let top = rect.bottom + 64;
      if (top + tipRect.height > window.innerHeight - 8) {
        top = Math.max(8, rect.top - tipRect.height - 16);
      }
      tipBoxEl.style.left = Math.round(left) + 'px';
      tipBoxEl.style.top = Math.round(top) + 'px';
    }
    document.addEventListener('pointerover', (e) => {
      const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (!target) { hideTip(); return; }
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = setTimeout(() => showTipFor(target), 120);
    });
    document.addEventListener('pointerout', (e) => {
      const from = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('[data-tip]') : null;
      if (from && from !== to) hideTip();
    });
    document.addEventListener('pointerdown', hideTip);
    window.addEventListener('scroll', hideTip, true);
    const gridEl = document.getElementById('fleet-grid');
    const planBarEl = document.getElementById('plan-bar');
    const summaryEl = document.getElementById('summary-pill');
    const fleetRailwayEl = document.getElementById('fleet-railway-pill');
    const fleetTurnsEl = document.getElementById('fleet-turns-pill');
    const fleetOrdersEl = document.getElementById('fleet-orders-pill');
    const attentionEl = document.getElementById('attention-badge');
    const heartbeatEl = document.getElementById('heartbeat-pill');
    const bannerEl = document.getElementById('banner');
    const refreshBtn = document.getElementById('refresh-btn');
    const autoEl = document.getElementById('auto-refresh');
    const newWorkerModal = document.getElementById('new-worker-modal');
    const newWorkerForm = document.getElementById('new-worker-form');
    const openNewWorkerBtn = document.getElementById('open-new-worker-btn');
    const nwSlugEl = document.getElementById('nw-slug');
    const nwFlavorEl = document.getElementById('nw-flavor');
    const nwBillingEl = document.getElementById('nw-billing');
    const nwApiFieldsEl = document.getElementById('nw-api-fields');
    const nwApiKeyEl = document.getElementById('nw-api-key');
    const nwPreviewEl = document.getElementById('nw-preview');
    const nwImageEl = document.getElementById('nw-image');
    const nwStatusEl = document.getElementById('nw-status');
    const nwSubmitBtn = document.getElementById('nw-submit-btn');
    const nwHelpBtn = document.getElementById('nw-help-btn');
    const nwHelpPanel = document.getElementById('nw-help-panel');
    const docPreviewModal = document.getElementById('doc-preview-modal');
    const docPreviewBox = document.getElementById('doc-preview-box');
    const docPreviewTitle = document.getElementById('doc-preview-title');
    const docPreviewBody = document.getElementById('doc-preview-body');
    const docViewGh = document.getElementById('doc-view-gh');
    const docEditGh = document.getElementById('doc-edit-gh');
    const docPinBtn = document.getElementById('doc-pin-btn');
    const newOrderModal = document.getElementById('new-order-modal');
    const orderbookModal = document.getElementById('orderbook-modal');
    const newOrderForm = document.getElementById('new-order-form');
    const slugsListEl = document.getElementById('worker-slugs-list');
    const obFilterSlugEl = document.getElementById('ob-filter-slug');
    const obBodyEl = document.getElementById('ob-modal-body');
    const tabOrdersBtn = document.getElementById('tab-orders');
    const tabProgressBtn = document.getElementById('tab-progress');
    const alertsToggleBtn = document.getElementById('alerts-toggle-btn');
    let activeObTab = 'orders';
    let alertsEnabled = false;
    try { alertsEnabled = localStorage.getItem('cc_orch_alerts_enabled') === '1'; } catch {}
    const seenAlertKeys = new Set();
    let hasInitialFleetLoad = false;

    function syncAlertsBtn() {
      if (!alertsToggleBtn) return;
      alertsToggleBtn.classList.toggle('active', alertsEnabled);
      alertsToggleBtn.textContent = alertsEnabled ? '🔔 Alerts: ON' : '🔕 Alerts';
    }
    syncAlertsBtn();

    function playAlertChime() {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(660, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12);
        gain.gain.setValueAtTime(0.06, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.26);
      } catch {}
    }

    function notifyNewAlerts(workers) {
      const currentKeys = new Set();
      const newMessages = [];
      for (const w of workers) {
        if (w.online && (w.operatorFeedback?.waiting || w.claudeState === 'waiting_operator')) {
          const k = 'fb:' + w.slug + ':' + (w.operatorFeedback?.id || w.operatorFeedback?.requestedAt || '1');
          currentKeys.add(k);
          if (hasInitialFleetLoad && !seenAlertKeys.has(k)) {
            newMessages.push(w.slug + ' needs Operator feedback' + (w.operatorFeedback?.question ? ': ' + w.operatorFeedback.question.slice(0, 80) : ''));
          }
        }
        if (w.online && w.staleOrder) {
          const k = 'stale:' + w.slug + ':' + w.staleOrder.orderId;
          currentKeys.add(k);
          if (hasInitialFleetLoad && !seenAlertKeys.has(k)) {
            newMessages.push(w.slug + ' has a stale order (' + w.staleOrder.orderId + ', silent ' + w.staleOrder.silentMinutes + 'm)');
          }
        }
      }
      seenAlertKeys.clear();
      currentKeys.forEach((k) => seenAlertKeys.add(k));
      hasInitialFleetLoad = true;
      if (!alertsEnabled || newMessages.length === 0) return;
      playAlertChime();
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification('CC Dispatch', { body: newMessages.join(' | ') });
        } catch {}
      }
    }

    function formatJsonWithLinks(obj) {
      if (!obj || (typeof obj === 'object' && Object.keys(obj).length === 0)) return '';
      const raw = esc(JSON.stringify(obj, null, 2));
      return raw.replace(new RegExp('https?://[^\\\\s"&<>]+', 'g'), (u) => '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>');
    }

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

      if (cp && (cp.sevenDayPct !== null || cp.fableSevenDayPct !== null)) {
        const allHasPct = cp.sevenDayPct !== null && cp.sevenDayPct !== undefined;
        const allPct = allHasPct ? Math.min(100, Math.max(0, Number(cp.sevenDayPct))) : 0;
        const allRem = Math.max(0, Math.round((100 - allPct) * 10) / 10);
        const allFill = allPct >= 85 ? 'high' : (allPct >= 70 ? 'mid' : 'low');
        const pace = fp.weeklyPace;
        const paceStr = pace ? ('Pace: ' + (pace.deltaPct >= 0 ? '+' : '') + pace.deltaPct + '% vs week') : 'Weekly quota';
        const allMetaText = allHasPct
          ? (allPct + '% used · ' + allRem + '% left' + (cp.sevenDayResetsAt ? ' · resets ' + fmtUntil(cp.sevenDayResetsAt) : ''))
          : 'Awaiting quota %';

        const fableHasPct = cp.fableSevenDayPct !== null && cp.fableSevenDayPct !== undefined;
        const fablePct = fableHasPct ? Math.min(100, Math.max(0, Number(cp.fableSevenDayPct))) : 0;
        const fableRem = Math.max(0, Math.round((100 - fablePct) * 10) / 10);
        const fableFill = fablePct >= 85 ? 'high' : (fablePct >= 70 ? 'mid' : 'low');
        const fableStats = fp.fableStats || { turns7d: 0, tokens7d: 0 };
        const fableResetIso = cp.fableSevenDayResetsAt || cp.sevenDayResetsAt || '';
        const fableMetaText = fableHasPct
          ? (fablePct + '% used · ' + fableRem + '% left' + (fableResetIso ? ' · resets ' + fmtUntil(fableResetIso) : ''))
          : (fableStats.turns7d > 0
              ? ('Awaiting quota % · 7d roster: ' + fableStats.turns7d + ' turn' + (fableStats.turns7d === 1 ? '' : 's') + (fableStats.tokens7d ? ' (' + fmtTokens(fableStats.tokens7d) + ' tok)' : ''))
              : 'Awaiting quota %');
        const fableTip = fableHasPct
          ? 'Fable 7-day subscription quota reported by Claude Code statusLine.'
          : 'Claude Code statusLine currently sends seven_day (All Claude) only; Fable % will auto-populate when exposed in statusLine rate_limits. Run /usage in Terminal to inspect exact Fable %.';

        cells.push(
          '<div class="plan-cell">' +
            '<div class="plan-head"><span>✦ 7 day usage</span><span class="badge ' + pm.cls + '">' + pm.label + '</span></div>' +
            '<div class="plan-bar-group">' +
              '<div class="plan-bar-row"><span class="plan-bar-label">All Claude</span><span class="plan-bar-meta">' + esc(allMetaText) + '</span></div>' +
              '<div class="meter-track' + (allHasPct ? '' : ' muted') + '"><div class="meter-fill ' + allFill + '" style="width:' + allPct + '%"></div></div>' +
            '</div>' +
            '<div class="plan-bar-group" data-tip="' + esc(fableTip) + '">' +
              '<div class="plan-bar-row"><span class="plan-bar-label fable">Fable</span><span class="plan-bar-meta">' + esc(fableMetaText) + '</span></div>' +
              '<div class="meter-track' + (fableHasPct ? '' : ' muted') + '"><div class="meter-fill ' + fableFill + '" style="width:' + fablePct + '%"></div></div>' +
            '</div>' +
            '<div class="plan-sub"><span>' + esc(paceStr) + '</span><span>All Claude · Fable</span></div>' +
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
            '<div class="plan-sub"><span>Resets in ' + esc(fmtUntil(op.fiveHourResetsAt || op.sevenDayResetsAt)) + '</span><span>Super quota</span></div>' +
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
        case 'ag': return { cls: 'ag', label: '👷 Super' };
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
        return { cardCls: 'state-barge', dotCls: 'purple', badgeCls: 'purple', badgeText: 'Super: Paused' + (w.pausedReason ? ' (' + w.pausedReason + ')' : ''), clickableResume: true };
      }
      if (w.staleOrder) {
        return { cardCls: 'state-attention', dotCls: 'amber pulse', badgeCls: 'warn', badgeText: 'Stale Order · ' + w.staleOrder.silentMinutes + 'm' };
      }
      if (w.claudeActivity === 'working') {
        return { cardCls: 'state-working', dotCls: 'green pulse', badgeCls: 'ok', badgeText: 'Claude Working' };
      }
      return { cardCls: 'state-idle', dotCls: 'blue', badgeCls: 'blue', badgeText: 'Super: Active · ' + (w.claudeActivity || 'idle') };
    }

    function getWorkerModeBadge(w) {
      const term = w.terminal || {};
      const paneStatus = term.paneStatus || '';
      const bil = w.billing || { mode: 'interactive', credentialsPresent: false };
      if (!w.online) return { cls: 'muted', text: '○ State: Offline', tip: 'Crew tunnel is offline.' };
      if (paneStatus === 'shell_idle') {
        if (bil.mode === 'interactive' && bil.credentialsPresent === false) {
          return { cls: 'warn', text: '⚠ State: Login Needed', tip: 'Tmux shell is idle and interactive claude sub is not signed in yet. Open Terminal to log in.' };
        }
        return { cls: 'muted', text: '○ State: Shell Idle', tip: 'Tmux is at an idle bash shell (Claude not running yet). Opening Terminal auto-launches cc-launch.' };
      }
      if (paneStatus === 'busy') {
        return { cls: 'warn', text: '⚙ State: Running ' + (term.foregroundCommand || 'cmd'), tip: 'A non-Claude foreground command is running in tmux.' };
      }
      const isBare = w.workerFlavor === 'bare' || term.workerFlavor === 'bare';
      if (paneStatus === 'claude_running') {
        if (w.claudeActivity === 'working') {
          return { cls: 'ok', text: '● State: Working', tip: 'Claude Code is actively running a turn.' };
        }
        if (!isBare && term.nexusInitialized === false) {
          return { cls: 'warn', text: '🛣️ State: Get On Road', tip: 'Claude is idle and crew init is not complete yet (corhub/nexus is empty). Open Terminal and click Get On Road.' };
        }
        if (!isBare && term.needsResumeChecks) {
          return { cls: 'warn', text: '🔄 State: Get Back On Road', tip: 'Session resumed after restart — corhub expects launch checks L1–L8 before continuing.' };
        }
        return { cls: 'blue', text: '● State: Ready (Idle)', tip: isBare ? 'Utility Claude Code crew is running in /workspace and ready.' : 'Claude Code is running, initialized, and ready for the next instruction.' };
      }
      if (w.claudeActivity === 'working') return { cls: 'ok', text: '● State: Working', tip: 'Claude Code is actively running a turn.' };
      if (w.claudeActivity === 'idle') return { cls: 'blue', text: '● State: Ready (Idle)', tip: 'Claude Code is idle and ready.' };
      return { cls: 'muted', text: '○ State: ' + (w.claudeActivity || 'Standing By'), tip: 'Live crew session state.' };
    }

    function getClaudePermissionModeBadge(w) {
      const cc = (w.telemetry && w.telemetry.claude) || {};
      const cs = w.claudeSettings || {};
      const raw = String(cc.permissionMode || cs.permissionMode || '').trim();
      const key = raw.toLowerCase();
      if (key === 'auto') {
        return { cls: 'ok', text: '⚡ CC Mode: Auto', tip: 'Claude Code permission mode: auto (classifier vets routine actions automatically).' };
      }
      if (key === 'acceptedits') {
        return { cls: 'blue', text: '✏️ CC Mode: Accept Edits', tip: 'Claude Code permission mode: acceptEdits (auto-approves file edits; prompts for other commands).' };
      }
      if (key === 'plan') {
        return { cls: 'purple', text: '📋 CC Mode: Plan', tip: 'Claude Code permission mode: plan (read-only analysis until you approve a plan).' };
      }
      if (key === 'dontask') {
        return { cls: 'muted', text: "🚫 CC Mode: Don't Ask", tip: 'Claude Code permission mode: dontAsk (auto-denies tools that would require prompting).' };
      }
      if (key === 'bypasspermissions') {
        return { cls: 'warn', text: '⚠️ CC Mode: Bypass', tip: 'Claude Code permission mode: bypassPermissions (runs tools without prompting inside isolated container).' };
      }
      if (key === 'default' || key === 'manual') {
        return { cls: 'muted', text: '🔐 CC Mode: Manual', tip: 'Claude Code permission mode: default / manual (asks before running edits or commands).' };
      }
      return { cls: 'muted', text: '🔐 CC Mode: Manual (default)', tip: 'Claude Code permission mode (updates live on every hook turn; switch with Shift+Tab inside Terminal).' };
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
        fleetTurnsEl.textContent = 'Roster Turns: 24h ' + (fr.turns24h || 0) + ' · 48h ' + (fr.turns48h || 0) + ' · 7d ' + (fr.turns7d || 0) + (fr.tokens24h ? ' (' + fmtTokens(fr.tokens24h) + ' tok/24h)' : '');
      }
      const rw = data.fleetRailway || {};
      if (fleetRailwayEl) {
        if (rw.enabled && rw.currentUsd !== null && rw.currentUsd !== undefined) {
          fleetRailwayEl.style.display = 'inline-flex';
          fleetRailwayEl.textContent = '🚂 Railway: $' + Number(rw.currentUsd).toFixed(2) + ' · ~$' + Number(rw.estimatedUsd || 0).toFixed(2) + '/mo';
          const b = rw.breakdown || {};
          const eb = rw.estimatedBreakdown || {};
          fleetRailwayEl.dataset.tip = 'Roster Railway compute spend across ' + (rw.workerProjectCount || 0) + ' crew(s) — Current: RAM $' + Number(b.memoryUsd || 0).toFixed(2) + ' · CPU $' + Number(b.cpuUsd || 0).toFixed(2) + ' · Disk $' + Number(b.diskUsd || 0).toFixed(2) + ' · Egress $' + Number(b.networkUsd || 0).toFixed(2) + ' | Est/mo: RAM $' + Number(eb.memoryUsd || 0).toFixed(2) + ' · CPU $' + Number(eb.cpuUsd || 0).toFixed(2) + ' (cached 5m; click Refresh for live pull).';
        } else {
          fleetRailwayEl.style.display = 'none';
        }
      }
      if (data.provisioning && data.provisioning.defaultImage && nwImageEl && !nwImageEl.dataset.userEdited) {
        nwImageEl.value = data.provisioning.defaultImage;
      }
      const fob = data.fleetOrderbook || {};
      if (fob.enabled) {
        fleetOrdersEl.style.display = 'inline-flex';
        fleetOrdersEl.textContent = 'Orders: ' + (fob.totalActive || 0) + ' active · ' + (fob.totalQueued || 0) + ' queued';
      }
      const prevFilter = obFilterSlugEl.value;
      slugsListEl.innerHTML = workers.map((w) => '<option value="' + esc(w.slug) + '"></option>').join('');
      obFilterSlugEl.innerHTML = '<option value="">All Crews</option>' + workers.map((w) => '<option value="' + esc(w.slug) + '"' + (w.slug === prevFilter ? ' selected' : '') + '>' + esc(w.slug) + '</option>').join('');
      renderPlanBar(data);
      notifyNewAlerts(workers);

      if (workers.length === 0) {
        gridEl.innerHTML = '<div class="empty">No active crews found in this roster yet. Click <strong>+ New Crew</strong> to spin one up.</div>';
        return;
      }

      gridEl.innerHTML = workers.map((w) => {
        const st = getCardStateClass(w);
        const tel = w.telemetry || {};
        const orch = tel.orchestrator || {};
        const cc = tel.claude || {};
        const roll = tel.rolling || {};
        const fb = w.operatorFeedback || {};
        const ob = w.orderbook || { queuedCount: 0, activeOrder: null, latestProgress: null };
        const rat = w.rationing || { priority: 'P2', planMode: 'normal', throttled: false, boosted: false, turns1h: 0, effectiveMaxTurnsPerHour: 20 };
        const prio = rat.priority || 'P2';
        const msgs = Array.isArray(tel.recentMessages) ? tel.recentMessages.slice(-4) : [];
        const bil = w.billing || { mode: 'interactive', isApiBilled: false, providerHost: 'claude.ai', sessionCostUsd: null };
        const cs = w.claudeSettings || { model: '', effort: 'default', promptSuggestionEnabled: false };

        // Super (left) vs Claude Code (right) labels & highlight
        const orchLabel = [orch.name || 'Super', orch.model, orch.effort ? '(' + orch.effort + ')' : ''].filter(Boolean).join(' · ');
        const orchSubParts = [];
        if (orch.turnsThisSession > 0) orchSubParts.push(orch.turnsThisSession + ' sends');
        if (orch.sessionTokens?.total > 0) orchSubParts.push(fmtTokens(orch.sessionTokens.total) + ' tok');
        if (orch.contextPct !== null && orch.contextPct !== undefined) orchSubParts.push('ctx ' + orch.contextPct + '%');
        const orchSubText = orchSubParts.join(' · ');

        const rawCcModel = cc.model || cs.model || bil.defaultModel || 'claude';
        const ccModelShort = String(rawCcModel).replace(new RegExp('^anthropic/', 'i'), '').replace(new RegExp('^claude-', 'i'), '');
        const ccEffort = (cs.effort && cs.effort !== 'default') ? cs.effort : (cc.effort && cc.effort !== 'default' ? cc.effort : '');
        const ccLabel = [ccModelShort, ccEffort ? '(' + ccEffort + ')' : ''].filter(Boolean).join(' · ');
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

        const prioOptions = [
          { v: 'P0', label: 'Priority 0 — Critical' },
          { v: 'P1', label: 'Priority 1 — High' },
          { v: 'P2', label: 'Priority 2 — Normal' },
          { v: 'P3', label: 'Priority 3 — Low' },
        ];
        const prioSelectHtml = (w.online && w.fullStatusAvailable)
          ? '<span class="prio-wrap ' + esc(prio.toLowerCase()) + '" data-tip="Crew Priority & Quota Rationing (' + esc(prio) + ') — click to choose Priority 0–3.">' +
              '<span class="prio-face">' + esc(prio) + ' ▾</span>' +
              '<select class="prio-native" data-priority-select="' + esc(w.slug) + '" aria-label="Crew priority">' +
                prioOptions.map((o) => '<option value="' + o.v + '"' + (o.v === prio ? ' selected' : '') + '>' + o.label + '</option>').join('') +
              '</select>' +
            '</span>'
          : '';

        const ghBadgeHtml = w.githubConnected === true
          ? '<a class="badge ok gh-badge" href="' + esc(w.urls.githubAuth) + '" target="_blank" rel="noopener noreferrer" data-tip="GitHub repo access active (' + esc(w.githubAccount || 'connected') + '). Click to manage at /github-auth.">GH ✓' + (w.githubAccount ? ' ' + esc(w.githubAccount) : '') + '</a>'
          : (w.githubConnected === false
              ? '<a class="badge warn gh-badge" href="' + esc(w.urls.githubAuth) + '" target="_blank" rel="noopener noreferrer" data-tip="GitHub repo token not connected yet. Click to connect at /github-auth.">GH ⚠</a>'
              : '');

        const statusBadgeHtml = st.clickableResume
          ? '<button type="button" class="badge ' + st.badgeCls + ' badge-btn" data-toggle="resume" data-slug="' + esc(w.slug) + '" data-tip="Super is paused — click here to resume Super oversight (same as /cc-super-resume).">' + esc(st.badgeText) + '</button>'
          : '<span class="badge ' + st.badgeCls + '" data-tip="Current Super status for ' + esc(w.slug) + '.">' + esc(st.badgeText) + '</span>';

        // Row 2: Super status + Crew Type + Road/Session State + Claude Permission Mode + Billing
        const modeInfo = getWorkerModeBadge(w);
        const ccPermInfo = getClaudePermissionModeBadge(w);
        const costStr = (bil.sessionCostUsd !== null && bil.sessionCostUsd !== undefined && Number.isFinite(Number(bil.sessionCostUsd)))
          ? ' · $' + Number(bil.sessionCostUsd).toFixed(2)
          : '';
        let billingBadgeHtml = '';
        if (w.fullStatusAvailable) {
          if (bil.mode === 'openrouter') {
            billingBadgeHtml = '<span class="badge purple" data-tip="Billing: Pay-as-you-go via OpenRouter (' + esc(bil.providerHost || 'openrouter.ai') + (bil.defaultModel ? ' · ' + bil.defaultModel : '') + '). Consumer OAuth is parked.">🔀 OpenRouter' + esc(costStr) + '</span>';
          } else if (bil.mode === 'anthropic-api' || bil.mode === 'custom-api') {
            billingBadgeHtml = '<span class="badge warn" data-tip="Billing: Pay-as-you-go API (' + esc(bil.providerHost || 'api.anthropic.com') + '). Consumer OAuth is parked.">💳 ' + (bil.mode === 'anthropic-api' ? 'Anthropic API' : esc(bil.providerHost || 'Custom API')) + esc(costStr) + '</span>';
          } else {
            billingBadgeHtml = '<span class="pill" data-tip="Billing: Interactive claude.ai Pro/Max subscription (OAuth persisted on /workspace; Remote Control enabled).">🔑 Billing (claude sub)</span>';
          }
        }
        let railwayBadgeHtml = '';
        if (w.railway && w.railway.currentUsd !== null && w.railway.currentUsd !== undefined) {
          const rb = w.railway.breakdown || {};
          const reb = w.railway.estimatedBreakdown || {};
          const rwTip = 'Railway spend for ' + w.slug + ' — Current: $' + Number(w.railway.currentUsd).toFixed(2) + ' (RAM $' + Number(rb.memoryUsd || 0).toFixed(2) + ', CPU $' + Number(rb.cpuUsd || 0).toFixed(2) + ', Disk $' + Number(rb.diskUsd || 0).toFixed(2) + ', Egress $' + Number(rb.networkUsd || 0).toFixed(2) + ') · Est/mo: ~$' + Number(w.railway.estimatedUsd || 0).toFixed(2) + ' (RAM $' + Number(reb.memoryUsd || 0).toFixed(2) + ', CPU $' + Number(reb.cpuUsd || 0).toFixed(2) + '). Click to open in Railway.';
          railwayBadgeHtml = '<a class="pill railway-pill" href="' + esc(w.railway.dashboardUrl || 'https://railway.com') + '" target="_blank" rel="noopener noreferrer" data-tip="' + esc(rwTip) + '">🚂 $' + Number(w.railway.currentUsd).toFixed(2) + ' · ~$' + Number(w.railway.estimatedUsd || 0).toFixed(2) + '/mo</a>';
        }
        const isUtilityCrew = w.workerFlavor === 'bare' || (w.terminal && w.terminal.workerFlavor === 'bare');
        const flavorBadgeHtml = w.fullStatusAvailable
          ? (isUtilityCrew
              ? '<span class="pill" data-tip="Crew Type: Utility (bare empty /workspace; plain Claude Code).">🔧 Utility</span>'
              : '<span class="pill" data-tip="Crew Type: Roadwork (Corhub framework in /workspace/corhub/nexus).">🚧 Roadwork</span>')
          : '';
        const modeStripHtml =
          '<div class="mode-strip">' +
            statusBadgeHtml +
            flavorBadgeHtml +
            '<span class="badge ' + esc(modeInfo.cls) + '" data-tip="' + esc(modeInfo.tip) + '">' + esc(modeInfo.text) + '</span>' +
            (w.fullStatusAvailable ? '<span class="badge ' + esc(ccPermInfo.cls) + '" data-tip="' + esc(ccPermInfo.tip) + '">' + esc(ccPermInfo.text) + '</span>' : '') +
            billingBadgeHtml +
            railwayBadgeHtml +
          '</div>';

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
                '<input type="text" data-reply-input="' + esc(w.slug) + '" value="' + esc(draftVal) + '" placeholder="Type reply for Super..." autocomplete="off" />' +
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
          ? '<div class="meter-wrap" data-tip="Context window fill. Open Terminal to run /compact or run /autocompact XXXk on the command line (suggest /autocompact 400k) to set ongoing context efficiency.">' +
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
              '<span class="tick-text" data-tip="' + esc(m.text) + '">' + esc(m.text) + '</span>' +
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

        // Super Docs row (Docs button + ? Super Docs guide on same line as all crew .md files; click -> GitHub, hover ~450ms -> read-only modal)
        const docInfo = w.docs || {};
        const docRootDir = docInfo.rootDir || 'crews';
        const docsRowParts = [];
        if (w.urls?.docs) {
          docsRowParts.push('<a class="btn" href="' + esc(w.urls.docs) + '" target="_blank" rel="noopener noreferrer" data-tip="Open ' + esc(docRootDir) + '/' + esc(w.slug) + ' Super Docs folder in GitHub">📄 Docs</a>');
        }
        docsRowParts.push('<button type="button" class="help-circle docs-help-btn" data-open-docs-help="' + esc(w.slug) + '" data-tip="About Super Docs — where they live, how Super uses them to lead ' + esc(w.slug) + ', and why to complete them before assigning a Super." aria-label="Super Docs Guide for ' + esc(w.slug) + '">?</button>');
        if (docInfo.enabled) {
          const mdFiles = Array.isArray(docInfo.files) ? docInfo.files : [];
          if (mdFiles.length) {
            docsRowParts.push(
              '<span class="docs-links">' +
                mdFiles.map((f) => (
                  '<a class="doc-md-link" href="' + esc(f.htmlUrl) + '" target="_blank" rel="noopener noreferrer"' +
                    ' data-doc-preview="1"' +
                    ' data-doc-slug="' + esc(w.slug) + '"' +
                    ' data-doc-path="' + esc(f.relPath) + '"' +
                    ' data-doc-label="' + esc(f.label) + '"' +
                    ' data-doc-edit="' + esc(f.editUrl) + '">' +
                    esc(f.label) +
                  '</a>'
                )).join('') +
              '</span>'
            );
          } else {
            docsRowParts.push('<span class="docs-empty">No .md files in ' + esc(docRootDir) + '/' + esc(w.slug) + ' yet</span>');
          }
        } else if (w.urls?.handoff) {
          const fallbackTip = docInfo.needsToken
            ? 'Click to open on GitHub. Add read-only SCL_SUPER_DOCS_RO_TOKEN to auto-list all .md files and enable hover preview.'
            : 'Click to open on GitHub.';
          const fallbackDocs = [
            { label: 'HANDOFF', url: w.urls.handoff },
            { label: 'northstar', url: w.urls.northstar },
            { label: 'PLAYBOOK_local', url: w.urls.playbookLocal },
          ];
          docsRowParts.push(
            '<span class="docs-links">' +
              fallbackDocs.map((f) => (
                '<a class="doc-md-link" href="' + esc(f.url) + '" target="_blank" rel="noopener noreferrer" data-tip="' + esc(fallbackTip) + '">' + esc(f.label) + '</a>'
              )).join('') +
            '</span>'
          );
        }
        if (!w.fullStatusAvailable) docsRowParts.push('<span class="pill">Tunnel: ' + esc(w.tunnelStatus) + '</span>');

        // Operator Review Preview row (auto-appears when /workspace/preview/ has files or a live dev server is listening)
        const pv = w.preview || null;
        const pvFiles = Array.isArray(pv?.files) ? pv.files : [];
        const pvLivePort = pv && Number.isInteger(pv.livePort) ? pv.livePort : null;
        const previewRowParts = [];
        if (pv && (pvLivePort || pvFiles.length > 0)) {
          previewRowParts.push(
            '<a class="btn" href="' + esc(pv.galleryUrl || pv.url) + '" target="_blank" rel="noopener noreferrer" data-tip="Open isolated private preview gallery for /workspace/preview/ on ' + esc(w.slug) + ' (' + esc(pv.url) + ').">🌐 Preview</a>'
          );
          if (pvLivePort) {
            previewRowParts.push(
              '<a class="badge ok" href="' + esc(pv.url) + '" target="_blank" rel="noopener noreferrer" data-tip="Live dev server running on 127.0.0.1:' + pvLivePort + ' — opens at root of ' + esc(pv.url) + ' behind Cloudflare Access.">🚀 Live App (:' + pvLivePort + ')</a>'
            );
          }
          if (pvFiles.length > 0) {
            const shown = pvFiles.slice(0, 6);
            const extra = pvFiles.length - shown.length;
            previewRowParts.push(
              '<span class="docs-links">' +
                shown.map((f) => (
                  '<a class="preview-chip" href="' + esc(f.url) + '" target="_blank" rel="noopener noreferrer" data-tip="Open /workspace/preview/' + esc(f.relPath) + ' on private preview domain">' + esc(f.name) + '</a>'
                )).join('') +
                (extra > 0 ? '<a class="preview-chip" href="' + esc(pv.galleryUrl || pv.url) + '" target="_blank" rel="noopener noreferrer" data-tip="View all ' + pvFiles.length + ' preview files in gallery">+' + extra + ' more</a>' : '') +
              '</span>'
            );
          }
        }

        const sessionFooterHtml = w.lastSessionId
          ? '<div class="session-footer">' +
              '<a class="session-resume-btn" href="' + esc(w.urls.terminal + '?resume=' + encodeURIComponent(w.lastSessionId)) + '" target="_blank" rel="noopener noreferrer" data-tip="Click to open Terminal and resume Claude Code session ' + esc(w.lastSessionId) + ' (or attach if already running).">▶ Session: ' + esc(w.lastSessionId.slice(0, 12)) + '</a>' +
            '</div>'
          : '';

        // Only show Pause Super when active (when paused, click 'Super: Paused' badge in card header to resume)
        const quickToggle = (w.online && w.fullStatusAvailable && !w.orchestrationPaused)
          ? '<button type="button" class="pause" data-toggle="pause" data-slug="' + esc(w.slug) + '" data-tip="Pause Super automation so you can steer manually (click Super: Paused to resume).">⏸ Pause Super</button>'
          : '';

        // Stale / Orphaned Order alert strip
        const staleStripHtml = w.staleOrder
          ? '<div class="stale-strip"><span>⚠️ <strong>Stale Order (' + esc(w.staleOrder.orderId) + ')</strong> — CC idle &amp; Super silent for ' + esc(w.staleOrder.silentMinutes) + 'm</span><button type="button" data-copy-pickup="' + esc(w.slug) + '" data-tip="Copy &quot;Super, take the lead on ' + esc(w.slug) + '.&quot; for cc-super">👷 Assign Super</button></div>'
          : '';

        // Roadwork External Waits alert strip (populated by /api/roadwork/notify/:slug)
        const openWaits = Array.isArray(w.externalWaits) ? w.externalWaits : [];
        const externalWaitsStripHtml = openWaits.length
          ? openWaits.slice(0, 3).map((ew) =>
              '<div class="stale-strip"><span>⏳ <strong>External Wait (' + esc(ew.item) + ')</strong> — ' + esc(ew.what) + (ew.who_acts ? ' <em>(' + esc(ew.who_acts) + ')</em>' : '') + '</span><button type="button" data-clear-wait="' + esc(ew.id) + '" data-tip="Mark this external wait cleared so Roadwork status-url sees it as cleared">✓ Cleared</button></div>'
            ).join('')
          : '';

        // Per-crew Work section (up to 5 active/queued work items beside + Work button)
        const rawWorkItems = Array.isArray(ob.items) && ob.items.length
          ? ob.items.slice(0, 5)
          : (ob.activeOrder ? [ob.activeOrder] : []);
        const totalOpenWork = Number(ob.activeCount || 0) + Number(ob.queuedCount || 0);
        const workMoreCount = Math.max(0, totalOpenWork - rawWorkItems.length);
        const workItemsHtml = rawWorkItems.length
          ? rawWorkItems.map((item) => {
              const stCls = item.status === 'waiting_operator'
                ? 'waiting'
                : (item.status === 'queued' ? 'queued' : 'active');
              const stLabel = item.status === 'in_progress'
                ? 'active'
                : (item.status === 'waiting_operator' ? 'waiting' : item.status);
              const prioTag = Number.isFinite(Number(item.priority)) ? ('P' + Number(item.priority)) : '';
              return (
                '<div class="work-item">' +
                  '<span class="work-status ' + stCls + '">' + esc(stLabel) + '</span>' +
                  '<span class="work-title">' + esc(item.title || item.id) + '</span>' +
                  (prioTag ? '<span class="work-prio">' + esc(prioTag) + '</span>' : '') +
                '</div>'
              );
            }).join('') +
            (workMoreCount > 0
              ? '<div class="work-more">+' + workMoreCount + ' more · click to open Orderbook</div>'
              : '')
          : '<div class="work-empty">Use +Work button to add work item</div>';
        const workBoxTip = rawWorkItems.length
          ? ('Click to view all work items & progress for ' + w.slug + ' in Orderbook.')
          : ('No active or queued work items for ' + w.slug + '. Use + Work to add one.');
        const lp = ob.latestProgress;
        const workProgHtml = lp
          ? '<div class="work-prog" data-open-ob-slug="' + esc(w.slug) + '" data-tip="Latest crew progress — click to open Orderbook">📣 [' + esc(lp.phase) + (lp.percent !== null ? ' ' + lp.percent + '%' : '') + '] ' + esc(lp.summary) + ' · ' + fmtElapsed(lp.created_at) + ' ago</div>'
          : '';
        const workSecHtml =
          '<div class="card-sec">' +
            '<div class="card-sec-label">Work</div>' +
            '<div class="work-row">' +
              '<button type="button" class="work-add-btn" data-new-order-slug="' + esc(w.slug) + '" data-tip="Add a new Dispatch work item for ' + esc(w.slug) + '.">+ Work</button>' +
              '<div class="work-box' + (rawWorkItems.length ? ' clickable' : '') + '"' + (rawWorkItems.length ? ' data-open-ob-slug="' + esc(w.slug) + '"' : '') + ' data-tip="' + esc(workBoxTip) + '">' +
                workItemsHtml +
              '</div>' +
            '</div>' +
            workProgHtml +
          '</div>';

        const convBodyHtml = (w.fullStatusAvailable
          ? '<div class="split">' +
              '<div class="side ' + leftSideCls + '">' +
                '<div class="side-top"><span>👷 Super</span></div>' +
                '<div class="side-model" data-tip="' + esc(orchLabel) + '">' + esc(orchLabel) + '</div>' +
                '<div class="side-clock ' + leftClockCls + '" data-live-ts="' + esc(w.orchestrationPaused ? w.pausedAt : (fb.waiting ? fb.requestedAt : orch.lastSentAt)) + '" data-live-prefix="' + esc(w.orchestrationPaused ? 'Paused ' : (fb.waiting ? 'Waiting ' : 'Sent ')) + '" data-live-suffix="' + esc(!w.orchestrationPaused && !fb.waiting && orch.lastSentAt ? ' ago' : '') + '">' + esc(leftClockText) + '</div>' +
                (orchSubText ? '<div class="side-sub">' + esc(orchSubText) + '</div>' : '') +
              '</div>' +
              '<div class="side ' + rightSideCls + '">' +
                '<div class="side-top"><span>✦ Claude Code</span></div>' +
                '<div class="side-model" data-tip="' + esc(ccLabel) + '">' + esc(ccLabel) + '</div>' +
                '<div class="side-clock ' + rightClockCls + '" data-live-ts="' + esc(isWorking ? (cc.lastTurnStartedAt || orch.lastSentAt) : cc.lastReplyAt) + '" data-live-prefix="' + esc(isWorking ? 'Thinking · ' : (cc.lastReplyAt ? 'Replied ' : '')) + '" data-live-suffix="' + esc(!isWorking && cc.lastReplyAt ? ' ago' : '') + '">' + esc(rightClockText) + '</div>' +
                '<div class="side-sub">' + esc(ccHourlyCapStr) + '</div>' +
              '</div>' +
            '</div>'
          : '') +
          meterHtml +
          tickerHtml;

        return (
          '<section class="card ' + st.cardCls + '">' +
            '<div class="card-head">' +
              '<div class="worker-name"><span class="dot ' + st.dotCls + '"></span>' + esc(w.slug) + '</div>' +
              '<div class="card-head-right">' +
                ghBadgeHtml +
                '<button type="button" class="help-circle" data-open-card-help="' + esc(w.slug) + '" data-tip="Crew card guide & full New-Machine Assign Super prompt for ' + esc(w.slug) + '." aria-label="Help for ' + esc(w.slug) + '">?</button>' +
              '</div>' +
            '</div>' +
            '<div class="card-sec">' +
              '<div class="card-sec-label">Status</div>' +
              modeStripHtml +
              rationStripHtml +
              staleStripHtml +
              externalWaitsStripHtml +
              toolStripHtml +
              feedbackBoxHtml +
            '</div>' +
            (convBodyHtml
              ? '<div class="card-sec">' +
                  '<div class="card-sec-label">Conversation</div>' +
                  convBodyHtml +
                '</div>'
              : '') +
            workSecHtml +
            '<div class="card-sec">' +
              '<div class="card-sec-label">Controls / Docs</div>' +
              '<div class="actions-row">' +
                '<button type="button" data-copy-pickup="' + esc(w.slug) + '" data-tip="Copies &quot;Super, take the lead on ' + esc(w.slug) + '.&quot; for cc-super (new machine? click ? at top right of card).">👷 Assign Super</button>' +
                '<a class="btn primary" href="' + esc(w.urls.terminal) + '" target="_blank" rel="noopener noreferrer" data-tip="Open context-aware web terminal (auto-launches Claude if shell is idle).">Terminal</a>' +
                '<a class="btn" href="' + esc(w.urls.control) + '" target="_blank" rel="noopener noreferrer" data-tip="Open the /control page for this crew.">Control</a>' +
                (w.urls.secrets ? '<a class="btn" href="' + esc(w.urls.secrets) + '" target="_blank" rel="noopener noreferrer" data-tip="Open password-masked /tooling-secrets form (dev/CLI tooling keys only; zero restart).">🔑 Secrets</a>' : '') +
                prioSelectHtml +
              '</div>' +
              (quickToggle ? '<div class="actions">' + quickToggle + '</div>' : '') +
              (docsRowParts.length ? '<div class="meta">' + docsRowParts.join('') + '</div>' : '') +
              (previewRowParts.length ? '<div class="meta">' + previewRowParts.join('') + '</div>' : '') +
            '</div>' +
            sessionFooterHtml +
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

    async function loadFleet(forceFresh = false) {
      refreshBtn.disabled = true;
      try {
        const res = await fetch(forceFresh ? '/api/fleet?refresh=1' : '/api/fleet', { headers: { 'X-Requested-With': 'fetch' } });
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
      const cardHelpBtn = e.target.closest('button[data-open-card-help]');
      if (cardHelpBtn) {
        openCardHelpModal(cardHelpBtn.dataset.openCardHelp);
        return;
      }

      const docsHelpBtn = e.target.closest('button[data-open-docs-help]');
      if (docsHelpBtn) {
        openDocsHelpModal(docsHelpBtn.dataset.openDocsHelp);
        return;
      }

      const clearWaitBtn = e.target.closest('button[data-clear-wait]');
      if (clearWaitBtn) {
        const waitId = clearWaitBtn.dataset.clearWait;
        clearWaitBtn.disabled = true;
        try {
          const res = await fetch('/api/roadwork/waits/' + encodeURIComponent(waitId) + '/clear', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ cleared_words: 'Marked cleared via CC Dispatch' }),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.ok) {
            showBanner('error', (data && data.error) || 'Failed to clear external wait');
          } else {
            showBanner('info', 'External wait marked cleared — Roadwork status-url will now report cleared.');
            await fetchFleet(true);
          }
        } catch {
          showBanner('error', 'Network error clearing external wait');
        } finally {
          clearWaitBtn.disabled = false;
        }
        return;
      }

      const copyBtn = e.target.closest('button[data-copy-pickup]');
      if (copyBtn) {
        const slug = copyBtn.dataset.copyPickup;
        const prompt = 'Super, take the lead on ' + slug + '.';
        try {
          if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(prompt);
          const orig = copyBtn.textContent;
          copyBtn.textContent = '✓ Copied';
          setTimeout(() => { copyBtn.textContent = orig; }, 1400);
          showBanner('info', 'Copied "' + prompt + '" — paste into cc-super (new machine? click ? on the card for the full setup prompt)');
        } catch {
          showBanner('info', 'Assign Super prompt: ' + prompt);
        }
        return;
      }

      const openObStrip = e.target.closest('[data-open-ob-slug]');
      if (openObStrip && !e.target.closest('button, a')) {
        obFilterSlugEl.value = openObStrip.dataset.openObSlug;
        activeObTab = 'orders';
        tabOrdersBtn.classList.add('active');
        tabProgressBtn.classList.remove('active');
        orderbookModal.classList.add('open');
        loadOrderbookModal();
        return;
      }

      const newOrdBtn = e.target.closest('button[data-new-order-slug]');
      if (newOrdBtn) {
        document.getElementById('ord-slug').value = newOrdBtn.dataset.newOrderSlug;
        newOrderModal.classList.add('open');
        document.getElementById('ord-title').focus();
        return;
      }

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

    async function loadOrderbookModal() {
      const slug = obFilterSlugEl.value;
      obBodyEl.innerHTML = '<div class="tick-empty">Loading...</div>';
      try {
        if (activeObTab === 'orders') {
          const url = '/api/orders?limit=80' + (slug ? '&worker_slug=' + encodeURIComponent(slug) : '');
          const data = await (await fetch(url, { headers: { 'X-Requested-With': 'fetch' } })).json();
          const orders = data.orders || [];
          if (!orders.length) {
            obBodyEl.innerHTML = '<div class="tick-empty">No work orders found.</div>';
            return;
          }
          obBodyEl.innerHTML = orders.map((o) => {
            const stCls = o.status === 'completed' ? 'ok' : (o.status === 'failed' || o.status === 'cancelled' ? 'muted' : (o.status === 'waiting_operator' ? 'warn' : 'blue'));
            const actBtns = (o.status === 'queued' || o.status === 'claimed' || o.status === 'in_progress')
              ? '<button type="button" data-ob-status="cancelled" data-ob-slug="' + esc(o.worker_slug) + '" data-ob-id="' + esc(o.id) + '">Cancel</button>'
              : (o.status === 'failed' || o.status === 'cancelled'
                  ? '<button type="button" data-ob-status="queued" data-ob-slug="' + esc(o.worker_slug) + '" data-ob-id="' + esc(o.id) + '">Requeue</button>'
                  : '');
            const payloadHtml = formatJsonWithLinks(o.payload);
            const resultHtml = formatJsonWithLinks(o.result);
            const drawers =
              (payloadHtml ? '<details class="ob-details"><summary>Payload JSON</summary><pre class="ob-json">' + payloadHtml + '</pre></details>' : '') +
              (resultHtml ? '<details class="ob-details"><summary>Result JSON</summary><pre class="ob-json">' + resultHtml + '</pre></details>' : '');
            return '<div class="ob-item">' +
              '<div class="ob-item-head"><strong>📦 ' + esc(o.id) + ' · ' + esc(o.title) + '</strong><div style="display:flex;gap:6px;align-items:center"><span class="pill">' + esc(o.worker_slug) + '</span><span class="pill">P' + esc(o.priority) + '</span><span class="badge ' + stCls + '">' + esc(o.status) + '</span>' + actBtns + '</div></div>' +
              (o.result_summary ? '<div style="color:#9da7b3">' + esc(o.result_summary) + '</div>' : '') +
              '<div style="font-size:11px;color:#6e7681">Created ' + fmtElapsed(o.created_at) + ' ago' + (o.claimed_by ? ' · Claimed by ' + esc(o.claimed_by) : '') + (o.external_ref ? ' · Ref: ' + esc(o.external_ref) : '') + '</div>' +
              drawers +
            '</div>';
          }).join('');
        } else {
          const url = '/api/progress?limit=80' + (slug ? '&worker_slug=' + encodeURIComponent(slug) : '');
          const data = await (await fetch(url, { headers: { 'X-Requested-With': 'fetch' } })).json();
          const items = data.progress || [];
          if (!items.length) {
            obBodyEl.innerHTML = '<div class="tick-empty">No progress updates yet.</div>';
            return;
          }
          obBodyEl.innerHTML = items.map((p) => {
            const detHtml = formatJsonWithLinks(p.details);
            return '<div class="ob-item">' +
              '<div class="ob-item-head"><span>📣 <strong>' + esc(p.worker_slug) + '</strong>' + (p.order_id ? ' · <code>' + esc(p.order_id) + '</code>' : '') + '</span><div style="display:flex;gap:6px"><span class="badge blue">' + esc(p.phase) + (p.percent !== null ? ' ' + p.percent + '%' : '') + '</span><span class="pill">' + esc(p.author) + '</span><span class="tick-age">' + fmtElapsed(p.created_at) + ' ago</span></div></div>' +
              '<div>' + esc(p.summary) + '</div>' +
              (detHtml ? '<details class="ob-details"><summary>Details JSON</summary><pre class="ob-json">' + detHtml + '</pre></details>' : '') +
            '</div>';
          }).join('');
        }
      } catch (err) {
        obBodyEl.innerHTML = '<div class="tick-empty">Error: ' + esc(err && err.message ? err.message : err) + '</div>';
      }
    }

    const cardHelpModal = document.getElementById('card-help-modal');
    const cardHelpTitleEl = document.getElementById('card-help-title');
    const cardHelpSnapshotEl = document.getElementById('card-help-snapshot');
    const cardHelpPromptEl = document.getElementById('card-help-prompt');
    const cardHelpCopyBtn = document.getElementById('card-help-copy-btn');

    function buildDispatchFullHandoffPrompt(w) {
      const slug = w.slug;
      const rosterName = String(DISPATCH_META.rosterName || DISPATCH_META.orgName || '').trim();
      const gcpProject = String(DISPATCH_META.gcpProjectId || '').trim();
      const runtimeRepoUrl = String(DISPATCH_META.superRuntimeRepoUrl || '').trim();
      const crewOrigin = (w.urls && w.urls.terminal) ? w.urls.terminal.replace(new RegExp('/terminal.*$'), '') : '';
      const dispatchOrigin = window.location.origin || '';
      const lines = [];
      lines.push('Super, take the lead on crew "' + slug + '"' + (rosterName ? ' (roster: ' + rosterName + ')' : '') + '.');
      lines.push('');
      lines.push('If this machine is not set up for cc-super yet:');
      lines.push('1. Open an existing local clone of cc-super, or clone ' + (runtimeRepoUrl || "your roster's cc-super repo") + '.');
      lines.push('2. Read its AGENTS.md and .agents/skills/cc-super-drive/SKILL.md.');
      const preflightParts = ['./scripts/super-preflight.sh'];
      if (rosterName) preflightParts.push('--roster ' + rosterName);
      if (gcpProject) preflightParts.push('--gcp-project ' + gcpProject);
      preflightParts.push('--slug ' + slug);
      lines.push('3. Run: ' + preflightParts.join(' ') + ' — walk me through any missing prerequisite (node >= 22, gcloud auth login, or GitHub access to super-docs).');
      const coordParts = [];
      if (crewOrigin) coordParts.push('crew: ' + crewOrigin);
      if (dispatchOrigin) coordParts.push('dispatch: ' + dispatchOrigin);
      lines.push('4. Once ready, run: ./scripts/super-docs.sh hydrate ' + slug + ' — check Dispatch orders and live crew state' + (coordParts.length ? ' (' + coordParts.join(', ') + ')' : '') + ', and report readiness before sending anything to Claude.');
      if (w.orchestrationPaused) {
        lines.push('');
        lines.push('Note: Super is currently paused on ' + slug + ' — inspect recent terminal activity first and wait for explicit hand-back before sending anything to Claude.');
      }
      return lines.join('\\n');
    }

    function openCardHelpModal(slug) {
      const w = (latestData && Array.isArray(latestData.workers))
        ? latestData.workers.find((item) => item.slug === slug)
        : null;
      if (!w) return;
      cardHelpTitleEl.textContent = 'Crew Guide — ' + w.slug;
      const modeInfo = getWorkerModeBadge(w);
      const ccPermInfo = getClaudePermissionModeBadge(w);
      const bil = w.billing || { mode: 'interactive' };
      const bilText = bil.mode === 'openrouter' ? 'OpenRouter' : (bil.mode === 'anthropic-api' ? 'Anthropic API' : 'Billing (claude sub)');
      const chips = [modeInfo.text, ccPermInfo.text, bilText];
      if (w.lastSessionId) chips.push('Session: ' + w.lastSessionId.slice(0, 12));
      cardHelpSnapshotEl.innerHTML = chips.map((c) => '<span class="pill">' + esc(c) + '</span>').join('');
      cardHelpPromptEl.textContent = buildDispatchFullHandoffPrompt(w);
      cardHelpModal.classList.add('open');
    }

    if (cardHelpCopyBtn) {
      cardHelpCopyBtn.addEventListener('click', async () => {
        const text = cardHelpPromptEl.textContent || '';
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            const orig = cardHelpCopyBtn.textContent;
            cardHelpCopyBtn.textContent = '✓ Copied';
            setTimeout(() => { cardHelpCopyBtn.textContent = orig; }, 1600);
            showBanner('info', 'Copied full Assign Super prompt for new machine / cold chat.');
          }
        } catch {}
      });
    }
    const docsHelpModal = document.getElementById('docs-help-modal');
    const docsHelpTitleEl = document.getElementById('docs-help-title');
    const docsHelpPromptEl = document.getElementById('docs-help-prompt');
    const docsHelpCopyBtn = document.getElementById('docs-help-copy-btn');
    const docsHelpGhLink = document.getElementById('docs-help-gh-link');
    const docsHelpArchEl = document.getElementById('docs-help-arch');

    function openDocsHelpModal(slug) {
      const w = (latestData && Array.isArray(latestData.workers))
        ? latestData.workers.find((item) => item.slug === slug)
        : null;
      const cleanSlug = (w && w.slug) || slug || '<slug>';
      const repo = (w && w.docs && w.docs.repo) || (latestData && latestData.superDocsRepo) || '<roster>/super-docs';
      const rootDir = (w && w.docs && w.docs.rootDir) || 'crews';
      const docsUrl = (w && w.urls && w.urls.docs) || ('https://github.com/' + repo + '/tree/main/' + rootDir + '/' + encodeURIComponent(cleanSlug));
      if (docsHelpTitleEl) docsHelpTitleEl.textContent = '📄 Super Docs Guide — ' + cleanSlug;
      if (docsHelpPromptEl) {
        docsHelpPromptEl.textContent = 'Set up or update super-docs for ' + cleanSlug + ' using the cc-super-docs skill (.agents/skills/cc-super-docs/SKILL.md).';
      }
      if (docsHelpGhLink) {
        docsHelpGhLink.href = docsUrl;
        docsHelpGhLink.textContent = 'Open ' + rootDir + '/' + cleanSlug + ' in GitHub ↗';
      }
      if (docsHelpArchEl) {
        docsHelpArchEl.innerHTML =
          'Stored in your roster&rsquo;s private <code>' + esc(repo) + '</code> GitHub repo under <code>' + esc(rootDir) + '/' + esc(cleanSlug) + '/</code> — strictly separate from the crew&rsquo;s code repo (<code>nexus-' + esc(cleanSlug) + '</code> or Utility <code>/workspace</code>). Roster-wide policy lives in <code>shared/PLAYBOOK.md</code>; every <code>.md</code> file under <code>' + esc(rootDir) + '/' + esc(cleanSlug) + '/</code> (including <code>notes/*.md</code>) appears automatically as a chip on this card.';
      }
      if (docsHelpModal) docsHelpModal.classList.add('open');
    }

    if (docsHelpCopyBtn) {
      docsHelpCopyBtn.addEventListener('click', async () => {
        const text = (docsHelpPromptEl && docsHelpPromptEl.textContent) || '';
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            const orig = docsHelpCopyBtn.textContent;
            docsHelpCopyBtn.textContent = '✓ Copied';
            setTimeout(() => { docsHelpCopyBtn.textContent = orig; }, 1600);
            showBanner('info', 'Copied cc-super-docs prompt — paste into your Super session (Antigravity or Codex).');
          }
        } catch {}
      });
    }
    if (docsHelpModal) {
      docsHelpModal.addEventListener('click', (e) => {
        if (e.target === docsHelpModal) docsHelpModal.classList.remove('open');
      });
    }

    if (cardHelpModal) {
      cardHelpModal.addEventListener('click', (e) => {
        if (e.target === cardHelpModal) cardHelpModal.classList.remove('open');
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (cardHelpModal && cardHelpModal.classList.contains('open')) cardHelpModal.classList.remove('open');
        if (docsHelpModal && docsHelpModal.classList.contains('open')) docsHelpModal.classList.remove('open');
      }
    });

    if (alertsToggleBtn) {
      alertsToggleBtn.addEventListener('click', async () => {
        alertsEnabled = !alertsEnabled;
        if (alertsEnabled && typeof Notification !== 'undefined' && Notification.permission === 'default') {
          try { await Notification.requestPermission(); } catch {}
        }
        try { localStorage.setItem('cc_orch_alerts_enabled', alertsEnabled ? '1' : '0'); } catch {}
        syncAlertsBtn();
        if (alertsEnabled) {
          playAlertChime();
          showBanner('info', 'Desktop alerts & chime enabled for Operator Feedback and Stale Orders.');
        }
      });
    }

    document.getElementById('open-new-order-btn').addEventListener('click', () => {
      newOrderModal.classList.add('open');
      document.getElementById('ord-title').focus();
    });
    document.getElementById('open-orderbook-btn').addEventListener('click', () => {
      orderbookModal.classList.add('open');
      loadOrderbookModal();
    });
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => document.getElementById(btn.dataset.closeModal).classList.remove('open'));
    });
    tabOrdersBtn.addEventListener('click', () => {
      activeObTab = 'orders';
      tabOrdersBtn.classList.add('active');
      tabProgressBtn.classList.remove('active');
      loadOrderbookModal();
    });
    tabProgressBtn.addEventListener('click', () => {
      activeObTab = 'progress';
      tabProgressBtn.classList.add('active');
      tabOrdersBtn.classList.remove('active');
      loadOrderbookModal();
    });
    obFilterSlugEl.addEventListener('change', loadOrderbookModal);
    document.getElementById('ob-refresh-btn').addEventListener('click', loadOrderbookModal);

    obBodyEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-ob-status]');
      if (!btn) return;
      btn.disabled = true;
      try {
        await fetch('/api/workers/' + encodeURIComponent(btn.dataset.obSlug) + '/orders/' + encodeURIComponent(btn.dataset.obId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ status: btn.dataset.obStatus, author: 'operator' }),
        });
        await loadOrderbookModal();
        await loadFleet();
      } finally {
        btn.disabled = false;
      }
    });

    newOrderForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const slug = document.getElementById('ord-slug').value.trim();
      const title = document.getElementById('ord-title').value.trim();
      const priority = Number(document.getElementById('ord-prio').value);
      const external_ref = document.getElementById('ord-ref').value.trim();
      const rawPayload = document.getElementById('ord-payload').value.trim() || '{}';
      let payload;
      try {
        payload = JSON.parse(rawPayload);
      } catch {
        showBanner('err', 'Payload must be valid JSON.');
        return;
      }
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({ worker_slug: slug, title, priority, external_ref, payload }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
      if (!res.ok || !data.ok) {
        showBanner('err', data.error || 'Failed to create work order');
        return;
      }
      newOrderModal.classList.remove('open');
      newOrderForm.reset();
      showBanner('info', 'Enqueued ' + data.order.id + ' for ' + data.order.worker_slug + (data.deduplicated ? ' (deduplicated)' : ''));
      await loadFleet();
    });

    function updateNewWorkerPreview() {
      if (!nwPreviewEl || !nwSlugEl) return;
      const raw = (nwSlugEl.value || '').trim().toLowerCase();
      const s = raw || '<slug>';
      const fl = (nwFlavorEl && (nwFlavorEl.value === 'utility' || nwFlavorEl.value === 'bare' || nwFlavorEl.value === 'solo' || nwFlavorEl.value === 'express')) ? 'Utility · bare' : 'Roadwork · corhub';
      nwPreviewEl.textContent = 'Railway: cc-' + s + ' (' + fl + ') · URL: https://' + s + '.' + DISPATCH_META.domain + '/terminal';
    }
    function syncNewWorkerBilling() {
      if (!nwBillingEl || !nwApiFieldsEl) return;
      const isApi = nwBillingEl.value === 'anthropic-api' || nwBillingEl.value === 'openrouter';
      nwApiFieldsEl.style.display = isApi ? 'grid' : 'none';
      if (nwApiKeyEl) nwApiKeyEl.required = isApi;
    }
    if (nwSlugEl) nwSlugEl.addEventListener('input', updateNewWorkerPreview);
    if (nwFlavorEl) nwFlavorEl.addEventListener('change', updateNewWorkerPreview);
    if (nwBillingEl) nwBillingEl.addEventListener('change', syncNewWorkerBilling);
    if (nwImageEl) nwImageEl.addEventListener('input', () => { nwImageEl.dataset.userEdited = '1'; });
    if (nwHelpBtn && nwHelpPanel) {
      nwHelpBtn.addEventListener('click', () => {
        const isOpen = nwHelpPanel.classList.toggle('open');
        nwHelpBtn.classList.toggle('active', isOpen);
      });
    }
    if (openNewWorkerBtn && newWorkerModal) {
      openNewWorkerBtn.addEventListener('click', () => {
        if (nwStatusEl) { nwStatusEl.className = 'nw-status'; nwStatusEl.innerHTML = ''; }
        if (nwHelpPanel) nwHelpPanel.classList.remove('open');
        if (nwHelpBtn) nwHelpBtn.classList.remove('active');
        syncNewWorkerBilling();
        updateNewWorkerPreview();
        newWorkerModal.classList.add('open');
        if (nwSlugEl) nwSlugEl.focus();
      });
      newWorkerModal.addEventListener('click', (e) => {
        if (e.target === newWorkerModal) newWorkerModal.classList.remove('open');
      });
    }
    if (newWorkerForm) {
      newWorkerForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const slug = (nwSlugEl?.value || '').trim().toLowerCase();
        const crewType = nwFlavorEl?.value || 'roadwork';
        const workerFlavor = (crewType === 'utility' || crewType === 'bare' || crewType === 'solo' || crewType === 'express') ? 'bare' : 'corhub';
        const billingMode = nwBillingEl?.value || 'interactive';
        const apiKey = (nwApiKeyEl?.value || '').trim();
        const model = (document.getElementById('nw-model')?.value || '').trim();
        const initialWorkTitle = (document.getElementById('nw-work-title')?.value || '').trim();
        const initialWorkDetails = (document.getElementById('nw-work-notes')?.value || '').trim();
        const priority = Number(document.getElementById('nw-prio')?.value ?? 2);
        const image = (nwImageEl?.value || '').trim();

        if (nwSubmitBtn) nwSubmitBtn.disabled = true;
        if (nwStatusEl) {
          nwStatusEl.className = 'nw-status info';
          nwStatusEl.textContent = 'Provisioning Cloudflare Tunnel, DNS CNAMEs, Railway project cc-' + slug + ' (' + crewType + '), /workspace volume, and launching crew...';
        }
        try {
          const res = await fetch('/api/workers/provision', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ slug, crewType, workerFlavor, billingMode, apiKey, model, initialWorkTitle, initialWorkDetails, priority, image }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response from /api/workers/provision' }));
          if (!res.ok || !data.ok) {
            if (nwStatusEl) {
              nwStatusEl.className = 'nw-status err';
              nwStatusEl.textContent = data.error || ('Provisioning failed (HTTP ' + res.status + ')');
            }
            return;
          }
          if (nwApiKeyEl) nwApiKeyEl.value = '';
          if (nwStatusEl) {
            const typeLabel = (data.crewType || crewType) === 'utility' ? '🔧 Utility' : '🚧 Roadwork';
            nwStatusEl.className = 'nw-status ok';
            nwStatusEl.innerHTML =
              '<strong>Crew ' + esc(data.slug) + ' (' + esc(typeLabel) + ') provisioned &amp; deploying!</strong>' +
              ' Image: <code>' + esc(data.railway?.image || image) + '</code>' +
              (data.initialOrder ? (' · Queued initial work <code>' + esc(data.initialOrder.id) + '</code>') : '') +
              '<div class="nw-links">' +
                '<a class="btn primary" href="' + esc(data.urls?.terminal || '#') + '" target="_blank" rel="noopener noreferrer">Open Terminal</a>' +
                '<a class="btn" href="' + esc(data.urls?.githubAuth || '#') + '" target="_blank" rel="noopener noreferrer">Connect GitHub</a>' +
                '<a class="btn" href="' + esc(data.urls?.preview || '#') + '" target="_blank" rel="noopener noreferrer">Preview URL</a>' +
                '<a class="btn" href="' + esc(data.urls?.railway || '#') + '" target="_blank" rel="noopener noreferrer">Open Railway</a>' +
              '</div>';
          }
          showBanner('info', 'Provisioned bus ' + data.slug + ' (cc-' + data.slug + ') — booting on Railway now.');
          await loadFleet(true);
        } catch (err) {
          if (nwStatusEl) {
            nwStatusEl.className = 'nw-status err';
            nwStatusEl.textContent = 'Provisioning request failed: ' + (err && err.message ? err.message : err);
          }
        } finally {
          if (nwSubmitBtn) nwSubmitBtn.disabled = false;
        }
      });
    }

    // Safe read-only Markdown renderer + ~450ms hover-intent preview for worker .md links
    const docContentCache = new Map();
    let docHoverTimer = null;
    let docCloseTimer = null;
    let docPreviewPinned = false;
    let docActiveKey = '';

    const BT = String.fromCharCode(96);
    const MD_FENCE = BT + BT + BT;

    function formatMdInline(escapedText) {
      let s = escapedText;
      s = s.replace(new RegExp(BT + '([^' + BT + ']+)' + BT, 'g'), '<code>$1</code>');
      s = s.replace(new RegExp('[*][*]([^*]+)[*][*]', 'g'), '<strong>$1</strong>');
      s = s.replace(new RegExp('__([^_]+)__', 'g'), '<strong>$1</strong>');
      s = s.replace(new RegExp('\\\\[([^\\\\]]+)\\\\]\\\\((https?://[^\\\\s)]+)\\\\)', 'g'), '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      return s;
    }

    function renderMarkdownSafe(md) {
      const nl = String.fromCharCode(10);
      const lines = String(md || '').replace(new RegExp('\\\\r\\\\n?', 'g'), nl).split(nl);
      const out = [];
      let inCode = false;
      let codeLines = [];
      let listType = '';
      const closeList = () => {
        if (listType) {
          out.push(listType === 'ol' ? '</ol>' : '</ul>');
          listType = '';
        }
      };

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith(MD_FENCE)) {
          closeList();
          if (inCode) {
            out.push('<pre><code>' + esc(codeLines.join(nl)) + '</code></pre>');
            codeLines = [];
            inCode = false;
          } else {
            inCode = true;
          }
          continue;
        }
        if (inCode) {
          codeLines.push(line);
          continue;
        }
        if (!trimmed) {
          closeList();
          continue;
        }
        if (new RegExp('^([-*_])\\\\1{2,}$').test(trimmed)) {
          closeList();
          out.push('<hr />');
          continue;
        }
        const hMatch = trimmed.match(new RegExp('^(#{1,4})\\\\s+(.+)$'));
        if (hMatch) {
          closeList();
          const lvl = hMatch[1].length;
          out.push('<h' + lvl + '>' + formatMdInline(esc(hMatch[2])) + '</h' + lvl + '>');
          continue;
        }
        const bqMatch = trimmed.match(new RegExp('^>\\\\s?(.*)$'));
        if (bqMatch) {
          closeList();
          out.push('<blockquote>' + formatMdInline(esc(bqMatch[1])) + '</blockquote>');
          continue;
        }
        const ulMatch = trimmed.match(new RegExp('^[-*+]\\\\s+(.+)$'));
        if (ulMatch) {
          if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; }
          out.push('<li>' + formatMdInline(esc(ulMatch[1])) + '</li>');
          continue;
        }
        const olMatch = trimmed.match(new RegExp('^\\\\d+\\\\.\\\\s+(.+)$'));
        if (olMatch) {
          if (listType !== 'ol') { closeList(); out.push('<ol>'); listType = 'ol'; }
          out.push('<li>' + formatMdInline(esc(olMatch[1])) + '</li>');
          continue;
        }
        closeList();
        out.push('<p>' + formatMdInline(esc(trimmed)) + '</p>');
      }
      if (inCode) {
        out.push('<pre><code>' + esc(codeLines.join(nl)) + '</code></pre>');
      }
      closeList();
      return out.join('') || '<p style="color:#8b949e">(Empty markdown file)</p>';
    }

    function setDocPin(pinned) {
      docPreviewPinned = Boolean(pinned);
      if (docPinBtn) {
        docPinBtn.classList.toggle('pinned', docPreviewPinned);
        docPinBtn.textContent = docPreviewPinned ? '📌 Pinned' : '📌 Pin';
      }
    }

    function closeDocPreview() {
      if (docHoverTimer) { clearTimeout(docHoverTimer); docHoverTimer = null; }
      if (docCloseTimer) { clearTimeout(docCloseTimer); docCloseTimer = null; }
      docActiveKey = '';
      setDocPin(false);
      if (docPreviewModal) docPreviewModal.classList.remove('open');
    }

    function scheduleCloseDocPreview() {
      if (docPreviewPinned) return;
      if (docCloseTimer) clearTimeout(docCloseTimer);
      docCloseTimer = setTimeout(() => {
        if (!docPreviewPinned) closeDocPreview();
      }, 320);
    }

    async function openDocPreview(slug, relPath, htmlUrl, editUrl) {
      if (!docPreviewModal || !docPreviewBody) return;
      const key = slug + ':' + relPath;
      docActiveKey = key;
      setDocPin(false);
      if (docPreviewTitle) docPreviewTitle.textContent = '📄 ' + slug + ' / ' + relPath;
      if (docViewGh) docViewGh.href = htmlUrl || '#';
      if (docEditGh) docEditGh.href = editUrl || htmlUrl || '#';
      docPreviewModal.classList.add('open');

      const cached = docContentCache.get(key);
      if (cached && (Date.now() - cached.ts) < 60000) {
        docPreviewBody.innerHTML = renderMarkdownSafe(cached.content);
        return;
      }

      docPreviewBody.innerHTML = '<div class="tick-empty">Loading ' + esc(relPath) + '...</div>';
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/docs/content?path=' + encodeURIComponent(relPath), {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Failed to load preview' }));
        if (docActiveKey !== key) return;
        if (!res.ok || !data.ok) {
          docPreviewBody.innerHTML = '<div class="tick-empty" style="color:#ff7b72">' + esc(data.error || 'Could not load document') + '</div>';
          return;
        }
        docContentCache.set(key, { ts: Date.now(), content: data.content || '' });
        docPreviewBody.innerHTML = renderMarkdownSafe(data.content || '');
      } catch (err) {
        if (docActiveKey !== key) return;
        docPreviewBody.innerHTML = '<div class="tick-empty" style="color:#ff7b72">Preview failed: ' + esc(err && err.message ? err.message : err) + '</div>';
      }
    }

    function openGitHubDocPopup(e, href) {
      if (!href || href === '#' || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const w = Math.min(1120, Math.max(760, Math.round(window.screen.availWidth * 0.78)));
      const h = Math.min(840, Math.max(600, Math.round(window.screen.availHeight * 0.82)));
      const left = Math.max(0, Math.round((window.screen.availWidth - w) / 2));
      const top = Math.max(0, Math.round((window.screen.availHeight - h) / 2));
      const win = window.open(href, 'cc_gh_doc', 'popup=yes,width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
      if (win) {
        try { win.opener = null; win.focus(); } catch {}
        e.preventDefault();
      }
    }

    if (docPinBtn) {
      docPinBtn.addEventListener('click', () => setDocPin(!docPreviewPinned));
    }
    if (docViewGh) {
      docViewGh.addEventListener('click', (e) => openGitHubDocPopup(e, docViewGh.href));
    }
    if (docEditGh) {
      docEditGh.addEventListener('click', (e) => openGitHubDocPopup(e, docEditGh.href));
    }
    if (docPreviewModal) {
      docPreviewModal.addEventListener('click', (e) => {
        if (e.target === docPreviewModal) closeDocPreview();
      });
    }
    if (docPreviewBox) {
      docPreviewBox.addEventListener('pointerenter', () => {
        if (docCloseTimer) { clearTimeout(docCloseTimer); docCloseTimer = null; }
      });
      docPreviewBox.addEventListener('pointerleave', scheduleCloseDocPreview);
      docPreviewBox.addEventListener('pointerdown', (e) => {
        if (!e.target.closest('button, a')) setDocPin(true);
      });
    }
    gridEl.addEventListener('pointerover', (e) => {
      const link = e.target && e.target.closest ? e.target.closest('a.doc-md-link[data-doc-preview="1"]') : null;
      if (!link) return;
      if (docCloseTimer) { clearTimeout(docCloseTimer); docCloseTimer = null; }
      if (docHoverTimer) clearTimeout(docHoverTimer);
      docHoverTimer = setTimeout(() => {
        openDocPreview(link.dataset.docSlug, link.dataset.docPath, link.href, link.dataset.docEdit);
      }, 450);
    });
    gridEl.addEventListener('pointerout', (e) => {
      const from = e.target && e.target.closest ? e.target.closest('a.doc-md-link[data-doc-preview="1"]') : null;
      const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('a.doc-md-link[data-doc-preview="1"]') : null;
      if (from && from !== to) {
        if (docHoverTimer) { clearTimeout(docHoverTimer); docHoverTimer = null; }
        if (docPreviewModal && docPreviewModal.classList.contains('open')) {
          scheduleCloseDocPreview();
        }
      }
    });
    gridEl.addEventListener('click', (e) => {
      const link = e.target && e.target.closest ? e.target.closest('a.doc-md-link') : null;
      if (link) {
        if (docHoverTimer) { clearTimeout(docHoverTimer); docHoverTimer = null; }
        openGitHubDocPopup(e, link.href);
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (docPreviewModal && docPreviewModal.classList.contains('open')) closeDocPreview();
        if (newWorkerModal && newWorkerModal.classList.contains('open')) newWorkerModal.classList.remove('open');
      }
    });

    refreshBtn.addEventListener('click', () => loadFleet(true));
    autoEl.addEventListener('change', scheduleNextPoll);

    setInterval(tickClocks, 1000);
    loadFleet(false);
  </script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'cc-dispatch', d1: Boolean(env.DB), retentionDays: RETENTION_DAYS });
    }

    if (!isAuthorizedRequest(request, env)) {
      return jsonResponse({
        ok: false,
        error: 'Forbidden: Cloudflare Access or Bearer token authentication required.',
      }, 403);
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return new Response(renderDashboardHtml(env), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/fleet') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return handleFleetApi(env, { forceFresh: url.searchParams.get('refresh') === '1' });
    }

    if (request.method === 'POST' && url.pathname === '/api/workers/provision') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return handleProvisionWorker(request, env);
    }

    const docContentMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/docs\/content$/);
    if (request.method === 'GET' && docContentMatch) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      try {
        const doc = await getWorkerDocContent(env, docContentMatch[1], url.searchParams.get('path') || '', {
          forceFresh: url.searchParams.get('refresh') === '1',
        });
        return jsonResponse(doc);
      } catch (err) {
        const status = Number(err?.status || 400);
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    // Cross-fleet Orderbook & Progress endpoints (Admin Bearer / External Ingest / Dashboard UI)
    if (url.pathname === '/api/orders' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const orders = await listWorkOrders(env.DB, {
        workerSlug: url.searchParams.get('worker_slug') || '',
        status: url.searchParams.get('status') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, count: orders.length, retentionDays: RETENTION_DAYS, orders });
    }

    if (url.pathname === '/api/orders' && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await createWorkOrder(env.DB, body);
        return jsonResponse({ ok: true, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (url.pathname === '/api/progress' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const progress = await listProgressUpdates(env.DB, {
        workerSlug: url.searchParams.get('worker_slug') || '',
        orderId: url.searchParams.get('order_id') || '',
        phase: url.searchParams.get('phase') || '',
        since: url.searchParams.get('since') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, count: progress.length, retentionDays: RETENTION_DAYS, progress });
    }

    // Worker-scoped Orderbook & Progress endpoints (strictly isolated per :slug!)
    const workerOrdersMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders$/);
    if (workerOrdersMatch && request.method === 'GET') {
      const slug = workerOrdersMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const orders = await listWorkOrders(env.DB, {
        workerSlug: slug,
        status: url.searchParams.get('status') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, worker_slug: slug, count: orders.length, orders });
    }

    if (workerOrdersMatch && request.method === 'POST') {
      const slug = workerOrdersMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await createWorkOrder(env.DB, { ...body, worker_slug: slug });
        return jsonResponse({ ok: true, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const claimMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders\/claim$/);
    if (claimMatch && request.method === 'POST') {
      const slug = claimMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const order = await claimNextWorkOrder(env.DB, slug, body.claimed_by || body.claimedBy || auth.actor);
        return jsonResponse({ ok: true, worker_slug: slug, order });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const orderItemMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders\/([a-zA-Z0-9_-]{4,64})$/);
    if (orderItemMatch && request.method === 'PATCH') {
      const [, slug, orderId] = orderItemMatch;
      if (!VALID_ORDER_ID_RE.test(orderId)) return jsonResponse({ ok: false, error: 'Invalid orderId' }, 400);
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const order = await updateWorkOrder(env.DB, slug, orderId, { ...body, author: body.author || auth.actor });
        if (!order) return jsonResponse({ ok: false, error: 'Work order not found for this worker' }, 404);
        return jsonResponse({ ok: true, order });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const workerProgressMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/progress$/);
    if (workerProgressMatch && request.method === 'GET') {
      const slug = workerProgressMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const progress = await listProgressUpdates(env.DB, {
        workerSlug: slug,
        orderId: url.searchParams.get('order_id') || '',
        phase: url.searchParams.get('phase') || '',
        since: url.searchParams.get('since') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, worker_slug: slug, count: progress.length, retentionDays: RETENTION_DAYS, progress });
    }

    if (workerProgressMatch && request.method === 'POST') {
      const slug = workerProgressMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const entry = await recordProgressUpdate(env.DB, slug, { ...body, author: body.author || auth.actor });
        return jsonResponse({ ok: true, progress: entry }, 201);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    // Roadwork External-Wait Hooks (exact contract for roadwork-config/scripts/externality.mjs):
    //   POST /api/roadwork/notify/:slug       -> receives open/cleared external wait notices
    //   GET  /api/roadwork/status/:slug?item= -> returns JSON array [{ what, state }]
    //   GET  /api/roadwork/waits              -> admin/UI fleet wait listing
    //   POST /api/roadwork/waits/:id/clear    -> Operator clears wait from Dispatch UI
    const rwNotifyMatch = url.pathname.match(/^\/api\/roadwork\/notify\/([a-z0-9][a-z0-9-]{0,62})$/);
    if (rwNotifyMatch && request.method === 'POST') {
      const slug = rwNotifyMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const wait = await upsertExternalWait(env.DB, slug, body);
        return jsonResponse({ ok: true, wait }, 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const rwStatusMatch = url.pathname.match(/^\/api\/roadwork\/status\/([a-z0-9][a-z0-9-]{0,62})$/);
    if (rwStatusMatch && request.method === 'GET') {
      const slug = rwStatusMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const itemRef = url.searchParams.get('item') || '';
      const waits = await listExternalWaits(env.DB, { workerSlug: slug, itemRef, limit: 100 });
      // externality.mjs requires a top-level JSON array of { what, state: 'open' | 'cleared' }
      return jsonResponse(waits.map((w) => ({ what: w.what, state: w.state })), 200);
    }

    if (url.pathname === '/api/roadwork/waits' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const waits = await listExternalWaits(env.DB, {
        workerSlug: url.searchParams.get('worker_slug') || '',
        itemRef: url.searchParams.get('item') || '',
        state: url.searchParams.get('state') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, count: waits.length, waits }, 200);
    }

    const rwClearMatch = url.pathname.match(/^\/api\/roadwork\/waits\/([A-Za-z0-9_-]{4,64})\/clear$/);
    if (rwClearMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      let body = {};
      try {
        body = await parseJsonRequest(request);
      } catch {
        body = {};
      }
      const cleared = await clearExternalWaitById(env.DB, rwClearMatch[1], {
        clearedWords: body.cleared_words || body.clearedWords || 'Marked cleared via CC Dispatch',
        actor: auth.actor || 'operator',
      });
      if (!cleared) return jsonResponse({ ok: false, error: 'External wait not found' }, 404);
      return jsonResponse({ ok: true, wait: cleared }, 200);
    }

    const actionMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/(pause|resume|feedback-reply|policy)$/);
    if (request.method === 'POST' && actionMatch) {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return handleWorkerAction(request, env, actionMatch[1], actionMatch[2]);
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  },

  async scheduled(_event, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil(pruneExpiredRecords(env.DB, RETENTION_DAYS));
  },
};
