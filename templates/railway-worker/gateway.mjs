import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  evaluateRationing,
  getClaudeStateFile,
  getOrchestrationLockFile,
  readMergedClaudeState,
  readOrchestrationLock,
  readRationPolicy,
  registerAgPromptTicket,
  requestOperatorFeedback,
  setOrchestrationPaused,
  submitOperatorFeedback,
  summarizeTelemetry,
  updateTelemetry,
  writeRationPolicy,
} from './orchestration-control.mjs';

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST || '127.0.0.1';
const EXPECTED_TOKEN = process.env.MCP_BEARER_TOKEN || '';

const TMUX_READ_ONLY_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'resources/list',
  'resources/read',
  'prompts/list',
]);

const TMUX_READ_ONLY_TOOLS = new Set([
  'list-sessions',
  'find-session',
  'list-windows',
  'list-panes',
  'capture-pane',
  'get-command-result',
]);

export function readClaudeState(stateFile = getClaudeStateFile()) {
  return readMergedClaudeState(stateFile, getOrchestrationLockFile());
}

function isClaudeReadyForInput(st, afterSeq, mode = 'turn') {
  if (mode === 'resume') {
    return st.orchestrationPaused === false;
  }
  if (mode === 'feedback') {
    return st.operatorFeedback?.waiting === false;
  }
  if (st.orchestrationPaused === true || st.operatorFeedback?.waiting === true) {
    return true;
  }
  return Number(st.seq || 0) > afterSeq && st.state !== 'working';
}

