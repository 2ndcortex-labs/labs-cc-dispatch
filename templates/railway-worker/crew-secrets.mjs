/**
 * Per-Crew Tooling Secrets Runtime Store (zero-restart container injection).
 *
 * Distinct from app/prod operational secret stores — manages ONLY dev/CLI/build
 * tooling credentials injected by the Operator or Super for this specific Crew.
 *
 * Guarantees:
 *  - Validates key names strictly (^[A-Z][A-Z0-9_]{1,63}$) and blocks all reserved
 *    platform/billing/tunnel/system keys.
 *  - Writes atomic 0600 POSIX shell-escaped env file outside /workspace git repos
 *    (/run/crew-secrets.env by default, falling back to XDG_CONFIG_HOME/crew-secrets.env).
 *  - Propagates changes immediately into the live tmux session environment so new
 *    commands & Claude Code Bash subshells pick up secrets with zero container restart.
 *  - NEVER returns or logs raw secret values.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const VALID_SECRET_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const MAX_SECRET_KEYS = 128;
export const MAX_SECRET_VALUE_BYTES = 64 * 1024;

export const RESERVED_PLATFORM_KEYS = new Set([
  // Platform / gateway / tunnel / MCP auth
  'MCP_BEARER_TOKEN',
  'SCL_MCP_BASE_SECRET',
  'CF_TUNNEL_TOKEN',
  'CF_DOMAIN',
  'SCL_CF_DOMAIN',
  'SCL_CF_API_TOKEN',
  'SCL_CF_ACCOUNT_ID',
  'SCL_CF_ZONE_ID',
  'SCL_CF_ACCESS_CLIENT_ID',
  'SCL_CF_ACCESS_CLIENT_SECRET',
  'RAILWAY_API_TOKEN',
  'SCL_RAILWAY_API_TOKEN',
  'SCL_SUPER_DOCS_RO_TOKEN',
  'SCL_SUPER_DOCS_REPO',
  'SCL_GCP_PROJECT',
  // Crew identity & Claude billing/runtime
  'PROJECT_SLUG',
  'WORKER_FLAVOR',
  'ROSTER_NAME',
  'SUPER_RUNTIME_REPO',
  'SUPER_DOCS_REPO',
  'WORKSPACE_DIR',
  'PREVIEW_DIR',
  'PREVIEW_URL',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_GLOBAL',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'SCL_CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'CORHUB_REPO_URL',
  'CREW_SECRETS_FILE',
  // System / shell / networking
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'PWD',
  'TERM',
  'PORT',
  'HOST',
  'PREVIEW_PORT',
  'TMUX_SESSION',
  'TMUX_MCP_PORT',
  'FILES_MCP_PORT',
  'TTYD_PORT',
  'BASH_ENV',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_OPTIONS',
]);

export function validateSecretKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!VALID_SECRET_KEY_RE.test(key)) {
    return { ok: false, error: `Invalid tooling secret key '${key}' (must match ^[A-Z][A-Z0-9_]{1,63}$)` };
  }
  if (RESERVED_PLATFORM_KEYS.has(key) || key.startsWith('SCL_')) {
    return { ok: false, error: `Key '${key}' is reserved for platform/system configuration and cannot be injected as a crew tooling secret.` };
  }
  return { ok: true, key };
}

export function resolveCrewSecretsFile() {
  if (process.env.CREW_SECRETS_FILE) {
    return process.env.CREW_SECRETS_FILE;
  }
  // Persist on the 0700 /workspace/.config volume (outside all git repos) so both
  // CLI-synced and browser-dropped tooling secrets survive container restarts.
  const base = process.env.XDG_CONFIG_HOME || path.join(process.env.WORKSPACE_DIR || '/workspace', '.config');
  return path.join(base, 'crew-secrets.env');
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function parseShellEnvFile(text) {
  const map = new Map();
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Z][A-Z0-9_]{1,63})=(.*)$/);
    if (!m) continue;
    const key = m[1];
    let rawVal = m[2];
    if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
      rawVal = rawVal.slice(1, -1).replace(/'\\''/g, "'");
    }
    map.set(key, rawVal);
  }
  return map;
}

function readExistingSecretMap(filePath) {
  if (!fs.existsSync(filePath)) return new Map();
  try {
    return parseShellEnvFile(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return new Map();
  }
}

export function readCrewSecretsStatus(filePath = resolveCrewSecretsFile()) {
  if (!fs.existsSync(filePath)) {
    return { keys: [], count: 0, filePath, updatedAt: null };
  }
  try {
    const st = fs.statSync(filePath);
    const map = readExistingSecretMap(filePath);
    const keys = Array.from(map.keys()).sort();
    return {
      keys,
      count: keys.length,
      filePath,
      updatedAt: st.mtime.toISOString(),
    };
  } catch {
    return { keys: [], count: 0, filePath, updatedAt: null };
  }
}

function applyTmuxEnvironment(map, removedKeys, tmuxSession) {
  if (process.env.CREW_SECRETS_SKIP_TMUX === '1') return { applied: false };
  const check = spawnSync('tmux', ['has-session', '-t', tmuxSession], { encoding: 'utf8', timeout: 2000 });
  if (check.status !== 0) return { applied: false };
  for (const [k, v] of map.entries()) {
    spawnSync('tmux', ['set-environment', '-g', k, v], { encoding: 'utf8', timeout: 2000 });
    spawnSync('tmux', ['set-environment', '-t', tmuxSession, k, v], { encoding: 'utf8', timeout: 2000 });
  }
  for (const k of removedKeys) {
    spawnSync('tmux', ['set-environment', '-gu', k], { encoding: 'utf8', timeout: 2000 });
    spawnSync('tmux', ['set-environment', '-t', tmuxSession, '-u', k], { encoding: 'utf8', timeout: 2000 });
  }
  return { applied: true };
}

export function syncCrewSecrets(payload = {}, options = {}) {
  const filePath = options.filePath || resolveCrewSecretsFile();
  const tmuxSession = options.tmuxSession || process.env.TMUX_SESSION || 'claude-work';
  const mode = payload.mode === 'merge' ? 'merge' : 'replace';
  const incoming = payload.secrets && typeof payload.secrets === 'object' && !Array.isArray(payload.secrets)
    ? payload.secrets
    : {};
  const unsetList = Array.isArray(payload.unset) ? payload.unset : [];

  const validatedIncoming = new Map();
  for (const [rawKey, rawVal] of Object.entries(incoming)) {
    const check = validateSecretKey(rawKey);
    if (!check.ok) {
      const err = new Error(check.error);
      err.status = 400;
      throw err;
    }
    if (typeof rawVal !== 'string') {
      const err = new Error(`Secret value for '${check.key}' must be a string.`);
      err.status = 400;
      throw err;
    }
    if (rawVal.includes('\0')) {
      const err = new Error(`Secret value for '${check.key}' cannot contain NUL bytes.`);
      err.status = 400;
      throw err;
    }
    if (Buffer.byteLength(rawVal, 'utf8') > MAX_SECRET_VALUE_BYTES) {
      const err = new Error(`Secret value for '${check.key}' exceeds ${MAX_SECRET_VALUE_BYTES} bytes.`);
      err.status = 400;
      throw err;
    }
    validatedIncoming.set(check.key, rawVal);
  }

  const validatedUnset = new Set();
  for (const rawKey of unsetList) {
    const check = validateSecretKey(rawKey);
    if (!check.ok) {
      const err = new Error(check.error);
      err.status = 400;
      throw err;
    }
    validatedUnset.add(check.key);
  }

  const previous = readExistingSecretMap(filePath);
  const next = mode === 'merge' ? new Map(previous) : new Map();

  for (const [k, v] of validatedIncoming.entries()) {
    next.set(k, v);
  }
  for (const k of validatedUnset) {
    next.delete(k);
  }

  if (next.size > MAX_SECRET_KEYS) {
    const err = new Error(`Too many tooling secrets (max ${MAX_SECRET_KEYS}).`);
    err.status = 400;
    throw err;
  }

  const removed = [];
  for (const prevKey of previous.keys()) {
    if (!next.has(prevKey)) removed.push(prevKey);
  }
  for (const u of validatedUnset) {
    if (!removed.includes(u)) removed.push(u);
  }
  removed.sort();

  const sortedKeys = Array.from(next.keys()).sort();
  const updatedAt = new Date().toISOString();
  const lines = [
    '# Managed per-crew tooling secrets (auto-synced; 0600; never commit)',
    `# Updated: ${updatedAt}`,
  ];
  for (const k of sortedKeys) {
    lines.push(`export ${k}=${shellSingleQuote(next.get(k))}`);
  }
  const content = `${lines.join('\n')}\n`;

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);

  let tmuxSynced = false;
  if (!options.skipTmux) {
    const res = applyTmuxEnvironment(next, removed, tmuxSession);
    tmuxSynced = res.applied;
  }

  return {
    ok: true,
    mode,
    count: sortedKeys.length,
    keys: sortedKeys,
    removed,
    tmuxSynced,
    filePath,
    updatedAt,
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderToolingSecretsPage(slug, prefillKey = '') {
  const safeSlug = String(slug || 'claude-worker');
  const cleanPrefill = VALID_SECRET_KEY_RE.test(String(prefillKey || '').trim().toUpperCase())
    ? String(prefillKey || '').trim().toUpperCase()
    : '';
  const status = readCrewSecretsStatus();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tooling Secrets — ${escapeHtml(safeSlug)}</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 28px 16px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 680px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,.35); }
    h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
    .meta { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
    .pill { background: #0f172a; border: 1px solid #475569; border-radius: 999px; padding: 4px 10px; font-size: 12px; color: #cbd5e1; }
    .warn { background: rgba(245,158,11,.12); border: 1px solid rgba(245,158,11,.4); color: #fde68a; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 18px; line-height: 1.45; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 12px 0 6px; color: #cbd5e1; }
    input { width: 100%; box-sizing: border-box; background: #0f172a; color: #f8fafc; border: 1px solid #475569; border-radius: 8px; padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
    input:focus { outline: none; border-color: #38bdf8; }
    .row { display: flex; gap: 10px; align-items: center; margin-top: 14px; }
    button { background: #0284c7; color: #fff; border: 0; border-radius: 8px; padding: 10px 16px; font-weight: 600; font-size: 13px; cursor: pointer; }
    button:hover { background: #0369a1; }
    button:disabled { opacity: .6; cursor: not-allowed; }
    .btn-danger { background: #991b1b; padding: 5px 10px; font-size: 12px; }
    .btn-danger:hover { background: #7f1d1d; }
    .status { margin-top: 12px; font-size: 13px; min-height: 20px; }
    .status.ok { color: #86efac; }
    .status.err { color: #fca5a5; }
    h2 { margin: 22px 0 10px; font-size: 15px; color: #f1f5f9; border-top: 1px solid #334155; padding-top: 16px; }
    .keys-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
    .key-row { display: flex; justify-content: space-between; align-items: center; background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 8px 12px; }
    .key-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #7dd3fc; }
    .empty { color: #94a3b8; font-size: 13px; }
    .note { margin-top: 16px; font-size: 12px; color: #94a3b8; line-height: 1.5; }
    code { background: #0f172a; padding: 2px 5px; border-radius: 4px; color: #e2e8f0; }
    .links { margin-top: 18px; display: flex; gap: 14px; font-size: 13px; }
    .links a { color: #38bdf8; text-decoration: none; }
    .links a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card">
    <h1>🔑 Tooling Secrets — ${escapeHtml(safeSlug)}</h1>
    <div class="meta">
      <span class="pill">Crew: ${escapeHtml(safeSlug)}</span>
      <span id="count-pill" class="pill">${status.count} key(s) loaded</span>
      <span class="pill">Zero-restart hot inject</span>
    </div>
    <div class="warn">
      <strong>Per-Crew Dev/CLI Tooling Secrets ONLY.</strong> Values are written to a persistent <code>0600</code> file outside git and injected live into <code>tmux</code> + Bash shells (never echoed back). <strong>Never</strong> enter production/app operational secrets or platform admin keys here.
    </div>

    <form id="secret-form" autocomplete="off">
      <label for="key-input">Secret Key Name (UPPER_SNAKE_CASE)</label>
      <input id="key-input" name="key" type="text" required pattern="[A-Z][A-Z0-9_]{1,63}" placeholder="e.g. CF_PREVIEW_TOKEN" value="${escapeHtml(cleanPrefill)}" />
      <label for="val-input">Secret Value (password-masked; never stored in chat transcripts)</label>
      <input id="val-input" name="value" type="password" required placeholder="Paste secret value here" autocomplete="new-password" />
      <div class="row">
        <button id="save-btn" type="submit">Inject Tooling Secret</button>
      </div>
      <div id="status-msg" class="status" role="status"></div>
    </form>

    <h2>Loaded Tooling Secret Keys (Names Only)</h2>
    <ul id="keys-list" class="keys-list"></ul>

    <p class="note">
      To also back up a key in Google Cloud Secret Manager (<code>crew-tooling-${escapeHtml(safeSlug)}</code>) and Railway variables, run
      <code>./scripts/crew-secrets.sh set ${escapeHtml(safeSlug)} &lt;KEY&gt;</code> on your Operator host.
    </p>

    <div class="links">
      <a href="/terminal">Open Web Terminal</a>
      <a href="/control">Super Control</a>
      <a href="/github-auth">GitHub Repo Access</a>
    </div>
  </main>

  <script>
    const form = document.getElementById('secret-form');
    const keyInput = document.getElementById('key-input');
    const valInput = document.getElementById('val-input');
    const saveBtn = document.getElementById('save-btn');
    const statusMsg = document.getElementById('status-msg');
    const keysList = document.getElementById('keys-list');
    const countPill = document.getElementById('count-pill');

    function setStatus(text, ok) {
      statusMsg.textContent = text;
      statusMsg.className = 'status ' + (ok ? 'ok' : 'err');
    }

    function renderKeys(keys) {
      countPill.textContent = keys.length + ' key(s) loaded';
      keysList.innerHTML = '';
      if (!keys.length) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'No per-crew tooling secrets loaded yet.';
        keysList.appendChild(li);
        return;
      }
      for (const k of keys) {
        const li = document.createElement('li');
        li.className = 'key-row';
        const span = document.createElement('span');
        span.className = 'key-name';
        span.textContent = k;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-danger';
        btn.textContent = 'Remove';
        btn.addEventListener('click', () => removeKey(k));
        li.appendChild(span);
        li.appendChild(btn);
        keysList.appendChild(li);
      }
    }

    async function refreshKeys() {
      try {
        const res = await fetch('/secrets/keys', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        if (data && data.ok) renderKeys(data.keys || []);
      } catch {}
    }

    async function removeKey(key) {
      if (!confirm('Remove tooling secret ' + key + ' from this crew?')) return;
      try {
        const res = await fetch('/tooling-secrets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ action: 'unset', key }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          setStatus(data.error || 'Failed to remove secret', false);
          return;
        }
        renderKeys(data.keys || []);
        setStatus('Removed ' + key + ' (zero restart).', true);
      } catch (err) {
        setStatus('Network error removing secret.', false);
      }
    }

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const key = keyInput.value.trim().toUpperCase();
      const value = valInput.value;
      if (!key || !value) return;
      saveBtn.disabled = true;
      setStatus('Injecting...', true);
      try {
        const res = await fetch('/tooling-secrets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ action: 'set', key, value }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          setStatus(data.error || 'Failed to inject secret', false);
          return;
        }
        valInput.value = '';
        renderKeys(data.keys || []);
        setStatus('Injected ' + data.key + ' live into crew (zero restart; persisted 0600).', true);
      } catch (err) {
        setStatus('Network error injecting secret.', false);
      } finally {
        saveBtn.disabled = false;
      }
    });

    renderKeys(${JSON.stringify(status.keys)});
  </script>
</body>
</html>`;
}
