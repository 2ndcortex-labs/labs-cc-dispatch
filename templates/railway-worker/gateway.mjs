import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST || '127.0.0.1';
const EXPECTED_TOKEN = process.env.MCP_BEARER_TOKEN || '';

function getClaudeStateFile() {
  return process.env.CLAUDE_STATE_FILE || '/tmp/claude-state.json';
}

export function readClaudeState(stateFile = getClaudeStateFile()) {
  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return { state: 'unknown', seq: 0, ...parsed };
    }
  } catch {
    // Missing or unreadable state file before first hook event
  }
  return { state: 'unknown', seq: 0 };
}

function isClaudeReadyForInput(st, afterSeq) {
  return Number(st.seq || 0) > afterSeq && st.state !== 'working';
}

function handleClaudeStateWait(req, res, urlObj) {
  const afterSeq = Number.parseInt(urlObj.searchParams.get('afterSeq') || '0', 10) || 0;
  const rawTimeout = Number.parseInt(urlObj.searchParams.get('timeout') || '45', 10);
  // Cap at 55s so long-polls never hit Cloudflare's 100s proxy idle timeout
  const timeoutSec = Math.min(Math.max(Number.isFinite(rawTimeout) ? rawTimeout : 45, 1), 55);
  const stateFile = getClaudeStateFile();

  const initial = readClaudeState(stateFile);
  if (isClaudeReadyForInput(initial, afterSeq)) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...initial, timedOut: false }));
  }

  let finished = false;
  let watcher = null;
  let pollInterval = null;
  let timeoutTimer = null;

  const cleanup = () => {
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };

  const finish = (st, timedOut) => {
    if (finished) return;
    finished = true;
    cleanup();
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...st, timedOut }));
    }
  };

  const checkNow = () => {
    const cur = readClaudeState(stateFile);
    if (isClaudeReadyForInput(cur, afterSeq)) {
      finish(cur, false);
    }
  };

  const dir = path.dirname(stateFile);
  const base = path.basename(stateFile);
  try {
    fs.mkdirSync(dir, { recursive: true });
    watcher = fs.watch(dir, (_eventType, filename) => {
      if (!filename || filename === base) {
        checkNow();
      }
    });
    watcher.on('error', () => {
      // Fallback pollInterval remains active
    });
  } catch {
    // Fallback pollInterval remains active
  }

  pollInterval = setInterval(checkNow, 500);
  timeoutTimer = setTimeout(() => {
    finish(readClaudeState(stateFile), true);
  }, timeoutSec * 1000);

  res.on('close', () => {
    if (!finished) {
      finished = true;
      cleanup();
    }
  });
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseGitHubRepoUrl(rawUrl = '') {
  const cleaned = String(rawUrl)
    .trim()
    .replace(/^https:\/\/[^/]*github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) return null;
  return { owner: parts[0], repo: parts[1] };
}

function getGitHubAuthPaths() {
  const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return {
    ghBin: process.env.GH_BIN || 'gh',
    gitBin: process.env.GIT_BIN || 'git',
    corhubAuthScript: process.env.CORHUB_AUTH_SCRIPT || path.join(workspaceDir, 'corhub/bin/corhub-github-auth'),
    credHelper: path.join(xdgConfigHome, 'corhub/corhub-git-credential'),
  };
}

function getGitHubStatusSummary() {
  const { ghBin, corhubAuthScript } = getGitHubAuthPaths();
  const ghRes = spawnSync(ghBin, ['auth', 'status'], { encoding: 'utf8', timeout: 10000 });
  const hookRes = fs.existsSync(corhubAuthScript)
    ? spawnSync(corhubAuthScript, ['--check'], { encoding: 'utf8', timeout: 10000 })
    : { status: 1, stdout: '', stderr: '' };
  const ghOk = ghRes.status === 0;
  const hookOk = hookRes.status === 0;
  return {
    connected: ghOk && hookOk,
    ghLoggedIn: ghOk,
    gitHookedUp: hookOk,
  };
}

