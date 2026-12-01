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
        : '🔑 Billing (claude sub)');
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

const SHELL_PROCESS_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', '-bash', '-sh', '-zsh']);
let lastAutoLaunchAtMs = 0;

export function resetAutoLaunchDebounce() {
  lastAutoLaunchAtMs = 0;
}

function listProcessDescendants(rootPid) {
  const pidNum = Number.parseInt(String(rootPid || ''), 10);
  if (!Number.isFinite(pidNum) || pidNum <= 0) return [];
  const psBin = process.env.PS_BIN || 'ps';
  const psRes = spawnSync(psBin, ['-eo', 'pid=,ppid=,comm=,args='], { encoding: 'utf8', timeout: 2000 });
  if (psRes.error || psRes.status !== 0 || !psRes.stdout) return [];

  const byParent = new Map();
  for (const rawLine of psRes.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
    if (!match) continue;
    const entry = {
      pid: Number.parseInt(match[1], 10),
      ppid: Number.parseInt(match[2], 10),
      comm: match[3] || '',
      args: match[4] || match[3] || '',
    };
    if (!byParent.has(entry.ppid)) byParent.set(entry.ppid, []);
    byParent.get(entry.ppid).push(entry);
  }

  const descendants = [];
  const queue = [pidNum];
  const seen = new Set([pidNum]);
  while (queue.length > 0) {
    const cur = queue.shift();
    const children = byParent.get(cur) || [];
    for (const child of children) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      descendants.push(child);
      queue.push(child.pid);
    }
  }
  return descendants;
}

function isNexusInitialized() {
  const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
  const nexusDir = path.join(workspaceDir, 'corhub/nexus');
  try {
    if (!fs.existsSync(nexusDir)) return false;
    const entries = fs.readdirSync(nexusDir).filter((name) => name !== '.gitkeep');
    return entries.length > 0;
  } catch {
    return false;
  }
}

