#!/usr/bin/env bash
# Per-Crew Tooling Secret Store Manager (GSM 'crew-tooling-<slug>' + zero-restart gateway sync + Railway vars).
#
# Manages dev/CLI/build TOOLING secrets isolated per Crew — strictly distinct from:
#   - Platform/roster admin secrets (cce-orchestrator-admin / cce-orchestrator-shared)
#   - Project app/production operational secret stores (prod DBs, Stripe live keys, etc.)
#
# Security guarantees:
#   - NEVER accepts a secret value as a CLI argument (stdin, env var, file, hidden prompt, or GSM copy-from only).
#   - NEVER prints raw secret values to stdout or stderr (key names & counts only).
#   - Blocks reserved platform/billing/tunnel/system env vars (SCL_*, MCP_BEARER_TOKEN, ANTHROPIC_*, PATH, ...).
#   - Blocks copy-from against cce-orchestrator-admin and cce-orchestrator-shared.
#
# Usage:
#   ./scripts/crew-secrets.sh [--roster <roster>] list <slug> [--no-live]
#   ./scripts/crew-secrets.sh [--roster <roster>] set <slug> <KEY> [--from-stdin | --from-env <VAR> | --from-file <path>] [--no-sync] [--live-only]
#   ./scripts/crew-secrets.sh [--roster <roster>] copy-from <slug> <SOURCE_GSM_SECRET> <SOURCE_KEY> [--as <TARGET_KEY>] [--no-sync] [--live-only]
#   ./scripts/crew-secrets.sh [--roster <roster>] unset <slug> <KEY> [--no-sync] [--live-only]
#   ./scripts/crew-secrets.sh [--roster <roster>] sync <slug> [--live-only | --railway-only]
set -euo pipefail

while [ $# -gt 0 ]; do
  case "${1:-}" in
    --roster|--fleet|--org)
      export SCL_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

CMD="${1:?Usage: crew-secrets.sh [--roster <roster>] <list|set|copy-from|unset|sync> <slug> ...}"
shift

if [ "${CMD}" = "-h" ] || [ "${CMD}" = "--help" ]; then
  echo "Usage: crew-secrets.sh [--roster <roster>] <list|set|copy-from|unset|sync> <slug> ..."
  exit 0
fi

SLUG="${1:?Missing <slug> argument}"
shift

if ! printf '%s' "${SLUG}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
  echo "ERROR: Invalid crew slug '${SLUG}' (must match ^[a-z0-9][a-z0-9-]{0,62}$)" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

GSM_SECRET_NAME="crew-tooling-${SLUG}"
WORKER_TOKEN=""
if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
  WORKER_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" "${SLUG}")"
elif [ -n "${SCL_MCP_BEARER_TOKEN:-}" ]; then
  WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN}"
fi

GATEWAY_URL="${SCL_CREW_GATEWAY_URL:-}"
if [ -z "${GATEWAY_URL}" ] && [ -n "${SCL_CF_DOMAIN:-}" ]; then
  CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
  GATEWAY_URL="https://${SLUG}.${CLEAN_DOMAIN}"
fi

export CREW_SECRETS_CMD="${CMD}"
export CREW_SECRETS_SLUG="${SLUG}"
export CREW_SECRETS_GSM_NAME="${GSM_SECRET_NAME}"
export CREW_SECRETS_GATEWAY_URL="${GATEWAY_URL}"
export CREW_SECRETS_WORKER_TOKEN="${WORKER_TOKEN}"

IFS= read -r -d '' NODE_SCRIPT << 'NODE_EOF' || true
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');

const cmd = process.env.CREW_SECRETS_CMD;
const slug = process.env.CREW_SECRETS_SLUG;
const gsmSecretName = process.env.CREW_SECRETS_GSM_NAME;
const gatewayUrl = process.env.CREW_SECRETS_GATEWAY_URL || '';
const workerToken = process.env.CREW_SECRETS_WORKER_TOKEN || '';
const gcpProject = (process.env.SCL_GCP_PROJECT || '').trim();
const gcloudConfig = (process.env.SCL_GCLOUD_CONFIG || '').trim();
const localStoreDir = (process.env.SCL_CREW_SECRETS_STORE_DIR || '').trim();
const railwayToken = (process.env.SCL_RAILWAY_API_TOKEN || '').trim();
const railwayApiBase = (process.env.SCL_RAILWAY_GRAPHQL_URL || 'https://backboard.railway.com/graphql/v2').trim();
const args = process.argv.slice(2);