function renderGitHubAuthPage(prefillRepo = '') {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const status = getGitHubStatusSummary();
  const statusBadge = status.connected
    ? '<span id="status-badge" class="badge ok">GitHub Connected</span>'
    : '<span id="status-badge" class="badge warn">Not Connected Yet</span>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(slug)} — GitHub Auth</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #e6edf3; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 540px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px 28px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); }
    h1 { font-size: 20px; margin: 0 0 8px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .badge { font-size: 12px; font-weight: 600; padding: 3px 9px; border-radius: 999px; }
    .badge.ok { background: #1f6feb33; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.warn { background: #d2992233; color: #e3b341; border: 1px solid #d29922; }
    p, li { font-size: 14px; line-height: 1.5; color: #9da7b3; }
    a { color: #58a6ff; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 16px 0 6px; color: #e6edf3; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 14px; }
    input:focus { outline: none; border-color: #58a6ff; }
    .hint { font-size: 12px; color: #8b949e; margin-top: 4px; }
    button { margin-top: 20px; width: 100%; padding: 11px 16px; border-radius: 8px; border: none; background: #238636; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #2ea043; }
    button:disabled { opacity: 0.6; cursor: wait; }
    #result { margin-top: 16px; padding: 12px 14px; border-radius: 8px; font-size: 14px; display: none; white-space: pre-wrap; }
    #result.ok { display: block; background: #23863626; border: 1px solid #2ea043; color: #7ee787; }
    #result.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(slug)} — GitHub Auth ${statusBadge}</h1>
    <p>Submit a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">GitHub Fine-Grained Personal Access Token</a> directly to this worker's persistent store. The token is never echoed, logged, or placed in chat.</p>
    <form id="auth-form">
      <label for="token">GitHub Fine-Grained Token</label>
      <input id="token" name="token" type="password" autocomplete="off" required placeholder="github_pat_..." />
      <div class="hint">Scoped to your repository (Contents: Read and write for nexus/target repos; Read-only for reference repos).</div>

      <label for="repoUrl">Repository URL (optional — only for a different GitHub owner)</label>
      <input id="repoUrl" name="repoUrl" type="url" autocomplete="off" value="${escapeHtml(prefillRepo)}" placeholder="Leave blank for primary nexus-${escapeHtml(slug)} login" />
      <div class="hint">Leave blank for the project's primary GitHub owner. Fill in only when adding a repo under a second owner.</div>

      <button id="submit-btn" type="submit">Save GitHub Token</button>
    </form>
    <div id="result" role="status"></div>
  </main>
  <script>
    const form = document.getElementById('auth-form');
    const tokenEl = document.getElementById('token');
    const repoEl = document.getElementById('repoUrl');
    const btn = document.getElementById('submit-btn');
    const badgeEl = document.getElementById('status-badge');
    const resultEl = document.getElementById('result');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = tokenEl.value.trim();
      const repoUrl = repoEl.value.trim();
      if (!token) return;

      btn.disabled = true;
      btn.textContent = 'Verifying & Saving Token...';
      resultEl.className = '';
      resultEl.textContent = '';
      tokenEl.value = '';

      try {
        const res = await fetch(window.location.pathname, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ token, repoUrl }),
        });
        const data = await res.json().catch(() => ({ error: 'Unexpected server response' }));
        if (res.ok && data.ok) {
          resultEl.className = 'ok';
          resultEl.textContent = '✓ ' + (data.message || 'Token saved and verified! Return to your session and say: done');
          if (badgeEl) {
            badgeEl.className = 'badge ok';
            badgeEl.textContent = 'GitHub Connected';
          }
        } else {
          resultEl.className = 'err';
          resultEl.textContent = '✕ ' + (data.error || 'GitHub authentication failed.');
        }
      } catch (err) {
        resultEl.className = 'err';
        resultEl.textContent = '✕ Request failed: ' + (err && err.message ? err.message : err);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Save GitHub Token';
      }
    });
  </script>
</body>
</html>`;
}

function handleGitHubAuthPost(req, res) {
  const sendJson = (statusCode, payload) => {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  };

  if ((req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    return sendJson(403, { ok: false, error: 'Missing X-Requested-With: fetch header' });
  }

  let body = '';
  let aborted = false;
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 8192) {
      aborted = true;
      sendJson(413, { ok: false, error: 'Payload too large' });
      req.destroy();
    }
  });

  req.on('end', () => {
    if (aborted) return;
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return sendJson(400, { ok: false, error: 'Invalid JSON body' });
    }

    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    const repoUrl = typeof parsed.repoUrl === 'string' ? parsed.repoUrl.trim() : '';
    if (!token) {
      return sendJson(400, { ok: false, error: 'Token is required' });
    }

    const { ghBin, gitBin, corhubAuthScript, credHelper } = getGitHubAuthPaths();

    if (!repoUrl) {
      // Primary project owner login -> gh auth login --with-token + corhub-github-auth --hookup
      const loginRes = spawnSync(ghBin, ['auth', 'login', '--with-token'], {
        input: `${token}\n`,
        encoding: 'utf8',
        timeout: 20000,
      });
      if (loginRes.status !== 0) {
        return sendJson(422, {
          ok: false,
          error: 'GitHub did not accept the token. Check the token and try again.',
        });
      }

      if (fs.existsSync(corhubAuthScript)) {
        const hookRes = spawnSync(corhubAuthScript, ['--hookup'], {
          encoding: 'utf8',
          timeout: 20000,
        });
        if (hookRes.status !== 0) {
          return sendJson(500, {
            ok: false,
            error: 'Logged in to gh, but corhub-github-auth --hookup failed.',
          });
        }
      }

      return sendJson(200, {
        ok: true,
        mode: 'primary',
        message: 'Connected! Return to your orchestration session and say: done',
      });
    }

    // Additional owner login -> corhub-github-auth --hookup + corhub-git-credential store + verify
    const targetRepo = parseGitHubRepoUrl(repoUrl);
    if (!targetRepo) {
      return sendJson(400, {
        ok: false,
        error: `That does not look like a GitHub repository URL: ${repoUrl}`,
      });
    }

    if (fs.existsSync(corhubAuthScript)) {
      const hookRes = spawnSync(corhubAuthScript, ['--hookup'], {
        encoding: 'utf8',
        timeout: 20000,
      });
      if (hookRes.status !== 0) {
        return sendJson(500, {
          ok: false,
          error: 'corhub-github-auth --hookup failed (make sure primary GitHub login is completed first).',
        });
      }
    }

    const storePayload = `protocol=https\nhost=github.com\nusername=corhub.${targetRepo.owner}\npassword=${token}\n\n`;
    const storeRes = spawnSync(credHelper, ['store'], {
      input: storePayload,
      encoding: 'utf8',
      timeout: 15000,
    });
    if (storeRes.status !== 0) {
      return sendJson(500, { ok: false, error: 'Failed to store per-owner credential.' });
    }

    const verifyUrl = `https://corhub.${targetRepo.owner}@github.com/${targetRepo.owner}/${targetRepo.repo}.git`;
    const verifyRes = spawnSync(gitBin, ['ls-remote', verifyUrl], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      timeout: 20000,
    });
    if (verifyRes.status !== 0) {
      const erasePayload = `protocol=https\nhost=github.com\nusername=corhub.${targetRepo.owner}\n\n`;
      spawnSync(credHelper, ['erase'], { input: erasePayload, encoding: 'utf8', timeout: 10000 });
      return sendJson(422, {
        ok: false,
        error: `That token could not read ${targetRepo.owner}/${targetRepo.repo}, so it was not kept. Check Resource owner and Repository access.`,
      });
    }

    return sendJson(200, {
      ok: true,
      mode: 'owner',
      owner: targetRepo.owner,
      repo: `${targetRepo.owner}/${targetRepo.repo}`,
      message: `Stored token for ${targetRepo.owner} (${targetRepo.owner}/${targetRepo.repo} verified). Return to your orchestration session and say: done`,
    });
  });
}