function handleClaudeStateWait(req, res, urlObj) {
  const afterSeq = Number.parseInt(urlObj.searchParams.get('afterSeq') || '0', 10) || 0;
  const rawMode = urlObj.searchParams.get('mode') || 'turn';
  const mode = rawMode === 'resume' || rawMode === 'feedback' ? rawMode : 'turn';
  const rawTimeout = Number.parseInt(urlObj.searchParams.get('timeout') || '45', 10);
  // Cap at 55s so long-polls never hit Cloudflare's 100s proxy idle timeout
  const timeoutSec = Math.min(Math.max(Number.isFinite(rawTimeout) ? rawTimeout : 45, 1), 55);
  const stateFile = getClaudeStateFile();

  const initial = readClaudeState(stateFile);
  if (isClaudeReadyForInput(initial, afterSeq, mode)) {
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
    if (isClaudeReadyForInput(cur, afterSeq, mode)) {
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
  const combined = `${ghRes.stdout || ''}\n${ghRes.stderr || ''}`;
  const acctMatch = combined.match(/account\s+([A-Za-z0-9_.-]+)/i);
  return {
    connected: ghOk && hookOk,
    ghLoggedIn: ghOk,
    gitHookedUp: hookOk,
    account: acctMatch ? acctMatch[1] : '',
  };
}

function renderGitHubAuthPage(prefillRepo = '', rawMode = '', rawPurpose = '') {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const status = getGitHubStatusSummary();
  const parsedRepo = prefillRepo ? parseGitHubRepoUrl(prefillRepo) : null;
  const repoLabel = parsedRepo ? `${parsedRepo.owner}/${parsedRepo.repo}` : '';
  const mode = rawMode === 'owner' || rawMode === 'primary'
    ? rawMode
    : (parsedRepo && !parsedRepo.repo.startsWith('nexus-') ? 'owner' : 'primary');
  const purpose = rawPurpose === 'target' || rawPurpose === 'reference' || rawPurpose === 'nexus'
    ? rawPurpose
    : (mode === 'primary' ? 'nexus' : 'target');

  const badgeText = status.connected
    ? (status.account ? `Primary Token Active (${status.account})` : 'Primary Token Active')
    : 'No Primary Token Saved';
  const statusBadge = status.connected
    ? `<span id="status-badge" class="badge ok">${escapeHtml(badgeText)}</span>`
    : `<span id="status-badge" class="badge warn">${escapeHtml(badgeText)}</span>`;

  const scopeLabel = purpose === 'reference' ? 'read-only access' : 'read/write access';
  const headingText = repoLabel
    ? `Grant ${slug} access to ${repoLabel}`
    : `Grant ${slug} GitHub repository access`;
  const introHtml = repoLabel
    ? `Paste a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">GitHub Fine-Grained Token</a> to grant Claude Code worker <strong>${escapeHtml(slug)}</strong> scoped ${escapeHtml(scopeLabel)} to <strong>${escapeHtml(repoLabel)}</strong>. Stored only on this worker's private disk—never logged, shared with other workers, or placed in chat.`
    : `Paste a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">GitHub Fine-Grained Token</a> to grant Claude Code worker <strong>${escapeHtml(slug)}</strong> scoped access to a specific GitHub repository. Stored only on this worker's private disk—never logged, shared with other workers, or placed in chat.`;
  const buttonLabel = repoLabel
    ? `Grant ${slug} access to ${repoLabel}`
    : `Save Scoped Token for ${slug}`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(slug)} — Repo Access${repoLabel ? ` (${escapeHtml(repoLabel)})` : ''}</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #e6edf3; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 560px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px 28px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); }
    h1 { font-size: 19px; margin: 0 0 10px; line-height: 1.35; }
    .meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .badge { font-size: 12px; font-weight: 600; padding: 3px 9px; border-radius: 999px; }
    .badge.ok { background: #1f6feb33; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.warn { background: #d2992233; color: #e3b341; border: 1px solid #d29922; }
    .pill { font-size: 12px; padding: 3px 9px; border-radius: 999px; background: #21262d; color: #c9d1d9; border: 1px solid #30363d; }
    p, li { font-size: 14px; line-height: 1.5; color: #9da7b3; }
    strong { color: #e6edf3; }
    a { color: #58a6ff; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 16px 0 6px; color: #e6edf3; }
    input, select { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 14px; }
    input:focus, select:focus { outline: none; border-color: #58a6ff; }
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
    <h1>${escapeHtml(headingText)}</h1>
    <div class="meta">
      <span class="pill">Worker: ${escapeHtml(slug)}</span>
      ${repoLabel ? `<span class="pill">Repo: ${escapeHtml(repoLabel)}</span>` : ''}
      ${statusBadge}
    </div>
    <p>${introHtml}</p>
    <form id="auth-form">
      <label for="mode">Access Scope</label>
      <select id="mode" name="mode">
        <option value="primary"${mode === 'primary' ? ' selected' : ''}>Primary project token (nexus-${escapeHtml(slug)} &amp; same-owner repos)</option>
        <option value="owner"${mode === 'owner' ? ' selected' : ''}>Additional GitHub owner token (target or private reference repo)</option>
      </select>

      <label for="repoUrl">Target Repository URL${mode === 'primary' ? ' (optional — verifies access to this exact repo)' : ' (required for additional owner)'}</label>
      <input id="repoUrl" name="repoUrl" type="url" autocomplete="off" value="${escapeHtml(prefillRepo)}" placeholder="https://github.com/owner/nexus-${escapeHtml(slug)}" />
      <div class="hint">When filled in, this worker immediately verifies the token can access that exact repository.</div>

      <label for="token">GitHub Fine-Grained Token</label>
      <input id="token" name="token" type="password" autocomplete="off" required placeholder="github_pat_..." />
      <div class="hint">Never shown or logged. Contents: Read &amp; write for nexus/target repos; Read-only for reference repos.</div>

      <button id="submit-btn" type="submit">${escapeHtml(buttonLabel)}</button>
    </form>
    <div id="result" role="status"></div>
  </main>
  <script>
    const form = document.getElementById('auth-form');
    const modeEl = document.getElementById('mode');
    const tokenEl = document.getElementById('token');
    const repoEl = document.getElementById('repoUrl');
    const btn = document.getElementById('submit-btn');
    const badgeEl = document.getElementById('status-badge');
    const resultEl = document.getElementById('result');
    const defaultBtnLabel = btn.textContent;

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = tokenEl.value.trim();
      const repoUrl = repoEl.value.trim();
      const mode = modeEl.value;
      if (!token) return;

      btn.disabled = true;
      btn.textContent = repoUrl ? 'Verifying repo access & saving token...' : 'Verifying & saving token...';
      resultEl.className = '';
      resultEl.textContent = '';
      tokenEl.value = '';

      try {
        const res = await fetch(window.location.pathname, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ token, repoUrl, mode }),
        });
        const data = await res.json().catch(() => ({ error: 'Unexpected server response' }));
        if (res.ok && data.ok) {
          resultEl.className = 'ok';
          resultEl.textContent = '✓ ' + (data.message || 'Access verified and token saved! Return to your session and say: done');
          if (badgeEl && data.mode === 'primary') {
            badgeEl.className = 'badge ok';
            badgeEl.textContent = data.repo ? 'Verified: ' + data.repo : 'Primary Token Active';
          }
        } else {
          resultEl.className = 'err';
          resultEl.textContent = '✕ ' + (data.error || 'Token verification failed.');
        }
      } catch (err) {
        resultEl.className = 'err';
        resultEl.textContent = '✕ Request failed: ' + (err && err.message ? err.message : err);
      } finally {
        btn.disabled = false;
        btn.textContent = defaultBtnLabel;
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
    const explicitMode = parsed.mode === 'primary' || parsed.mode === 'owner' ? parsed.mode : '';
    const mode = explicitMode || (repoUrl ? 'owner' : 'primary');
    const slug = process.env.PROJECT_SLUG || 'claude-worker';

    if (!token) {
      return sendJson(400, { ok: false, error: 'Token is required' });
    }

    const { ghBin, gitBin, corhubAuthScript, credHelper } = getGitHubAuthPaths();

    if (mode === 'primary') {
      const targetRepo = repoUrl ? parseGitHubRepoUrl(repoUrl) : null;
      if (repoUrl && !targetRepo) {
        return sendJson(400, {
          ok: false,
          error: `That does not look like a GitHub repository URL: ${repoUrl}`,
        });
      }

      // Primary project owner login -> gh auth login --with-token + corhub-github-auth --hookup
      const loginRes = spawnSync(ghBin, ['auth', 'login', '--with-token'], {
        input: `${token}\n`,
        encoding: 'utf8',
        timeout: 20000,
      });
      if (loginRes.status !== 0) {
        return sendJson(422, {
          ok: false,
          error: `GitHub rejected this token for worker '${slug}'. Check that you copied the full github_pat_... value and try again.`,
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
            error: `Token was accepted by GitHub, but connecting git credentials on worker '${slug}' (--hookup) failed.`,
          });
        }
      }

      // If a target repo URL was provided, immediately verify access to that exact repository
      if (targetRepo) {
        const repoSlug = `${targetRepo.owner}/${targetRepo.repo}`;
        const verifyUrl = `https://github.com/${repoSlug}.git`;
        const verifyRes = spawnSync(gitBin, ['ls-remote', verifyUrl], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          encoding: 'utf8',
          timeout: 20000,
        });
        if (verifyRes.status !== 0) {
          return sendJson(422, {
            ok: false,
            error: `Token was accepted by GitHub, but worker '${slug}' could NOT access ${repoSlug}. Check Resource owner (${targetRepo.owner}) and Repository access (${repoSlug}) on GitHub, then try again.`,
          });
        }
        return sendJson(200, {
          ok: true,
          mode: 'primary',
          worker: slug,
          repo: repoSlug,
          message: `Worker '${slug}' now has verified access to ${repoSlug} (saved to this worker's private store). Return to your orchestration session and say: done`,
        });
      }

      return sendJson(200, {
        ok: true,
        mode: 'primary',
        worker: slug,
        message: `Primary GitHub token saved and verified on worker '${slug}'. Return to your orchestration session and say: done`,
      });
    }

    // Additional owner login -> corhub-github-auth --hookup + corhub-git-credential store + verify
    if (!repoUrl) {
      return sendJson(400, {
        ok: false,
        error: 'Target Repository URL is required when adding a token for an additional GitHub owner.',
      });
    }
    const targetRepo = parseGitHubRepoUrl(repoUrl);
    if (!targetRepo) {
      return sendJson(400, {
        ok: false,
        error: `That does not look like a GitHub repository URL: ${repoUrl}`,
      });
    }
    const repoSlug = `${targetRepo.owner}/${targetRepo.repo}`;

    if (fs.existsSync(corhubAuthScript)) {
      const hookRes = spawnSync(corhubAuthScript, ['--hookup'], {
        encoding: 'utf8',
        timeout: 20000,
      });
      if (hookRes.status !== 0) {
        return sendJson(500, {
          ok: false,
          error: `Connecting git credentials on worker '${slug}' failed (make sure the primary nexus-${slug} token is saved first).`,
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
      return sendJson(500, { ok: false, error: `Failed to store credential for owner '${targetRepo.owner}' on worker '${slug}'.` });
    }

    const verifyUrl = `https://corhub.${targetRepo.owner}@github.com/${repoSlug}.git`;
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
        error: `Worker '${slug}' could NOT read ${repoSlug} with that token, so it was not kept. Check Resource owner (${targetRepo.owner}) and Repository access (${repoSlug}).`,
      });
    }

    return sendJson(200, {
      ok: true,
      mode: 'owner',
      worker: slug,
      owner: targetRepo.owner,
      repo: repoSlug,
      message: `Worker '${slug}' now has verified access to ${repoSlug} (saved under owner '${targetRepo.owner}'). Return to your orchestration session and say: done`,
    });
  });
}

function readJsonBody(req, res, maxBytes, onJson) {
  let body = '';
  let aborted = false;
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > maxBytes) {
      aborted = true;
      res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
      req.destroy();
    }
  });
  req.on('end', () => {
    if (aborted) return;
    let parsed = {};
    if (body.trim()) {
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }
    }
    onJson(parsed);
  });
}