const VALID_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const BLOCKED_SOURCE_SECRETS = new Set([
  'cce-orchestrator-admin',
  'cce-orchestrator-shared',
]);
const RESERVED_KEYS = new Set([
  'MCP_BEARER_TOKEN', 'CF_TUNNEL_TOKEN', 'CF_DOMAIN', 'RAILWAY_API_TOKEN',
  'PROJECT_SLUG', 'WORKER_FLAVOR', 'ROSTER_NAME', 'SUPER_RUNTIME_REPO', 'SUPER_DOCS_REPO',
  'WORKSPACE_DIR', 'PREVIEW_DIR', 'PREVIEW_URL', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'CORHUB_REPO_URL', 'CREW_SECRETS_FILE',
  'PATH', 'HOME', 'USER', 'SHELL', 'PWD', 'TERM', 'PORT', 'HOST', 'PREVIEW_PORT',
  'TMUX_SESSION', 'TMUX_MCP_PORT', 'FILES_MCP_PORT', 'TTYD_PORT',
  'BASH_ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'NODE_OPTIONS',
]);

function assertValidKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!VALID_KEY_RE.test(key)) {
    throw new Error(`Invalid tooling secret key '${key}' (must match ^[A-Z][A-Z0-9_]{1,63}$)`);
  }
  if (RESERVED_KEYS.has(key) || key.startsWith('SCL_')) {
    throw new Error(`Key '${key}' is reserved for platform/system config and cannot be stored in crew tooling secrets.`);
  }
  return key;
}

function gcloudBaseArgs() {
  const a = [];
  if (gcloudConfig) a.push(`--configuration=${gcloudConfig}`);
  if (gcpProject) a.push(`--project=${gcpProject}`);
  return a;
}

function requireGsmBackend() {
  if (localStoreDir) return;
  if (!gcpProject) {
    throw new Error('SCL_GCP_PROJECT is required to access per-crew GSM secret stores (run org-profile.sh / load-env.sh).');
  }
  const chk = spawnSync('gcloud', ['--version'], { encoding: 'utf8' });
  if (chk.status !== 0) {
    throw new Error('gcloud CLI is required to read/write per-crew GSM secret stores.');
  }
}

