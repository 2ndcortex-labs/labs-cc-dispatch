/**
 * Cloudflare Worker: CC Orchestrations Fleet Dashboard
 * Hosted at https://cc-orchestrations.<domain> behind wildcard Cloudflare Access (*.<domain>).
 *
 * Auto-discovers all active rw-* Cloudflare Tunnels in the org's account, probes each worker's
 * /health, /orchestration/status, and /github-auth/status in parallel, and serves a live
 * dashboard with one-click links to /terminal, /control, and /github-auth plus Pause/Resume.
 *
 * Required bindings:
 *   Vars:    CF_ACCOUNT_ID, CF_DOMAIN, ORG_NAME (optional)
 *   Secrets: CF_API_TOKEN (Tunnel Read), CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET,
 *            MCP_BASE_SECRET (optional; enables Full Live Status + Pause/Resume)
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
    .map((t) => {
      const slug = t.name.slice(3);
      return {
        slug,
        tunnelName: t.name,
        tunnelId: t.id || '',
        tunnelStatus: t.status || 'unknown',
        createdAt: t.created_at || '',
      };
    })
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
    githubConnected: ghData ? Boolean(ghData.connected) : null,
    githubAccount: ghData?.account || '',
    urls: {
      terminal: `${workerBase}/terminal`,
      control: `${workerBase}/control`,
      githubAuth: `${workerBase}/github-auth`,
    },
  };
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
      error: `Fleet dashboard is missing required bindings/secrets: ${missing.join(', ')}`,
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
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.tunnelStatus === 'healthy' && b.tunnelStatus !== 'healthy') return -1;
      if (a.tunnelStatus !== 'healthy' && b.tunnelStatus === 'healthy') return 1;
      return a.slug.localeCompare(b.slug);
    });

    return jsonResponse({
      ok: true,
      org,
      domain,
      mode: env.MCP_BASE_SECRET ? 'full' : 'lite',
      checkedAt: new Date().toISOString(),
      onlineCount: workers.filter((w) => w.online).length,
      totalCount: workers.length,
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

export async function handleWorkerToggle(request, env, slug, action) {
  if ((request.headers.get('x-requested-with') || '').toLowerCase() !== 'fetch') {
    return jsonResponse({ ok: false, error: 'Missing X-Requested-With: fetch header' }, 403);
  }
  if (!VALID_SLUG_RE.test(slug)) {
    return jsonResponse({ ok: false, error: 'Invalid worker slug' }, 400);
  }
  if (!env.MCP_BASE_SECRET) {
    return jsonResponse({ ok: false, error: 'Pause/Resume requires Full Live Status mode (MCP_BASE_SECRET).' }, 501);
  }

  const domain = cleanDomain(env.CF_DOMAIN);
  const token = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
  const targetUrl = `https://${slug}.${domain}/orchestration/${action}`;
  const res = await fetchJsonWithTimeout(
    targetUrl,
    {
      'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
      'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    'POST',
    JSON.stringify({ source: 'fleet-dashboard' }),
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
  const mode = env.MCP_BASE_SECRET ? 'Full Live Status' : 'Lite Mode';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CC Orchestrations${org ? ` — ${escapeHtml(org)}` : ''}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      margin: 0;
      padding: 28px 16px 48px;
    }
    .wrap { max-width: 1040px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 24px;
      padding-bottom: 18px;
      border-bottom: 1px solid #21262d;
    }
    h1 { font-size: 22px; margin: 0 0 6px; letter-spacing: -0.01em; }
    .sub { font-size: 13.5px; color: #8b949e; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      padding: 3px 9px;
      border-radius: 999px;
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      font-weight: 600;
      padding: 3px 9px;
      border-radius: 999px;
    }
    .badge.ok { background: #23863626; color: #7ee787; border: 1px solid #2ea043; }
    .badge.blue { background: #1f6feb2e; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.warn { background: #d299222e; color: #e3b341; border: 1px solid #d29922; }
    .badge.muted { background: #21262d; color: #8b949e; border: 1px solid #30363d; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot.on { background: #3fb950; box-shadow: 0 0 8px #3fb95088; }
    .dot.off { background: #6e7681; }
    button, a.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 13px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      border: 1px solid #30363d;
      background: #21262d;
      color: #e6edf3;
      transition: background 0.12s ease;
    }
    button:hover, a.btn:hover { background: #30363d; }
    a.btn.primary { background: #238636; border-color: #2ea043; color: #fff; }
    a.btn.primary:hover { background: #2ea043; }
    button.pause { background: #b6232426; border-color: #f85149; color: #ff7b72; }
    button.pause:hover { background: #b6232455; }
    button.resume { background: #23863626; border-color: #2ea043; color: #7ee787; }
    button.resume:hover { background: #23863655; }
    button:disabled { opacity: 0.55; cursor: wait; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
      gap: 16px;
    }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 18px 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
    }
    .card.offline { opacity: 0.72; }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .worker-name { font-size: 17px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .meta { display: flex; gap: 6px; flex-wrap: wrap; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
    .actions a.btn.primary { flex: 1 1 130px; }
    .banner {
      padding: 12px 14px;
      border-radius: 8px;
      margin-bottom: 18px;
      font-size: 13.5px;
      display: none;
    }
    .banner.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
    .banner.info { display: block; background: #1f6feb22; border: 1px solid #1f6feb; color: #79c0ff; }
    .empty {
      text-align: center;
      padding: 48px 20px;
      color: #8b949e;
      background: #161b22;
      border: 1px dashed #30363d;
      border-radius: 12px;
    }
    .toggle-label { font-size: 12.5px; color: #8b949e; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>CC Orchestrations</h1>
        <div class="sub">
          ${org ? `<span class="pill">Org: ${escapeHtml(org)}</span>` : ''}
          <span class="pill">Domain: ${escapeHtml(domain)}</span>
          <span class="pill">${escapeHtml(mode)}</span>
          <span id="summary-pill" class="pill">Loading fleet...</span>
        </div>
      </div>
      <div class="controls">
        <label class="toggle-label">
          <input id="auto-refresh" type="checkbox" checked />
          Auto-refresh (15s)
        </label>
        <button id="refresh-btn" type="button">Refresh</button>
      </div>
    </header>

    <div id="banner" class="banner" role="status"></div>
    <main id="fleet-grid" class="grid">
      <div class="empty">Discovering active <code>rw-*</code> Railway workers...</div>
    </main>
  </div>

  <script>
    const gridEl = document.getElementById('fleet-grid');
    const summaryEl = document.getElementById('summary-pill');
    const bannerEl = document.getElementById('banner');
    const refreshBtn = document.getElementById('refresh-btn');
    const autoEl = document.getElementById('auto-refresh');
    let timer = null;

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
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

    function renderWorkers(data) {
      const workers = Array.isArray(data.workers) ? data.workers : [];
      const ts = data.checkedAt ? new Date(data.checkedAt).toLocaleTimeString() : '';
      summaryEl.textContent = data.onlineCount + ' online / ' + data.totalCount + ' total' + (ts ? ' · ' + ts : '');

      if (workers.length === 0) {
        gridEl.innerHTML = '<div class="empty">No active <code>rw-*</code> tunnels found in this Cloudflare account yet.</div>';
        return;
      }

      gridEl.innerHTML = workers.map((w) => {
        const statusDot = w.online ? '<span class="dot on"></span>' : '<span class="dot off"></span>';
        const onlineBadge = w.online
          ? '<span class="badge ok">Online</span>'
          : '<span class="badge muted">Offline (' + esc(w.tunnelStatus) + ')</span>';

        const pills = [];
        if (w.fullStatusAvailable) {
          if (w.orchestrationPaused) {
            pills.push('<span class="badge warn">Paused by Human' + (w.pausedReason ? ' (' + esc(w.pausedReason) + ')' : '') + '</span>');
          } else {
            pills.push('<span class="badge blue">AG Active</span>');
          }
          pills.push('<span class="pill">Claude: ' + esc(w.claudeActivity) + '</span>');
          if (w.lastSessionId) {
            pills.push('<span class="pill">Session: ' + esc(w.lastSessionId.slice(0, 12)) + '</span>');
          }
          if (w.githubConnected === true) {
            pills.push('<span class="badge ok">GitHub: ' + esc(w.githubAccount || 'Connected') + '</span>');
          } else if (w.githubConnected === false) {
            pills.push('<span class="badge warn">GitHub: Not Connected</span>');
          }
        } else {
          pills.push('<span class="pill">Tunnel: ' + esc(w.tunnelStatus) + '</span>');
        }

        const quickToggle = (w.online && w.fullStatusAvailable)
          ? (w.orchestrationPaused
              ? '<button type="button" class="resume" data-toggle="resume" data-slug="' + esc(w.slug) + '">Resume AG</button>'
              : '<button type="button" class="pause" data-toggle="pause" data-slug="' + esc(w.slug) + '">Pause AG</button>')
          : '';

        return (
          '<section class="card' + (w.online ? '' : ' offline') + '">' +
            '<div class="card-head">' +
              '<div class="worker-name">' + statusDot + esc(w.slug) + '</div>' +
              onlineBadge +
            '</div>' +
            '<div class="meta">' + pills.join('') + '</div>' +
            '<div class="actions">' +
              '<a class="btn primary" href="' + esc(w.urls.terminal) + '" target="_blank" rel="noopener noreferrer">Open Terminal</a>' +
              '<a class="btn" href="' + esc(w.urls.control) + '" target="_blank" rel="noopener noreferrer">Control</a>' +
              '<a class="btn" href="' + esc(w.urls.githubAuth) + '" target="_blank" rel="noopener noreferrer">GitHub</a>' +
              quickToggle +
            '</div>' +
          '</section>'
        );
      }).join('');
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
        showBanner('', '');
        renderWorkers(data);
      } catch (err) {
        showBanner('err', 'Failed to refresh fleet: ' + (err && err.message ? err.message : err));
      } finally {
        refreshBtn.disabled = false;
      }
    }

    gridEl.addEventListener('click', async (e) => {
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

    function syncTimer() {
      if (timer) clearInterval(timer);
      timer = autoEl.checked ? setInterval(loadFleet, 15000) : null;
    }

    refreshBtn.addEventListener('click', loadFleet);
    autoEl.addEventListener('change', syncTimer);

    loadFleet();
    syncTimer();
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

    const toggleMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/(pause|resume)$/);
    if (request.method === 'POST' && toggleMatch) {
      return handleWorkerToggle(request, env, toggleMatch[1], toggleMatch[2]);
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  },
};