function renderControlPage() {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const st = readClaudeState();
  const paused = Boolean(st.orchestrationPaused);
  const activity = st.claudeActivity || st.state || 'unknown';
  const billing = st.billing || { mode: 'interactive', providerHost: 'claude.ai', sessionCostUsd: null };
  const billingPillText = billing.mode === 'openrouter'
    ? `🔀 OpenRouter${billing.sessionCostUsd !== null && billing.sessionCostUsd !== undefined ? ` · $${Number(billing.sessionCostUsd).toFixed(2)}` : ''}`
    : (billing.mode === 'anthropic-api' || billing.mode === 'custom-api'
        ? `💳 ${billing.mode === 'anthropic-api' ? 'Anthropic API' : billing.providerHost}${billing.sessionCostUsd !== null && billing.sessionCostUsd !== undefined ? ` · $${Number(billing.sessionCostUsd).toFixed(2)}` : ''}`
        : '🔑 Sub (claude.ai)');
  const badgeClass = paused ? 'badge warn' : 'badge ok';
  const badgeText = paused ? 'Paused by Human (Barge-In Active)' : 'Chauffeur Active';
  const btnClass = paused ? 'btn-resume' : 'btn-pause';
  const btnText = paused
    ? `Resume Chauffeur on ${slug}`
    : `Pause Chauffeur on ${slug}`;
  const lastSessionId = st.lastSessionId || '';
  const sessionPillText = lastSessionId ? `Session: ${lastSessionId.slice(0, 12)}` : 'Session: none yet';
  const detailLine = paused
    ? `Suspended${st.pausedReason ? ` (${st.pausedReason})` : ''}${st.pausedAt ? ` since ${st.pausedAt}` : ''}. Chauffeur writes to /tmux are locked until resumed.`
    : `Chauffeur can drive this worker normally. Any direct human prompt (Remote Control or /terminal) automatically suspends Chauffeur until resumed.`;
  const resumeHintHtml = lastSessionId
    ? `After a restart, run <code>cc-launch</code> (auto-resumes <code>claude --resume ${escapeHtml(lastSessionId)}</code>) or <code>cc-launch --fresh</code> for a new session.`
    : `Run <code>cc-launch</code> in <code>/terminal</code> to start Claude Code (automatically resumes the last session after future restarts).`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(slug)} — Chauffeur Control</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #e6edf3; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 540px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px 28px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); }
    h1 { font-size: 19px; margin: 0 0 10px; line-height: 1.35; }
    .meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .badge { font-size: 12px; font-weight: 600; padding: 3px 9px; border-radius: 999px; }
    .badge.ok { background: #1f6feb33; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.warn { background: #d2992233; color: #e3b341; border: 1px solid #d29922; }
    .pill { font-size: 12px; padding: 3px 9px; border-radius: 999px; background: #21262d; color: #c9d1d9; border: 1px solid #30363d; }
    p { font-size: 14px; line-height: 1.5; color: #9da7b3; }
    code { background: #21262d; padding: 2px 6px; border-radius: 5px; font-size: 12.5px; color: #e6edf3; }
    .actions { display: flex; flex-direction: column; gap: 10px; margin-top: 18px; }
    button { width: 100%; padding: 12px 16px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; color: #fff; }
    button.btn-pause { background: #b62324; }
    button.btn-pause:hover { background: #da3633; }
    button.btn-resume { background: #238636; }
    button.btn-resume:hover { background: #2ea043; }
    button.btn-secondary { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; }
    button.btn-secondary:hover { background: #30363d; }
    button:disabled { opacity: 0.6; cursor: wait; }
    #result { margin-top: 16px; padding: 12px 14px; border-radius: 8px; font-size: 14px; display: none; white-space: pre-wrap; }
    #result.ok { display: block; background: #23863626; border: 1px solid #2ea043; color: #7ee787; }
    #result.warn { display: block; background: #d2992226; border: 1px solid #d29922; color: #e3b341; }
    #result.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
    .links { margin-top: 18px; padding-top: 14px; border-top: 1px solid #21262d; display: flex; gap: 16px; font-size: 13px; }
    a { color: #58a6ff; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Chauffeur Control — ${escapeHtml(slug)}</h1>
    <div class="meta">
      <span class="pill">Worker: ${escapeHtml(slug)}</span>
      <span id="billing-pill" class="pill">${escapeHtml(billingPillText)}</span>
      <span id="activity-pill" class="pill">Claude: ${escapeHtml(activity)}</span>
      <span id="session-pill" class="pill">${escapeHtml(sessionPillText)}</span>
      <span id="status-badge" class="${badgeClass}">${escapeHtml(badgeText)}</span>
    </div>
    <p id="detail-line">${escapeHtml(detailLine)}</p>
    <p>In Claude Remote Control or <code>/terminal</code>, you can also send <code>/cc-chauf-barge</code> or <code>/cc-chauf-resume</code> directly in chat.</p>
    <p id="resume-hint">${resumeHintHtml}</p>
    <div class="actions">
      <button id="toggle-btn" class="${btnClass}" data-paused="${paused ? '1' : '0'}">${escapeHtml(btnText)}</button>
      <button id="refresh-btn" class="btn-secondary" type="button">Refresh Live Status</button>
    </div>
    <div id="result" role="status"></div>
    <div class="links">
      <a href="/terminal">Open Web Terminal</a>
      <a href="/github-auth">GitHub Repo Access</a>
    </div>
  </main>
  <script>
    const slug = ${JSON.stringify(slug)};
    const toggleBtn = document.getElementById('toggle-btn');
    const refreshBtn = document.getElementById('refresh-btn');
    const badgeEl = document.getElementById('status-badge');
    const activityEl = document.getElementById('activity-pill');
    const sessionEl = document.getElementById('session-pill');
    const detailEl = document.getElementById('detail-line');
    const resultEl = document.getElementById('result');

    function applyState(st) {
      const paused = Boolean(st.orchestrationPaused ?? st.paused);
      const activity = st.claudeActivity || st.state || 'unknown';
      const sid = st.lastSessionId || '';
      toggleBtn.dataset.paused = paused ? '1' : '0';
      toggleBtn.className = paused ? 'btn-resume' : 'btn-pause';
      toggleBtn.textContent = paused
        ? 'Resume Chauffeur on ' + slug
        : 'Pause Chauffeur on ' + slug;
      badgeEl.className = paused ? 'badge warn' : 'badge ok';
      badgeEl.textContent = paused ? 'Paused by Human (Barge-In Active)' : 'Chauffeur Active';
      activityEl.textContent = 'Claude: ' + activity;
      if (sessionEl) {
        sessionEl.textContent = sid ? 'Session: ' + sid.slice(0, 12) : 'Session: none yet';
      }
      detailEl.textContent = paused
        ? 'Suspended' + (st.pausedReason ? ' (' + st.pausedReason + ')' : '') + (st.pausedAt ? ' since ' + st.pausedAt : '') + '. Chauffeur writes to /tmux are locked until resumed.'
        : 'Chauffeur can drive this worker normally. Any direct human prompt (Remote Control or /terminal) automatically suspends Chauffeur until resumed.';
    }

    toggleBtn.addEventListener('click', async () => {
      const currentlyPaused = toggleBtn.dataset.paused === '1';
      const endpoint = currentlyPaused ? '/orchestration/resume' : '/orchestration/pause';
      toggleBtn.disabled = true;
      resultEl.className = '';
      resultEl.textContent = '';
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ source: 'web-control' }),
        });
        const data = await res.json().catch(() => ({ error: 'Unexpected server response' }));
        if (res.ok && data.ok) {
          applyState(data);
          resultEl.className = data.paused ? 'warn' : 'ok';
          resultEl.textContent = (data.paused ? '⏸ ' : '▶ ') + (data.message || 'Updated.');
        } else {
          resultEl.className = 'err';
          resultEl.textContent = '✕ ' + (data.error || 'Request failed.');
        }
      } catch (err) {
        resultEl.className = 'err';
        resultEl.textContent = '✕ Request failed: ' + (err && err.message ? err.message : err);
      } finally {
        toggleBtn.disabled = false;
      }
    });

    refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true;
      try {
        const res = await fetch('/orchestration/status', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        if (res.ok && data.ok) {
          applyState(data);
        }
      } finally {
        refreshBtn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

function handleOrchestrationToggle(req, res, paused) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 4096, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim()
      : (paused ? 'manual-control' : '');
    const source = typeof parsed.source === 'string' && parsed.source.trim()
      ? parsed.source.trim()
      : (isValidToken(req) ? 'api' : 'web-control');
    const result = setOrchestrationPaused(paused, { reason, source, syncState: true });
    const merged = readClaudeState();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      paused: result.lock.paused,
      orchestrationPaused: result.lock.paused,
      pausedAt: result.lock.pausedAt,
      pausedReason: result.lock.pausedReason,
      resumedAt: result.lock.resumedAt,
      state: merged.state,
      claudeActivity: merged.claudeActivity,
      seq: merged.seq,
      message: paused
        ? `Chauffeur suspended on worker '${slug}'. Automated /tmux writes are now blocked until resumed.`
        : `Chauffeur resumed on worker '${slug}'. Chauffeur can now drive this session again.`,
    }));
  });
}

function handleExpectPrompt(req, res) {
  if (!isValidToken(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Unauthorized (Bearer token required)' }));
  }

  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const lock = readOrchestrationLock();
  if (lock.paused) {
    const merged = readClaudeState();
    res.writeHead(423, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ok: false,
      error: 'ORCHESTRATION_PAUSED',
      worker: slug,
      state: 'paused_by_human',
      orchestrationPaused: true,
      pausedAt: lock.pausedAt,
      pausedReason: lock.pausedReason,
      seq: merged.seq,
      message: `Chauffeur is suspended on worker '${slug}' (human barge-in active${lock.pausedReason ? `: ${lock.pausedReason}` : ''}). Wait for /cc-chauf-resume or resume via /control.`,
    }));
  }

  readJsonBody(req, res, 65536, (parsed) => {
    const promptText = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';
    if (!promptText) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'prompt is required' }));
    }

    // Enforce priority & plan-quota rationing on automated orchestrator sends
    if (!parsed.bypassRationing) {
      const policy = readRationPolicy();
      const tel = summarizeTelemetry();
      const ration = evaluateRationing({ policy, telemetry: tel });
      if (!ration.allowed) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Retry-After': String(ration.retryAfterSec || 60),
        });
        return res.end(JSON.stringify({
          ok: false,
          error: 'RATION_COOLDOWN',
          worker: slug,
          priority: ration.priority,
          planMode: ration.planMode,
          retryAfterSec: ration.retryAfterSec,
          reason: ration.reason,
          rationing: ration,
          message: `Worker '${slug}' is currently rationed (${ration.priority}, ${ration.planMode}): ${ration.reason}`,
        }));
      }
    }

    const ttlMs = Number.isFinite(Number(parsed.ttlMs)) ? Number(parsed.ttlMs) : undefined;
    const ticket = registerAgPromptTicket(promptText, { ttlMs });
    const orchName = typeof parsed.orchestratorName === 'string' ? parsed.orchestratorName.trim() : '';
    const orchModel = typeof parsed.orchestratorModel === 'string' ? parsed.orchestratorModel.trim() : '';
    const orchEffort = typeof parsed.orchestratorEffort === 'string' ? parsed.orchestratorEffort.trim() : '';
    const orchUsage = parsed.orchestratorUsage && typeof parsed.orchestratorUsage === 'object' ? parsed.orchestratorUsage : null;

    updateTelemetry((t) => {
      if (orchName) t.orchestrator.name = orchName;
      if (orchModel) t.orchestrator.model = orchModel;
      if (orchEffort) t.orchestrator.effort = orchEffort;
      t.orchestrator.turnsThisSession = Number(t.orchestrator.turnsThisSession || 0) + 1;
      if (orchUsage) {
        if (orchUsage.sessionTokens && typeof orchUsage.sessionTokens === 'object') {
          t.orchestrator.sessionTokens = {
            input: Number(orchUsage.sessionTokens.input || 0),
            output: Number(orchUsage.sessionTokens.output || 0),
            total: Number(orchUsage.sessionTokens.total || 0),
          };
        }
        if (Number.isFinite(Number(orchUsage.contextPct)) && orchUsage.contextPct !== null) {
          t.orchestrator.contextPct = Math.max(0, Math.min(100, Math.round(Number(orchUsage.contextPct))));
        }
        if (orchUsage.planUsage && typeof orchUsage.planUsage === 'object') {
          const pu = orchUsage.planUsage;
          if (Number.isFinite(Number(pu.fiveHourPct)) && pu.fiveHourPct !== null) {
            t.orchestrator.planUsage.fiveHourPct = Math.round(Number(pu.fiveHourPct) * 10) / 10;
          }
          if (typeof pu.fiveHourResetsAt === 'string' && pu.fiveHourResetsAt) {
            t.orchestrator.planUsage.fiveHourResetsAt = pu.fiveHourResetsAt;
          }
          if (Number.isFinite(Number(pu.sevenDayPct)) && pu.sevenDayPct !== null) {
            t.orchestrator.planUsage.sevenDayPct = Math.round(Number(pu.sevenDayPct) * 10) / 10;
          }
          if (typeof pu.sevenDayResetsAt === 'string' && pu.sevenDayResetsAt) {
            t.orchestrator.planUsage.sevenDayResetsAt = pu.sevenDayResetsAt;
          }
          t.orchestrator.planUsage.updatedAt = new Date().toISOString();
        }
      }
      return t;
    });

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, worker: slug, ...ticket }));
  });
}