function parseJsonOrDotenv(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  if (text.startsWith('{')) {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Secret payload must be a JSON object.');
    }
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function readSecretStore(secretName) {
  requireGsmBackend();
  if (localStoreDir) {
    const fp = path.join(localStoreDir, `${secretName}.json`);
    if (!fs.existsSync(fp)) return { exists: false, data: {} };
    return { exists: true, data: parseJsonOrDotenv(fs.readFileSync(fp, 'utf8')) };
  }
  const res = spawnSync(
    'gcloud',
    ['secrets', 'versions', 'access', 'latest', `--secret=${secretName}`, ...gcloudBaseArgs()],
    { encoding: 'utf8' }
  );
  if (res.status !== 0) {
    const errText = (res.stderr || '').toLowerCase();
    if (errText.includes('not found') || errText.includes('not_found') || errText.includes('destroyed')) {
      return { exists: false, data: {} };
    }
    throw new Error(`Failed reading GSM secret '${secretName}': ${(res.stderr || res.stdout || '').trim()}`);
  }
  return { exists: true, data: parseJsonOrDotenv(res.stdout) };
}

function writeSecretStore(secretName, mapObj) {
  requireGsmBackend();
  const payload = JSON.stringify(mapObj, Object.keys(mapObj).sort(), 2) + '\n';
  if (localStoreDir) {
    fs.mkdirSync(localStoreDir, { recursive: true, mode: 0o700 });
    const fp = path.join(localStoreDir, `${secretName}.json`);
    fs.writeFileSync(fp, payload, { mode: 0o600 });
    fs.chmodSync(fp, 0o600);
    return;
  }
  // Ensure secret container exists first
  const desc = spawnSync('gcloud', ['secrets', 'describe', secretName, ...gcloudBaseArgs()], { encoding: 'utf8' });
  if (desc.status !== 0) {
    const createRes = spawnSync(
      'gcloud',
      ['secrets', 'create', secretName, '--replication-policy=automatic', `--labels=managed-by=cc-dispatch,scope=crew-tooling,crew=${slug}`, ...gcloudBaseArgs()],
      { encoding: 'utf8' }
    );
    if (createRes.status !== 0) {
      throw new Error(`Failed creating GSM secret '${secretName}': ${(createRes.stderr || '').trim()}`);
    }
  }
  const addRes = spawnSync(
    'gcloud',
    ['secrets', 'versions', 'add', secretName, '--data-file=-', ...gcloudBaseArgs()],
    { input: payload, encoding: 'utf8' }
  );
  if (addRes.status !== 0) {
    throw new Error(`Failed writing new version to GSM secret '${secretName}': ${(addRes.stderr || '').trim()}`);
  }
}

async function readSecretValue({ fromStdin, fromEnv, fromFile, keyName }) {
  if (fromEnv) {
    if (!(fromEnv in process.env)) {
      throw new Error(`Environment variable '${fromEnv}' is not set.`);
    }
    return String(process.env[fromEnv] || '');
  }
  if (fromFile) {
    return fs.readFileSync(fromFile, 'utf8').replace(/\r?\n$/, '');
  }
  if (fromStdin || !process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  // Interactive hidden prompt on TTY
  return await new Promise((resolve, reject) => {
    process.stderr.write(`Enter value for ${keyName} (input hidden): `);
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl._writeToOutput = () => {};
    rl.question('', (answer) => {
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
    rl.on('error', reject);
  });
}

async function syncToLiveGateway(mapObj, { mode = 'replace', unset = [] } = {}) {
  if (!gatewayUrl || !workerToken) {
    return { synced: false, skipped: true, reason: 'Missing SCL_CF_DOMAIN / gateway URL or worker token' };
  }
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${workerToken}`,
  };
  if (process.env.SCL_CF_ACCESS_CLIENT_ID) headers['CF-Access-Client-Id'] = process.env.SCL_CF_ACCESS_CLIENT_ID;
  if (process.env.SCL_CF_ACCESS_CLIENT_SECRET) headers['CF-Access-Client-Secret'] = process.env.SCL_CF_ACCESS_CLIENT_SECRET;

  const res = await fetch(`${gatewayUrl.replace(/\/+$/, '')}/secrets/sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ mode, secrets: mapObj, unset }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(`Live gateway /secrets/sync failed (HTTP ${res.status}): ${data?.error || 'unknown error'}`);
  }
  return { synced: true, count: data.count, keys: data.keys, removed: data.removed, tmuxSynced: data.tmuxSynced };
}

async function fetchLiveGatewayKeys() {
  if (!gatewayUrl || !workerToken) return null;
  const headers = { Authorization: `Bearer ${workerToken}` };
  if (process.env.SCL_CF_ACCESS_CLIENT_ID) headers['CF-Access-Client-Id'] = process.env.SCL_CF_ACCESS_CLIENT_ID;
  if (process.env.SCL_CF_ACCESS_CLIENT_SECRET) headers['CF-Access-Client-Secret'] = process.env.SCL_CF_ACCESS_CLIENT_SECRET;
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/+$/, '')}/secrets/keys`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.ok ? { keys: data.keys || [], count: data.count || 0, updatedAt: data.updatedAt || null } : null;
  } catch {
    return null;
  }
}

async function railwayGql(query, variables = {}) {
  const res = await fetch(railwayApiBase, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${railwayToken}`,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.errors?.length) {
    const msg = data?.errors?.[0]?.message || `HTTP ${res.status}`;
    throw new Error(`Railway GraphQL error: ${msg}`);
  }
  return data.data;
}