export function isValidToken(req) {
  if (!EXPECTED_TOKEN) return false;
  const auth = req.headers['authorization'] || '';
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  const queryToken = urlObj.searchParams.get('token');
  const candidate = queryToken ? `Bearer ${queryToken}` : auth;
  const expected = `Bearer ${EXPECTED_TOKEN}`;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isAuthorized(req) {
  if (isValidToken(req)) return true;
  const url = req.url || '';
  if ((url.startsWith('/terminal') || url === '/github-auth' || url.startsWith('/github-auth?')) && req.headers['cf-access-jwt-assertion']) {
    return true;
  }
  return false;
}

export function resolveTarget(url = '') {
  if (url === '/tmux' || url.startsWith('/tmux/') || url.startsWith('/tmux?')) {
    return { port: Number(process.env.TMUX_MCP_PORT || 8001), path: url };
  }
  if (url === '/files' || url.startsWith('/files/') || url.startsWith('/files?')) {
    return { port: Number(process.env.FILES_MCP_PORT || 8002), path: url };
  }
  if (url === '/terminal' || url.startsWith('/terminal/') || url.startsWith('/terminal?')) {
    return { port: Number(process.env.TTYD_PORT || 7681), path: url };
  }
  return null;
}

export const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, status: 'ok' }));
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized' }));
  }

  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && urlObj.pathname === '/claude-state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(readClaudeState()));
  }
  if (req.method === 'GET' && urlObj.pathname === '/claude-state/wait') {
    return handleClaudeStateWait(req, res, urlObj);
  }
  if (req.method === 'GET' && urlObj.pathname === '/github-auth') {
    const prefillRepo = urlObj.searchParams.get('repo') || '';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderGitHubAuthPage(prefillRepo));
  }
  if (req.method === 'POST' && urlObj.pathname === '/github-auth') {
    return handleGitHubAuthPost(req, res);
  }

  const target = resolveTarget(req.url);
  if (!target) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Use /tmux, /files, /terminal, /claude-state, or /github-auth' }));
  }

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: target.port,
      path: target.path,
      method: req.method,
      headers: req.headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    }
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    } else {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      proxyReq.destroy();
    }
  });

  req.pipe(proxyReq, { end: true });
});

server.on('upgrade', (req, socket, head) => {
  if (!isAuthorized(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const target = resolveTarget(req.url);
  if (!target) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const proxySocket = net.connect(target.port, '127.0.0.1', () => {
    let rawReq = `${req.method} ${target.path} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawReq += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    rawReq += '\r\n';
    proxySocket.write(rawReq);
    if (head && head.length) proxySocket.write(head);
    socket.pipe(proxySocket).pipe(socket);
  });

  proxySocket.on('error', () => socket.destroy());
  socket.on('error', () => proxySocket.destroy());
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, HOST, () => {
    console.log(`MCP Auth Gateway listening on ${HOST}:${PORT}`);
  });
}