function handlePolicyUpdate(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 8192, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const nextPolicy = writeRationPolicy({
      priority: parsed.priority,
      maxTurnsPerHour: parsed.maxTurnsPerHour,
      maxTokensPerHour: parsed.maxTokensPerHour,
      boostMinutes: parsed.boostMinutes,
      clearBoost: Boolean(parsed.clearBoost),
    });
    const rationing = evaluateRationing({ policy: nextPolicy, telemetry: summarizeTelemetry() });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      policy: nextPolicy,
      rationing,
      message: rationing.boosted
        ? `Boost enabled on '${slug}' (${nextPolicy.priority}) until ${rationing.boostUntil}.`
        : `Updated '${slug}' rationing policy to ${nextPolicy.priority}.`,
    }));
  });
}

function handleRequestFeedback(req, res) {
  if (!isValidToken(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Unauthorized (Bearer token required)' }));
  }

  readJsonBody(req, res, 16384, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const question = typeof parsed.question === 'string' ? parsed.question.trim() : '';
    if (!question) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'question is required' }));
    }
    const result = requestOperatorFeedback({
      question,
      requestedBy: typeof parsed.requestedBy === 'string' ? parsed.requestedBy.trim() : 'orchestrator',
      orchestratorName: typeof parsed.orchestratorName === 'string' ? parsed.orchestratorName.trim() : '',
      orchestratorModel: typeof parsed.orchestratorModel === 'string' ? parsed.orchestratorModel.trim() : '',
      orchestratorEffort: typeof parsed.orchestratorEffort === 'string' ? parsed.orchestratorEffort.trim() : '',
    });
    const merged = readClaudeState();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      feedback: result.feedback,
      state: merged.state,
      seq: merged.seq,
      message: `Worker '${slug}' is now waiting for operator feedback.`,
    }));
  });
}