async function syncToRailwayVars(mapObj, { unsetKeys = [] } = {}) {
  if (!railwayToken) {
    return { synced: false, skipped: true, reason: 'No SCL_RAILWAY_API_TOKEN (GSM + live container synced)' };
  }
  const projData = await railwayGql(`
    query {
      projects(first: 100) {
        edges {
          node {
            id
            name
            environments { edges { node { id name } } }
            services { edges { node { id name } } }
          }
        }
      }
    }
  `);
  const nodes = (projData?.projects?.edges || []).map((e) => e?.node).filter(Boolean);
  const proj = nodes.find((p) => p.name === `cc-${slug}`) || nodes.find((p) => p.name === `rw-${slug}`);
  if (!proj) {
    return { synced: false, skipped: true, reason: `Railway project cc-${slug} / rw-${slug} not found` };
  }
  const envNode = (proj.environments?.edges || []).map((e) => e?.node).find((e) => e?.name === 'production')
    || (proj.environments?.edges || [])[0]?.node;
  const svcNode = (proj.services?.edges || []).map((e) => e?.node).find((s) => s?.name === 'worker')
    || (proj.services?.edges || [])[0]?.node;
  if (!envNode || !svcNode) {
    return { synced: false, skipped: true, reason: `Missing environment/service on ${proj.name}` };
  }

  const keys = Object.keys(mapObj);
  if (keys.length > 0) {
    await railwayGql(
      `mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`,
      {
        input: {
          projectId: proj.id,
          environmentId: envNode.id,
          serviceId: svcNode.id,
          variables: mapObj,
          skipDeploys: true,
        },
      }
    );
  }
  for (const uk of unsetKeys) {
    try {
      await railwayGql(
        `mutation($input: VariableDeleteInput!) { variableDelete(input: $input) }`,
        {
          input: {
            projectId: proj.id,
            environmentId: envNode.id,
            serviceId: svcNode.id,
            name: uk,
          },
        }
      );
    } catch {
      // Ignore if variable did not exist on Railway
    }
  }
  return { synced: true, project: proj.name, upserted: keys.length, deleted: unsetKeys.length };
}

