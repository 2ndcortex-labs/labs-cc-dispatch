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
  try {
    fs.accessSync('/run', fs.constants.W_OK);
    return '/run/crew-secrets.env';
  } catch {
    const base = process.env.XDG_CONFIG_HOME || path.join(process.env.WORKSPACE_DIR || '/workspace', '.config');
    return path.join(base, 'crew-secrets.env');
  }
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