export function inspectTerminalPane() {
  const tmuxBin = process.env.TMUX_BIN || 'tmux';
  const session = process.env.TMUX_SESSION || 'claude-work';
  const listRes = spawnSync(
    tmuxBin,
    ['list-panes', '-t', session, '-F', '#{pane_id}|#{pane_active}|#{pane_current_command}|#{pane_current_path}|#{pane_pid}'],
    { encoding: 'utf8', timeout: 2000 }
  );

  if (listRes.error || listRes.status !== 0 || !listRes.stdout.trim()) {
    return {
      ok: false,
      session,
      paneId: '',
      paneStatus: listRes.error ? 'unavailable' : 'no_session',
      currentCommand: '',
      foregroundCommand: '',
      currentPath: '',
      panePid: null,
      hasPartialInput: false,
      nexusInitialized: isNexusInitialized(),
    };
  }

  const panes = listRes.stdout
    .trim()
    .split('\n')
    .map((line) => line.split('|'))
    .filter((parts) => parts.length >= 5)
    .map(([paneId, active, cmd, cwd, pid]) => ({
      paneId: paneId || '',
      active: active === '1',
      currentCommand: (cmd || '').trim(),
      currentPath: (cwd || '').trim(),
      panePid: Number.parseInt(pid || '', 10) || null,
    }));

  const pane = panes.find((p) => p.active) || panes[0];
  if (!pane) {
    return {
      ok: false,
      session,
      paneId: '',
      paneStatus: 'no_session',
      currentCommand: '',
      foregroundCommand: '',
      currentPath: '',
      panePid: null,
      hasPartialInput: false,
      nexusInitialized: isNexusInitialized(),
    };
  }

  const descendants = pane.panePid ? listProcessDescendants(pane.panePid) : [];
  const cmdLower = pane.currentCommand.toLowerCase();
  const claudeDescendant = descendants.find((p) => (
    /(?:^|\/)claude(?:\s|$)/i.test(p.args)
    || /(?:^|\/)cc-launch(?:\s|$)/i.test(p.args)
    || /@anthropic-ai\/claude-code/i.test(p.args)
    || p.comm.toLowerCase() === 'claude'
  ));
  const isClaudeRunning = cmdLower === 'claude' || Boolean(claudeDescendant);
  const isShell = SHELL_PROCESS_NAMES.has(cmdLower);

  let paneStatus = 'busy';
  let foregroundCommand = pane.currentCommand;
  if (isClaudeRunning) {
    paneStatus = 'claude_running';
    foregroundCommand = 'claude';
  } else if (isShell && descendants.length === 0) {
    paneStatus = 'shell_idle';
    foregroundCommand = pane.currentCommand;
  } else if (descendants.length > 0) {
    foregroundCommand = descendants[descendants.length - 1].comm || pane.currentCommand;
  }

  let hasPartialInput = false;
  if (paneStatus === 'shell_idle') {
    const capRes = spawnSync(tmuxBin, ['capture-pane', '-t', pane.paneId || session, '-p', '-S', '-6'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (!capRes.error && capRes.status === 0 && capRes.stdout) {
      const lines = capRes.stdout
        .split('\n')
        .map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trimEnd())
        .filter((l) => l.trim().length > 0);
      const lastLine = lines.length > 0 ? lines[lines.length - 1] : '';
      if (lastLine && !/[#$%>]\s*$/.test(lastLine)) {
        hasPartialInput = true;
      }
    }
  }

  return {
    ok: true,
    session,
    paneId: pane.paneId,
    paneStatus,
    currentCommand: pane.currentCommand,
    foregroundCommand,
    currentPath: pane.currentPath,
    panePid: pane.panePid,
    hasPartialInput,
    nexusInitialized: isNexusInitialized(),
  };
}

export function maybeLaunchClaudeInTerminal({ mode = 'auto', trigger = 'auto-open' } = {}) {
  const pane = inspectTerminalPane();
  if (!pane.ok || pane.paneStatus !== 'shell_idle') {
    return {
      launched: false,
      reason: pane.paneStatus || 'unavailable',
      action: '',
      command: '',
      terminal: pane,
    };
  }

  if (trigger === 'auto-open' && pane.hasPartialInput) {
    return {
      launched: false,
      reason: 'partial_input',
      action: '',
      command: '',
      terminal: pane,
    };
  }

  const debounceMs = Number.parseInt(process.env.TERMINAL_AUTOLAUNCH_DEBOUNCE_MS || '8000', 10);
  const now = Date.now();
  if (trigger === 'auto-open' && Number.isFinite(debounceMs) && debounceMs > 0 && (now - lastAutoLaunchAtMs) < debounceMs) {
    return {
      launched: false,
      reason: 'debounced',
      action: '',
      command: '',
      terminal: pane,
    };
  }

  const st = readClaudeState();
  const billing = st.billing || { mode: 'interactive', isApiBilled: false, credentialsPresent: false };
  const lastSessionId = String(st.lastSessionId || '').trim();
  const needsInteractiveLogin = billing.mode === 'interactive' && !billing.credentialsPresent;

  let command = 'cc-launch';
  let action = lastSessionId ? 'resume' : 'launch';
  if (mode === 'login' || (mode === 'auto' && needsInteractiveLogin)) {
    command = 'claude auth login && cc-launch';
    action = 'login-and-launch';
  } else if (mode === 'fresh') {
    command = 'cc-launch --fresh';
    action = 'fresh';
  }

  const tmuxBin = process.env.TMUX_BIN || 'tmux';
  const targetPane = pane.paneId || pane.session;
  const sendText = spawnSync(tmuxBin, ['send-keys', '-t', targetPane, '-l', command], { encoding: 'utf8', timeout: 2000 });
  const sendEnter = sendText.status === 0
    ? spawnSync(tmuxBin, ['send-keys', '-t', targetPane, 'Enter'], { encoding: 'utf8', timeout: 2000 })
    : sendText;

  if (sendText.error || sendText.status !== 0 || sendEnter.error || sendEnter.status !== 0) {
    return {
      launched: false,
      reason: 'tmux_send_failed',
      action,
      command,
      terminal: pane,
    };
  }

  if (trigger === 'auto-open') {
    lastAutoLaunchAtMs = now;
  }

  return {
    launched: true,
    reason: 'sent',
    action,
    command,
    lastSessionId,
    terminal: { ...pane, paneStatus: 'launching' },
  };
}

function handleTerminalLaunch(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 4096, (parsed) => {
    const rawMode = typeof parsed.mode === 'string' ? parsed.mode.trim() : 'auto';
    const mode = rawMode === 'fresh' || rawMode === 'login' ? rawMode : 'auto';
    const result = maybeLaunchClaudeInTerminal({ mode, trigger: 'manual-button' });
    if (!result.launched) {
      const slug = process.env.PROJECT_SLUG || 'claude-worker';
      const status = result.reason === 'claude_running' || result.reason === 'busy' ? 409 : 500;
      const msg = result.reason === 'claude_running'
        ? `Claude Code is already running on '${slug}'.`
        : (result.reason === 'busy'
            ? `Another command (${result.terminal?.foregroundCommand || 'process'}) is running in the shell on '${slug}'.`
            : `Unable to launch Claude on '${slug}' (${result.reason}).`);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: msg, ...result }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      message: result.action === 'login-and-launch'
        ? 'Started Claude login + launch in terminal.'
        : (result.action === 'resume'
            ? 'Resuming last Claude Code session via cc-launch.'
            : (result.action === 'fresh'
                ? 'Starting fresh Claude Code session via cc-launch --fresh.'
                : 'Launching Claude Code via cc-launch.')),
      ...result,
    }));
  });
}