(async () => {
  try {
    if (cmd === 'list') {
      let noLive = false;
      for (const a of args) {
        if (a === '--no-live') noLive = true;
        else throw new Error(`Unknown option: ${a}`);
      }
      const store = readSecretStore(gsmSecretName);
      const gsmKeys = Object.keys(store.data).sort();
      const live = noLive ? null : await fetchLiveGatewayKeys();
      console.log(JSON.stringify({
        ok: true,
        crew: slug,
        gsmSecret: gsmSecretName,
        gsmExists: store.exists,
        gsmKeys,
        liveContainer: live,
      }, null, 2));
      return;
    }

    if (cmd === 'set') {
      const rawKey = args[0];
      if (!rawKey) throw new Error('Usage: crew-secrets.sh set <slug> <KEY> [--from-stdin | --from-env <VAR> | --from-file <path>] [--no-sync] [--live-only]');
      const key = assertValidKey(rawKey);
      let fromStdin = false;
      let fromEnv = '';
      let fromFile = '';
      let noSync = false;
      let liveOnly = false;
      for (let i = 1; i < args.length; i += 1) {
        const a = args[i];
        if (a === '--from-stdin') fromStdin = true;
        else if (a === '--from-env') { fromEnv = args[++i] || ''; if (!fromEnv) throw new Error('Missing value for --from-env'); }
        else if (a === '--from-file') { fromFile = args[++i] || ''; if (!fromFile) throw new Error('Missing value for --from-file'); }
        else if (a === '--no-sync') noSync = true;
        else if (a === '--live-only' || a === '--no-railway') liveOnly = true;
        else throw new Error(`Unknown option or unexpected positional value '${a}' (never pass raw secrets as CLI args; use --from-stdin, --from-env, or --from-file)`);
      }
      const value = await readSecretValue({ fromStdin, fromEnv, fromFile, keyName: key });
      if (!value) throw new Error(`Refusing to store empty value for '${key}'. Use 'unset' to remove a key.`);

      const store = readSecretStore(gsmSecretName);
      const next = { ...store.data, [key]: value };
      writeSecretStore(gsmSecretName, next);

      let live = { skipped: true };
      let railway = { skipped: true };
      if (!noSync) {
        live = await syncToLiveGateway(next, { mode: 'replace' });
        if (!liveOnly) railway = await syncToRailwayVars(next);
      }
      console.log(JSON.stringify({
        ok: true,
        action: 'set',
        crew: slug,
        gsmSecret: gsmSecretName,
        key,
        totalKeys: Object.keys(next).length,
        live,
        railway,
      }, null, 2));
      return;
    }

    if (cmd === 'copy-from') {
      const sourceSecret = args[0];
      const sourceKey = args[1];
      if (!sourceSecret || !sourceKey) {
        throw new Error('Usage: crew-secrets.sh copy-from <slug> <SOURCE_GSM_SECRET> <SOURCE_KEY> [--as <TARGET_KEY>] [--no-sync] [--live-only]');
      }
      if (BLOCKED_SOURCE_SECRETS.has(sourceSecret)) {
        throw new Error(`Refused: cannot copy secrets from protected platform store '${sourceSecret}'. Use an Operator-approved tooling pool (e.g. cce-tooling-pool).`);
      }
      let targetKey = sourceKey;
      let noSync = false;
      let liveOnly = false;
      for (let i = 2; i < args.length; i += 1) {
        const a = args[i];
        if (a === '--as') { targetKey = args[++i] || ''; if (!targetKey) throw new Error('Missing value for --as'); }
        else if (a === '--no-sync') noSync = true;
        else if (a === '--live-only' || a === '--no-railway') liveOnly = true;
        else throw new Error(`Unknown option: ${a}`);
      }
      targetKey = assertValidKey(targetKey);
      const src = readSecretStore(sourceSecret);
      if (!src.exists) throw new Error(`Source GSM secret '${sourceSecret}' not found.`);
      if (!(sourceKey in src.data) || !src.data[sourceKey]) {
        throw new Error(`Key '${sourceKey}' not found in source GSM secret '${sourceSecret}'.`);
      }

      const store = readSecretStore(gsmSecretName);
      const next = { ...store.data, [targetKey]: src.data[sourceKey] };
      writeSecretStore(gsmSecretName, next);

      let live = { skipped: true };
      let railway = { skipped: true };
      if (!noSync) {
        live = await syncToLiveGateway(next, { mode: 'replace' });
        if (!liveOnly) railway = await syncToRailwayVars(next);
      }
      console.log(JSON.stringify({
        ok: true,
        action: 'copy-from',
        crew: slug,
        sourceSecret,
        sourceKey,
        targetKey,
        gsmSecret: gsmSecretName,
        totalKeys: Object.keys(next).length,
        live,
        railway,
      }, null, 2));
      return;
    }

    if (cmd === 'unset') {
      const rawKey = args[0];
      if (!rawKey) throw new Error('Usage: crew-secrets.sh unset <slug> <KEY> [--no-sync] [--live-only]');
      const key = assertValidKey(rawKey);
      let noSync = false;
      let liveOnly = false;
      for (let i = 1; i < args.length; i += 1) {
        const a = args[i];
        if (a === '--no-sync') noSync = true;
        else if (a === '--live-only' || a === '--no-railway') liveOnly = true;
        else throw new Error(`Unknown option: ${a}`);
      }
      const store = readSecretStore(gsmSecretName);
      const existed = Object.prototype.hasOwnProperty.call(store.data, key);
      const next = { ...store.data };
      delete next[key];
      if (existed) writeSecretStore(gsmSecretName, next);

      let live = { skipped: true };
      let railway = { skipped: true };
      if (!noSync) {
        live = await syncToLiveGateway(next, { mode: 'replace', unset: [key] });
        if (!liveOnly) railway = await syncToRailwayVars(next, { unsetKeys: [key] });
      }
      console.log(JSON.stringify({
        ok: true,
        action: 'unset',
        crew: slug,
        gsmSecret: gsmSecretName,
        key,
        existed,
        totalKeys: Object.keys(next).length,
        live,
        railway,
      }, null, 2));
      return;
    }

    if (cmd === 'sync') {
      let liveOnly = false;
      let railwayOnly = false;
      for (const a of args) {
        if (a === '--live-only' || a === '--no-railway') liveOnly = true;
        else if (a === '--railway-only') railwayOnly = true;
        else throw new Error(`Unknown option: ${a}`);
      }
      const store = readSecretStore(gsmSecretName);
      for (const k of Object.keys(store.data)) assertValidKey(k);
      const live = railwayOnly ? { skipped: true } : await syncToLiveGateway(store.data, { mode: 'replace' });
      const railway = liveOnly ? { skipped: true } : await syncToRailwayVars(store.data);
      console.log(JSON.stringify({
        ok: true,
        action: 'sync',
        crew: slug,
        gsmSecret: gsmSecretName,
        keys: Object.keys(store.data).sort(),
        live,
        railway,
      }, null, 2));
      return;
    }

    throw new Error(`Unknown command '${cmd}'. Expected: list, set, copy-from, unset, sync`);
  } catch (err) {
    console.error(`[crew-secrets] ERROR: ${err?.message || err}`);
    process.exit(1);
  }
})();
NODE_EOF
exec node -e "${NODE_SCRIPT}" -- crew-secrets "$@"