function handleFeedbackReply(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 16384, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
    const approve = Boolean(parsed.approve);
    if (!reply && !approve) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'reply or approve=true is required' }));
    }
    const repliedBy = typeof parsed.repliedBy === 'string' && parsed.repliedBy.trim()
      ? parsed.repliedBy.trim()
      : (isValidToken(req) ? 'api' : 'web-control');
    const result = submitOperatorFeedback({ reply, approve, repliedBy });
    const merged = readClaudeState();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      feedback: result.feedback,
      state: merged.state,
      seq: merged.seq,
      message: `Operator feedback sent to worker '${slug}'.`,
    }));
  });
}

function inspectTmuxJsonRpc(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    if (!parsed || typeof parsed !== 'object') return { allowedReadOnly: false, id: null, promptText: '' };
    const id = parsed.id ?? null;
    if (TMUX_READ_ONLY_METHODS.has(parsed.method)) {
      return { allowedReadOnly: true, id, promptText: '' };
    }
    if (parsed.method === 'tools/call') {
      const toolName = parsed.params?.name;
      if (TMUX_READ_ONLY_TOOLS.has(toolName)) {
        return { allowedReadOnly: true, id, promptText: '' };
      }
      if (toolName === 'execute-command' || toolName === 'send-keys') {
        const args = parsed.params?.arguments || {};
        const raw = args.command ?? args.keys ?? args.text ?? '';
        const promptText = typeof raw === 'string' ? raw.trim() : '';
        return { allowedReadOnly: false, id, promptText };
      }
    }
    return { allowedReadOnly: false, id, promptText: '' };
  } catch {
    return { allowedReadOnly: false, id: null, promptText: '' };
  }
}