function renderTerminalWrapperPage(initialLaunch = null) {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const initialNotice = initialLaunch?.launched
    ? (initialLaunch.action === 'login-and-launch'
        ? 'Auto-starting Claude login & launch…'
        : (initialLaunch.action === 'resume'
            ? 'Auto-resuming last Claude session…'
            : 'Auto-launching Claude Code…'))
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(slug)} — Terminal</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      overflow: hidden;
      background: #0d1117;
      color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    body {
      display: flex;
      flex-direction: column;
    }
    #bar {
      min-height: 36px;
      padding: 4px 10px;
      background: #161b22;
      border-bottom: 1px solid #30363d;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      flex-shrink: 0;
    }
    #bar.collapsed { display: none; }
    .group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .slug {
      font-weight: 700;
      color: #f0f6fc;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
      flex-shrink: 0;
      background: #6e7681;
    }
    .dot.green { background: #3fb950; box-shadow: 0 0 7px #3fb950aa; animation: pulseDot 1.7s ease-in-out infinite; }
    .dot.blue { background: #58a6ff; }
    .dot.purple { background: #bc8cff; box-shadow: 0 0 7px #bc8cffaa; }
    .dot.amber { background: #e3b341; box-shadow: 0 0 7px #e3b341aa; animation: pulseDot 1.7s ease-in-out infinite; }
    @keyframes pulseDot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      background: #21262d;
      border: 1px solid #30363d;
      color: #c9d1d9;
      font-size: 11px;
      white-space: nowrap;
      text-decoration: none;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pill.ok { background: #23863626; border-color: #2ea043; color: #7ee787; }
    .pill.blue { background: #1f6feb26; border-color: #1f6feb; color: #79c0ff; }
    .pill.warn { background: #d299222e; border-color: #d29922; color: #e3b341; }
    .pill.err { background: #da36332e; border-color: #f85149; color: #ff7b72; }
    .pill.purple { background: #8957e52e; border-color: #8957e5; color: #d2a8ff; }
    .pill.hidden { display: none; }
    a.pill:hover { filter: brightness(1.15); }
    button.btn, a.btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid #30363d;
      background: #21262d;
      color: #e6edf3;
      cursor: pointer;
      text-decoration: none;
      white-space: nowrap;
      line-height: 1.3;
    }
    button.btn:hover, a.btn:hover { background: #30363d; }
    button.btn.primary { background: #238636; border-color: #2ea043; color: #fff; }
    button.btn.primary:hover { background: #2ea043; }
    button.btn.pause { background: #b6232426; border-color: #f85149; color: #ff7b72; }
    button.btn.pause:hover { background: #b623244d; }
    button.btn.resume { background: #23863626; border-color: #2ea043; color: #7ee787; }
    button.btn.resume:hover { background: #2386364d; }
    button.btn.subtle, a.btn.subtle { background: transparent; color: #8b949e; border-color: #30363d; }
    button.btn.subtle:hover, a.btn.subtle:hover { color: #e6edf3; background: #21262d; }
    button.btn:disabled { opacity: 0.55; cursor: wait; }
    .hidden { display: none !important; }
    #feedback-strip {
      display: none;
      padding: 6px 10px;
      background: #2a2110;
      border-bottom: 1px solid #d29922;
      color: #f2cc60;
      font-size: 12px;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    #feedback-strip.open { display: flex; }
    #feedback-form {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 1;
      min-width: 220px;
      max-width: 520px;
    }
    #feedback-input {
      flex: 1;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid #d2992288;
      background: #0d1117;
      color: #e6edf3;
      font-size: 12px;
    }
    #term-frame {
      flex: 1;
      width: 100%;
      height: 100%;
      border: none;
      background: #000;
      display: block;
    }
    #expand-pill {
      position: fixed;
      top: 6px;
      right: 10px;
      z-index: 20;
      display: none;
      padding: 3px 9px;
      border-radius: 999px;
      background: #161b22e6;
      border: 1px solid #30363d;
      color: #c9d1d9;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      backdrop-filter: blur(4px);
    }
    #expand-pill.visible { display: inline-flex; align-items: center; gap: 5px; }
    #expand-pill:hover { background: #21262d; color: #fff; }
    #help-btn {
      width: 22px;
      height: 22px;
      padding: 0;
      border-radius: 50%;
      justify-content: center;
      font-weight: 700;
    }
    #help-backdrop {
      position: fixed;
      inset: 0;
      z-index: 40;
      display: none;
      align-items: flex-start;
      justify-content: flex-end;
      padding: 44px 12px 16px;
      background: rgba(1, 4, 9, 0.58);
      backdrop-filter: blur(2px);
    }
    #help-backdrop.open { display: flex; }
    #help-card {
      width: 100%;
      max-width: 470px;
      max-height: calc(100vh - 64px);
      overflow-y: auto;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 10px;
      padding: 16px 18px;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
      font-size: 12.5px;
      line-height: 1.5;
      color: #c9d1d9;
    }
    .help-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
      padding-bottom: 8px;
      border-bottom: 1px solid #21262d;
    }
    .help-head h2 {
      margin: 0;
      font-size: 14px;
      color: #f0f6fc;
    }
    .help-sec {
      margin-top: 12px;
    }
    .help-sec h3 {
      margin: 0 0 6px;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #8b949e;
    }
    .help-list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .help-list li {
      display: flex;
      gap: 8px;
      align-items: baseline;
    }
    .help-key {
      flex-shrink: 0;
      font-weight: 600;
      color: #f0f6fc;
      background: #21262d;
      border: 1px solid #30363d;
      border-radius: 5px;
      padding: 1px 6px;
      font-size: 11px;
      white-space: nowrap;
    }
    #help-card code {
      background: #21262d;
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 11.5px;
      color: #e6edf3;
    }
  </style>
</head>
<body>
  <header id="bar">
    <div class="group">
      <span class="slug"><span id="state-dot" class="dot"></span><span id="slug-label">${escapeHtml(slug)}</span></span>
      <span id="state-pill" class="pill" title="Live tmux pane & Claude Code activity">Connecting…</span>
      <span id="billing-pill" class="pill hidden" title="Active Claude billing mode for this worker"></span>
      <span id="model-pill" class="pill hidden" title="Active Claude model and context window usage"></span>
      <span id="quota-pill" class="pill hidden" title="Rolling 5-hour and 7-day claude.ai subscription usage"></span>
      <span id="tool-pill" class="pill hidden" title="Tool Claude Code is currently executing"></span>
      <a id="gh-pill" class="pill hidden" href="/github-auth" target="_blank" rel="noopener noreferrer"></a>
      <span id="notice-pill" class="pill blue${initialNotice ? '' : ' hidden'}">${escapeHtml(initialNotice)}</span>
    </div>
    <div class="group">
      <button id="launch-primary-btn" class="btn primary hidden" type="button">▶ Launch Claude</button>
      <button id="launch-fresh-btn" class="btn hidden" type="button" title="Start a brand-new Claude session (ignores last session)">✨ Fresh</button>
      <button id="pickup-btn" class="btn hidden" type="button" title="Copy Pick up command for cc-chauf">📋 Pickup</button>
      <button id="toggle-chauf-btn" class="btn pause" type="button" data-paused="0">⏸ Pause</button>
      <a class="btn subtle" href="/control" target="_blank" rel="noopener noreferrer" title="Open Chauffeur Control page for this worker">Control</a>
      <a id="dispatch-link" class="btn subtle" href="#" target="_blank" rel="noopener noreferrer" title="Open fleet-wide CC Dispatch dashboard">Dispatch</a>
      <a class="btn subtle" href="/terminal/?raw=1" title="Open raw ttyd without status bar or auto-launch">Raw</a>
      <button id="collapse-btn" class="btn subtle" type="button" title="Collapse status bar">▴</button>
      <button id="help-btn" class="btn subtle" type="button" title="Terminal bar help & legend" aria-label="Terminal bar help">?</button>
    </div>
  </header>
  <div id="help-backdrop" role="dialog" aria-modal="true" aria-labelledby="help-title">
    <div id="help-card">
      <div class="help-head">
        <h2 id="help-title">Terminal Bar Guide — ${escapeHtml(slug)}</h2>
        <button id="help-close-btn" class="btn subtle" type="button" aria-label="Close help">✕</button>
      </div>
      <div class="help-sec">
        <h3>Left — Live Status Indicators</h3>
        <ul class="help-list">
          <li><span class="help-key">State Pill</span><span>Shows live tmux &amp; Claude state: <strong>Working</strong>, <strong>Claude Idle</strong>, <strong>Chauffeur Paused</strong>, <strong>Needs Input</strong>, <strong>Shell Idle</strong>, or a running foreground command.</span></li>
          <li><span class="help-key">🔑 Billing (claude sub)</span><span><strong>Billing mode:</strong> interactive claude.ai Pro/Max <strong>subscription</strong> (OAuth persisted on <code>/workspace</code>; enables Claude Remote Control).</span></li>
          <li><span class="help-key">💳 API / 🔀 OpenRouter</span><span><strong>Billing mode:</strong> pay-as-you-go API key or OpenRouter gateway billing with live session spend (<code>$x.xx</code>). Consumer OAuth is automatically parked so it can never fall back silently.</span></li>
          <li><span class="help-key">Model · Ctx %</span><span>Active Claude model and context-window fill (turns amber at ≥70%, red at ≥85%).</span></li>
          <li><span class="help-key">5h % · 7d %</span><span>Rolling 5-hour and 7-day subscription quota usage (shown only in <code>claude sub</code> mode).</span></li>
          <li><span class="help-key">GH ✓ / GH ⚠</span><span>Whether this worker has a verified GitHub token connected. Click to manage tokens at <code>/github-auth</code>.</span></li>
        </ul>
      </div>
      <div class="help-sec">
        <h3>Right — Context-Aware Controls</h3>
        <ul class="help-list">
          <li><span class="help-key">▶ Launch / Resume</span><span>Appears only when tmux is at an idle bash shell. Runs <code>cc-launch</code> (automatically passes <code>--resume</code> if a prior session exists). Opening <code>/terminal</code> also auto-launches when idle while never interrupting a running session.</span></li>
          <li><span class="help-key">✨ Fresh</span><span>Starts a brand-new Claude session via <code>cc-launch --fresh</code> (ignoring the previous session ID).</span></li>
          <li><span class="help-key">🔑 Login &amp; Launch</span><span>Shown in <code>claude sub</code> mode when not yet signed in; runs <code>claude auth login &amp;&amp; cc-launch</code>.</span></li>
          <li><span class="help-key">📋 Pickup</span><span>Shown when Claude is running. Copies <code>Pick up ${escapeHtml(slug)}</code> to paste into Antigravity or Codex (<code>cc-chauf</code>).</span></li>
          <li><span class="help-key">⏸ Pause / ▶ Resume</span><span>Suspends or resumes Chauffeur automation (same as typing <code>/cc-chauf-barge</code> or <code>/cc-chauf-resume</code> in Claude). Sending any manual message also auto-pauses Chauffeur until resumed.</span></li>
          <li><span class="help-key">Control / Dispatch</span><span>Quick links to this worker's <code>/control</code> page and the fleet-wide Dispatch dashboard.</span></li>
          <li><span class="help-key">Raw</span><span>Escape hatch (<code>/terminal/?raw=1</code>): opens plain <code>ttyd</code> with no status bar and no auto-launch.</span></li>
          <li><span class="help-key">▴</span><span>Collapses this bar into a small corner pill for full-screen terminal space.</span></li>
        </ul>
      </div>
    </div>
  </div>
  <div id="feedback-strip">
    <span id="feedback-question">⚠ Chauffeur needs input</span>
    <form id="feedback-form">
      <input id="feedback-input" type="text" placeholder="Type reply for Chauffeur…" autocomplete="off" />
      <button id="feedback-send-btn" class="btn primary" type="submit">Send</button>
      <button id="feedback-approve-btn" class="btn" type="button">✓ Approve</button>
    </form>
  </div>
  <button id="expand-pill" type="button" title="Show terminal status bar">▾ ${escapeHtml(slug)}</button>
  <iframe id="term-frame" src="/terminal/?embed=1" title="${escapeHtml(slug)} terminal"></iframe>
  <script>
    const SLUG = ${JSON.stringify(slug)};
    const barEl = document.getElementById('bar');
    const expandPill = document.getElementById('expand-pill');
    const collapseBtn = document.getElementById('collapse-btn');
    const helpBtn = document.getElementById('help-btn');
    const helpBackdrop = document.getElementById('help-backdrop');
    const helpCloseBtn = document.getElementById('help-close-btn');
    const frameEl = document.getElementById('term-frame');
    const stateDotEl = document.getElementById('state-dot');
    const statePillEl = document.getElementById('state-pill');
    const billingPillEl = document.getElementById('billing-pill');
    const modelPillEl = document.getElementById('model-pill');
    const quotaPillEl = document.getElementById('quota-pill');
    const toolPillEl = document.getElementById('tool-pill');
    const ghPillEl = document.getElementById('gh-pill');
    const noticePillEl = document.getElementById('notice-pill');
    const launchPrimaryBtn = document.getElementById('launch-primary-btn');
    const launchFreshBtn = document.getElementById('launch-fresh-btn');
    const pickupBtn = document.getElementById('pickup-btn');
    const toggleChaufBtn = document.getElementById('toggle-chauf-btn');
    const dispatchLinkEl = document.getElementById('dispatch-link');
    const feedbackStripEl = document.getElementById('feedback-strip');
    const feedbackQuestionEl = document.getElementById('feedback-question');
    const feedbackFormEl = document.getElementById('feedback-form');
    const feedbackInputEl = document.getElementById('feedback-input');
    const feedbackApproveBtn = document.getElementById('feedback-approve-btn');

    let latestStatus = null;
    let noticeTimer = null;

    function focusTerminal() {
      try {
        if (frameEl && frameEl.contentWindow) frameEl.contentWindow.focus();
      } catch {}
    }

    frameEl.addEventListener('load', () => {
      setTimeout(focusTerminal, 120);
    });

    (function initDispatchLink() {
      const host = window.location.hostname || '';
      const dotIdx = host.indexOf('.');
      if (dotIdx > 0 && host.indexOf('.', dotIdx + 1) > 0) {
        dispatchLinkEl.href = window.location.protocol + '//cc-dispatch.' + host.slice(dotIdx + 1);
      } else {
        dispatchLinkEl.classList.add('hidden');
      }
    })();

    function showNotice(text, cls = 'blue', durationMs = 5500) {
      if (noticeTimer) clearTimeout(noticeTimer);
      if (!text) {
        noticePillEl.className = 'pill hidden';
        noticePillEl.textContent = '';
        return;
      }
      noticePillEl.className = 'pill ' + cls;
      noticePillEl.textContent = text;
      noticeTimer = setTimeout(() => {
        noticePillEl.className = 'pill hidden';
      }, durationMs);
    }

    if (noticePillEl.textContent.trim()) {
      noticeTimer = setTimeout(() => { noticePillEl.className = 'pill hidden'; }, 6000);
    }

    function fmtElapsed(iso) {
      if (!iso) return '';
      const ms = Date.now() - Date.parse(iso);
      if (!Number.isFinite(ms) || ms < 0) return '';
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return sec + 's';
      const min = Math.floor(sec / 60);
      if (min < 60) return min + 'm ' + (sec % 60) + 's';
      return Math.floor(min / 60) + 'h ' + (min % 60) + 'm';
    }

    function shortModel(name) {
      const s = String(name || '').trim();
      if (!s) return '';
      return s.replace(new RegExp('^anthropic/', 'i'), '').replace(new RegExp('^claude-', 'i'), '');
    }

    function applyStatus(st) {
      latestStatus = st;
      const term = st.terminal || {};
      const paneStatus = term.paneStatus || 'unknown';
      const paused = Boolean(st.orchestrationPaused);
      const feedback = st.operatorFeedback || {};
      const activity = st.claudeActivity || st.state || 'unknown';
      const billing = st.billing || { mode: 'interactive', isApiBilled: false, credentialsPresent: false, providerHost: 'claude.ai', sessionCostUsd: null };
      const tel = st.telemetry || {};
      const claudeTel = tel.claude || {};
      const planUsage = claudeTel.planUsage || {};
      const gh = st.github || {};
      const lastSid = String(st.lastSessionId || '').trim();

      // 1. Live state dot + pill
      let dotCls = 'dot';
      let pillCls = 'pill';
      let label = 'Unknown';
      if (feedback.waiting) {
        dotCls = 'dot amber';
        pillCls = 'pill warn';
        label = '⚠ Needs Input';
      } else if (paused) {
        dotCls = 'dot purple';
        pillCls = 'pill purple';
        label = '⏸ Chauffeur Paused';
      } else if (paneStatus === 'claude_running') {
        if (activity === 'working') {
          dotCls = 'dot green';
          pillCls = 'pill ok';
          const elapsed = fmtElapsed(claudeTel.lastTurnStartedAt || st.updatedAt);
          label = 'Working' + (elapsed ? ' ' + elapsed : '');
        } else {
          dotCls = 'dot blue';
          pillCls = 'pill blue';
          label = 'Claude Idle';
        }
      } else if (paneStatus === 'shell_idle') {
        dotCls = 'dot';
        pillCls = 'pill';
        label = (billing.mode === 'interactive' && !billing.credentialsPresent)
          ? '⚠ Shell Idle · Login Needed'
          : '○ Shell Idle';
      } else if (paneStatus === 'busy') {
        dotCls = 'dot amber';
        pillCls = 'pill warn';
        label = '⚙ Running: ' + (term.foregroundCommand || term.currentCommand || 'cmd');
      } else if (paneStatus === 'no_session') {
        dotCls = 'dot';
        pillCls = 'pill err';
        label = 'No tmux session';
      }
      stateDotEl.className = dotCls;
      statePillEl.className = pillCls;
      statePillEl.textContent = label;

      // 2. Billing & Spend pill
      const costSuffix = (billing.sessionCostUsd !== null && billing.sessionCostUsd !== undefined && Number.isFinite(Number(billing.sessionCostUsd)))
        ? ' · $' + Number(billing.sessionCostUsd).toFixed(2)
        : '';
      if (billing.mode === 'openrouter') {
        billingPillEl.className = 'pill purple';
        billingPillEl.textContent = '🔀 OpenRouter' + costSuffix;
        billingPillEl.title = 'Billing: Pay-as-you-go via OpenRouter (' + (billing.providerHost || 'openrouter.ai') + ')';
      } else if (billing.mode === 'anthropic-api' || billing.mode === 'custom-api') {
        billingPillEl.className = 'pill warn';
        billingPillEl.textContent = '💳 ' + (billing.mode === 'anthropic-api' ? 'Anthropic API' : (billing.providerHost || 'API')) + costSuffix;
        billingPillEl.title = 'Billing: Pay-as-you-go API (' + (billing.providerHost || 'api.anthropic.com') + ')';
      } else {
        billingPillEl.className = 'pill blue';
        billingPillEl.textContent = '🔑 Billing (claude sub)';
        billingPillEl.title = 'Billing: Interactive claude.ai Pro/Max subscription (OAuth)';
      }

      // 3. Model + Context %
      const modelLabel = shortModel(claudeTel.model || billing.defaultModel);
      const ctxPct = Number(claudeTel.contextPct || 0);
      if (modelLabel || ctxPct > 0) {
        const parts = [];
        if (modelLabel) parts.push(modelLabel);
        if (ctxPct > 0) parts.push('Ctx ' + ctxPct + '%');
        modelPillEl.textContent = parts.join(' · ');
        modelPillEl.className = 'pill' + (ctxPct >= 85 ? ' err' : (ctxPct >= 70 ? ' warn' : ''));
      } else {
        modelPillEl.className = 'pill hidden';
      }

      // 4. Plan Usage (interactive mode only)
      const has5h = planUsage.fiveHourPct !== null && planUsage.fiveHourPct !== undefined;
      const has7d = planUsage.sevenDayPct !== null && planUsage.sevenDayPct !== undefined;
      if (!billing.isApiBilled && (has5h || has7d)) {
        const qParts = [];
        if (has5h) qParts.push('5h ' + Math.round(Number(planUsage.fiveHourPct)) + '%');
        if (has7d) qParts.push('7d ' + Math.round(Number(planUsage.sevenDayPct)) + '%');
        const maxPct = Math.max(has5h ? Number(planUsage.fiveHourPct) : 0, has7d ? Number(planUsage.sevenDayPct) : 0);
        quotaPillEl.textContent = qParts.join(' · ');
        quotaPillEl.className = 'pill' + (maxPct >= 85 ? ' err' : (maxPct >= 70 ? ' warn' : ''));
      } else {
        quotaPillEl.className = 'pill hidden';
      }

      // 5. Current tool snippet when Claude is actively working
      if (paneStatus === 'claude_running' && activity === 'working' && claudeTel.currentTool) {
        const target = claudeTel.currentToolTarget ? ': ' + claudeTel.currentToolTarget : '';
        toolPillEl.textContent = '⚙ ' + claudeTel.currentTool + target;
        toolPillEl.className = 'pill ok';
      } else {
        toolPillEl.className = 'pill hidden';
      }

      // 6. GitHub auth badge
      if (gh && typeof gh.connected === 'boolean') {
        ghPillEl.textContent = gh.connected ? ('GH ✓' + (gh.account ? ' ' + gh.account : '')) : 'GH ⚠';
        ghPillEl.className = 'pill ' + (gh.connected ? 'ok' : 'warn');
        ghPillEl.title = gh.connected ? 'GitHub repo access active' : 'Click to connect GitHub repo access';
      }

      // 7. Context-aware launch vs pickup buttons
      if (paneStatus === 'shell_idle') {
        launchPrimaryBtn.classList.remove('hidden');
        if (billing.mode === 'interactive' && !billing.credentialsPresent) {
          launchPrimaryBtn.textContent = '🔑 Login & Launch';
          launchPrimaryBtn.dataset.launchMode = 'login';
          launchFreshBtn.classList.add('hidden');
        } else {
          launchPrimaryBtn.textContent = lastSid ? '▶ Resume Claude' : '▶ Launch Claude';
          launchPrimaryBtn.dataset.launchMode = 'auto';
          if (lastSid) {
            launchFreshBtn.classList.remove('hidden');
          } else {
            launchFreshBtn.classList.add('hidden');
          }
        }
        pickupBtn.classList.add('hidden');
      } else if (paneStatus === 'claude_running') {
        launchPrimaryBtn.classList.add('hidden');
        launchFreshBtn.classList.add('hidden');
        pickupBtn.classList.remove('hidden');
      } else {
        launchPrimaryBtn.classList.add('hidden');
        launchFreshBtn.classList.add('hidden');
        pickupBtn.classList.add('hidden');
      }

      // 8. Chauffeur Pause / Resume toggle
      toggleChaufBtn.dataset.paused = paused ? '1' : '0';
      toggleChaufBtn.className = paused ? 'btn resume' : 'btn pause';
      toggleChaufBtn.textContent = paused ? '▶ Resume' : '⏸ Pause';
      toggleChaufBtn.title = paused ? 'Resume Chauffeur driving' : 'Pause Chauffeur driving (barge in)';

      // 9. Operator feedback strip (only if Chauffeur is waiting on human input)
      if (feedback.waiting) {
        feedbackQuestionEl.textContent = '⚠ Chauffeur asks: ' + (feedback.question || 'Input needed');
        feedbackStripEl.classList.add('open');
      } else {
        feedbackStripEl.classList.remove('open');
      }
    }

    async function pollStatus() {
      try {
        const res = await fetch('/terminal/status', { headers: { 'X-Requested-With': 'fetch' } });
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.ok) applyStatus(data);
      } catch {}
    }

    async function triggerLaunch(mode) {
      launchPrimaryBtn.disabled = true;
      launchFreshBtn.disabled = true;
      try {
        const res = await fetch('/terminal/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ mode }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Launch failed' }));
        if (res.ok && data.ok) {
          showNotice(data.message || 'Launched Claude Code.', 'ok', 5000);
        } else {
          showNotice(data.error || 'Could not launch Claude.', 'warn', 5000);
        }
      } catch (err) {
        showNotice('Launch error: ' + (err && err.message ? err.message : err), 'err', 5000);
      } finally {
        launchPrimaryBtn.disabled = false;
        launchFreshBtn.disabled = false;
        setTimeout(pollStatus, 800);
        focusTerminal();
      }
    }

    launchPrimaryBtn.addEventListener('click', () => {
      triggerLaunch(launchPrimaryBtn.dataset.launchMode || 'auto');
    });
    launchFreshBtn.addEventListener('click', () => {
      triggerLaunch('fresh');
    });

    pickupBtn.addEventListener('click', async () => {
      const prompt = 'Pick up ' + SLUG;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(prompt);
          showNotice('Copied "' + prompt + '"', 'ok', 2500);
        } else {
          showNotice(prompt, 'blue', 4000);
        }
      } catch {
        showNotice(prompt, 'blue', 4000);
      }
      focusTerminal();
    });

    toggleChaufBtn.addEventListener('click', async () => {
      const paused = toggleChaufBtn.dataset.paused === '1';
      toggleChaufBtn.disabled = true;
      try {
        const res = await fetch(paused ? '/orchestration/resume' : '/orchestration/pause', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ source: 'terminal-bar' }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (res.ok && data.ok) {
          showNotice(data.paused ? '⏸ Chauffeur paused' : '▶ Chauffeur resumed', data.paused ? 'purple' : 'ok', 3500);
        }
      } finally {
        toggleChaufBtn.disabled = false;
        pollStatus();
        focusTerminal();
      }
    });

    async function sendFeedback(payload) {
      const res = await fetch('/orchestration/feedback-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({ ...payload, repliedBy: 'terminal-bar' }),
      });
      if (res.ok) {
        feedbackInputEl.value = '';
        showNotice('Reply sent to Chauffeur', 'ok', 3500);
        pollStatus();
        focusTerminal();
      }
    }

    feedbackFormEl.addEventListener('submit', (e) => {
      e.preventDefault();
      const reply = feedbackInputEl.value.trim();
      if (!reply) return;
      sendFeedback({ reply });
    });
    feedbackApproveBtn.addEventListener('click', () => {
      sendFeedback({ approve: true });
    });

    collapseBtn.addEventListener('click', () => {
      helpBackdrop.classList.remove('open');
      barEl.classList.add('collapsed');
      expandPill.classList.add('visible');
      focusTerminal();
    });
    expandPill.addEventListener('click', () => {
      barEl.classList.remove('collapsed');
      expandPill.classList.remove('visible');
      focusTerminal();
    });

    function closeHelp() {
      helpBackdrop.classList.remove('open');
      focusTerminal();
    }
    helpBtn.addEventListener('click', () => {
      if (helpBackdrop.classList.contains('open')) {
        closeHelp();
      } else {
        helpBackdrop.classList.add('open');
      }
    });
    helpCloseBtn.addEventListener('click', closeHelp);
    helpBackdrop.addEventListener('click', (e) => {
      if (e.target === helpBackdrop) closeHelp();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && helpBackdrop.classList.contains('open')) {
        closeHelp();
      }
    });

    setInterval(() => {
      if (latestStatus && latestStatus.terminal && latestStatus.terminal.paneStatus === 'claude_running' && latestStatus.claudeActivity === 'working' && !latestStatus.orchestrationPaused && !(latestStatus.operatorFeedback && latestStatus.operatorFeedback.waiting)) {
        const claudeTel = (latestStatus.telemetry && latestStatus.telemetry.claude) || {};
        const elapsed = fmtElapsed(claudeTel.lastTurnStartedAt || latestStatus.updatedAt);
        statePillEl.textContent = 'Working' + (elapsed ? ' ' + elapsed : '');
      }
    }, 1000);

    pollStatus();
    setInterval(pollStatus, 5000);
  </script>
</body>
</html>`;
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
  if (req.method === 'GET' && urlObj.pathname === '/terminal/status') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ok: true,
      worker: slug,
      terminal: inspectTerminalPane(),
      github: getGitHubStatusSummary(),
      ...readClaudeState(),
    }));
  }
  if (req.method === 'POST' && urlObj.pathname === '/terminal/launch') {
    return handleTerminalLaunch(req, res);
  }
  if (req.method === 'GET' && (urlObj.pathname === '/terminal' || urlObj.pathname === '/terminal/')) {
    const isRaw = urlObj.searchParams.get('raw') === '1';
    const isEmbed = urlObj.searchParams.get('embed') === '1';
    const ttydPort = Number(process.env.TTYD_PORT || 7681);
    if (isRaw) {
      if (urlObj.pathname === '/terminal') {
        res.writeHead(302, { Location: '/terminal/?raw=1', 'Cache-Control': 'no-store' });
        return res.end();
      }
      return proxyRequest(req, res, { port: ttydPort, path: '/terminal/' });
    }
    if (isEmbed) {
      return proxyRequest(req, res, { port: ttydPort, path: '/terminal/' });
    }
    const autoLaunch = maybeLaunchClaudeInTerminal({ mode: 'auto', trigger: 'auto-open' });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderTerminalWrapperPage(autoLaunch));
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