function proxyRequest(req, res, target, bufferedBody = null) {
  const headers = { ...req.headers };
  if (bufferedBody !== null) {
    headers['content-length'] = String(Buffer.byteLength(bufferedBody));
    delete headers['transfer-encoding'];
  }

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: target.port,
      path: target.path,
      method: req.method,
      headers,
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

  if (bufferedBody !== null) {
    proxyReq.end(bufferedBody);
  } else {
    req.pipe(proxyReq, { end: true });
  }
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
  const pathname = new URL(url || '/', 'http://127.0.0.1').pathname;
  const cfBrowserPaths = new Set([
    '/github-auth',
    '/github-auth/status',
    '/control',
    '/orchestration/status',
    '/orchestration/pause',
    '/orchestration/resume',
    '/orchestration/feedback-reply',
    '/orchestration/policy',
  ]);
  if ((url.startsWith('/terminal') || cfBrowserPaths.has(pathname)) && req.headers['cf-access-jwt-assertion']) {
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
  if (req.method === 'GET' && urlObj.pathname === '/control') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderControlPage());
  }
  if (req.method === 'GET' && urlObj.pathname === '/orchestration/status') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, worker: slug, ...readClaudeState() }));
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/pause') {
    return handleOrchestrationToggle(req, res, true);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/resume') {
    return handleOrchestrationToggle(req, res, false);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/expect-prompt') {
    return handleExpectPrompt(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/request-feedback') {
    return handleRequestFeedback(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/feedback-reply') {
    return handleFeedbackReply(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/policy') {
    return handlePolicyUpdate(req, res);
  }
  if (req.method === 'GET' && urlObj.pathname === '/github-auth/status') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const status = getGitHubStatusSummary();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, worker: slug, ...status }));
  }
  if (req.method === 'GET' && urlObj.pathname === '/github-auth') {
    const prefillRepo = urlObj.searchParams.get('repo') || '';
    const rawMode = urlObj.searchParams.get('mode') || '';
    const rawPurpose = urlObj.searchParams.get('purpose') || '';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderGitHubAuthPage(prefillRepo, rawMode, rawPurpose));
  }
  if (req.method === 'POST' && urlObj.pathname === '/github-auth') {
    return handleGitHubAuthPost(req, res);
  }

  const target = resolveTarget(req.url);
  if (!target) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Use /tmux, /files, /terminal, /claude-state, /control, or /github-auth' }));
  }

  // Tmux MCP POST interceptor:
  //  - When paused: hard-blocks mutating writes with 423 Locked while allowing read-only calls.
  //  - When active: auto-registers a single-use AG prompt ticket for execute-command / send-keys
  //    so native MCP and mcp-call.sh prompts are recognized as AG (and never trip Auto-Barge).
  const tmuxPort = Number(process.env.TMUX_MCP_PORT || 8001);
  if (target.port === tmuxPort && req.method === 'POST') {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 1048576) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const bodyBuf = Buffer.concat(chunks);
      const info = inspectTmuxJsonRpc(bodyBuf.toString('utf8'));
      const lock = readOrchestrationLock();
      if (lock.paused) {
        if (!info.allowedReadOnly) {
          const slug = process.env.PROJECT_SLUG || 'claude-worker';
          res.writeHead(423, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: info.id,
            error: {
              code: -32001,
              message: `ORCHESTRATION_PAUSED: Human barge-in is active on worker '${slug}'${lock.pausedReason ? ` (${lock.pausedReason})` : ''}${lock.pausedAt ? ` since ${lock.pausedAt}` : ''}. Read-only inspection is allowed; wait for /cc-chauf-resume or resume via /control.`,
            },
          }));
        }
        return proxyRequest(req, res, target, bodyBuf);
      }

      if (info.promptText) {
        registerAgPromptTicket(info.promptText);
      }
      return proxyRequest(req, res, target, bodyBuf);
    });
    return;
  }

  return proxyRequest(req, res, target);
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
