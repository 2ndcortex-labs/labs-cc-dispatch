#!/usr/bin/env bash
# Deploy the CC Dispatch Roster Dashboard + D1 Orderbook/Progress Cloudflare Worker
# and sync its encrypted Worker secrets directly from Google Secret Manager (zero secrets on disk).
#
# Usage:
#   ./scripts/deploy-dispatch.sh [--roster <roster>] [--subdomain <name>] [--d1-name <db>] [--lite]
#
# Defaults:
#   --subdomain cc-dispatch         -> https://cc-dispatch.<SCL_CF_DOMAIN>
#   --d1-name   cc-orchestrations-db (auto-discovered or created, schema.sql applied)
#   Daily Cron Trigger (03:00 UTC) prunes progress updates & terminal orders > 60 days old.
set -euo pipefail

SUBDOMAIN="cc-dispatch"
D1_NAME="cc-orchestrations-db"
D1_ID=""
LITE_MODE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --roster|--fleet|--org)
      export SCL_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --subdomain)
      SUBDOMAIN="${2:?Missing value for --subdomain}"
      shift 2
      ;;
    --d1-name)
      D1_NAME="${2:?Missing value for --d1-name}"
      shift 2
      ;;
    --d1-id)
      D1_ID="${2:?Missing value for --d1-id}"
      shift 2
      ;;
    --lite)
      LITE_MODE=1
      shift
      ;;
    -h|--help)
      echo "Usage: deploy-dispatch.sh [--roster <roster>] [--subdomain <name>] [--d1-name <db>] [--d1-id <uuid>] [--lite]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
HOSTNAME="${SUBDOMAIN}.${CLEAN_DOMAIN}"
ACCOUNT_ID="${SCL_CF_ACCOUNT_ID:?SCL_CF_ACCOUNT_ID required}"
CLEAN_CF_API_TOKEN="$(printf '%s' "${SCL_CF_API_TOKEN:?SCL_CF_API_TOKEN required}" | tr -d '\r\n' | sed -E 's/^[[:space:]"'"'"']+//; s/[[:space:]"'"'"']+$//; s/^[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+//')"
ORG_LABEL="${SCL_ORG:-}"
CLEAN_SUPER_DOCS_REPO="$(printf '%s' "${SCL_SUPER_DOCS_REPO:-${SCL_CHAUF_DOCS_REPO:-${SCL_ORCA_DOCS_REPO:-${ORG_LABEL:+${ORG_LABEL}/super-docs}}}}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"
GCP_PROJECT_LABEL="${SCL_GCP_PROJECT:-}"
SUPER_RUNTIME_REPO_LABEL="$(printf '%s' "${SCL_SUPER_RUNTIME_REPO:-${SCL_CHAUF_RUNTIME_REPO:-${ORG_LABEL:+${ORG_LABEL}/cc-super}}}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"
SUPER_DOCS_RO_TOKEN_VAL="${SCL_SUPER_DOCS_RO_TOKEN:-${SCL_CHAUF_DOCS_RO_TOKEN:-}}"
ZONE_ID="${SCL_CF_ZONE_ID:-}"
ORG_LOWER="$(printf '%s' "${ORG_LABEL}" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9._-')"
WORKER_IMAGE_LABEL="${SCL_RAILWAY_WORKER_IMAGE:-${ORG_LOWER:+ghcr.io/${ORG_LOWER}/cc-railway-worker:latest}}"
RAILWAY_WORKSPACE_LABEL="${SCL_RAILWAY_WORKSPACE_ID:-}"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT
cp "${REPO_ROOT}/templates/fleet-dashboard/worker.mjs" "${STAGE_DIR}/worker.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/orderbook.mjs" "${STAGE_DIR}/orderbook.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/railway.mjs" "${STAGE_DIR}/railway.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/docs.mjs" "${STAGE_DIR}/docs.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/schema.sql" "${STAGE_DIR}/schema.sql"

resolve_d1_id() {
  local raw=""
  raw="$(CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 list --json 2>/dev/null || true)"
  local id=""
  id="$(D1_RAW_JSON="${raw}" node - "${D1_NAME}" << 'NODE_EOF'
const target = process.argv[2];
const raw = String(process.env.D1_RAW_JSON || '').replace(/\x1b\[[0-9;]*m/g, '');
const start = raw.indexOf('[');
const end = raw.lastIndexOf(']');
if (start >= 0 && end > start) {
  try {
    const arr = JSON.parse(raw.slice(start, end + 1));
    const found = (Array.isArray(arr) ? arr : []).find((d) => d && d.name === target);
    const uuid = found?.uuid || found?.database_id || found?.id || '';
    if (uuid) process.stdout.write(String(uuid));
  } catch {
    // Ignore parse error and fall back
  }
}
NODE_EOF
  )"
  if [ -n "${id}" ]; then
    printf '%s' "${id}"
    return 0
  fi
  raw="$(CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 info "${D1_NAME}" --json 2>/dev/null || true)"
  D1_RAW_JSON="${raw}" node - << 'NODE_EOF'
const raw = String(process.env.D1_RAW_JSON || '').replace(/\x1b\[[0-9;]*m/g, '');
const start = raw.indexOf('{');
const end = raw.lastIndexOf('}');
if (start >= 0 && end > start) {
  try {
    const obj = JSON.parse(raw.slice(start, end + 1));
    const uuid = obj?.uuid || obj?.database_id || obj?.id || '';
    if (uuid) process.stdout.write(String(uuid));
  } catch {
    // Ignore
  }
}
NODE_EOF
}

echo "[deploy-dispatch] Ensuring D1 SQLite database '${D1_NAME}' exists..."
if [ -z "${D1_ID}" ]; then
  D1_ID="$(resolve_d1_id)"
fi

if [ -z "${D1_ID}" ]; then
  echo "[deploy-dispatch] Creating D1 database '${D1_NAME}'..."
  CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 create "${D1_NAME}" >/dev/null
  D1_ID="$(resolve_d1_id)"
fi

if [ -z "${D1_ID}" ]; then
  echo "ERROR: Could not resolve D1 database UUID for '${D1_NAME}'" >&2
  exit 1
fi
echo "[deploy-dispatch] Using D1 database '${D1_NAME}' (${D1_ID})."

node - "${STAGE_DIR}/wrangler.jsonc" "${SUBDOMAIN}" "${ACCOUNT_ID}" "${CLEAN_DOMAIN}" "${HOSTNAME}" "${ORG_LABEL}" "${D1_NAME}" "${D1_ID}" "${CLEAN_SUPER_DOCS_REPO}" "${GCP_PROJECT_LABEL}" "${SUPER_RUNTIME_REPO_LABEL}" "${ZONE_ID}" "${WORKER_IMAGE_LABEL}" "${RAILWAY_WORKSPACE_LABEL}" << 'NODE_EOF'
const fs = require('node:fs');
const [outPath, name, accountId, domain, hostname, orgName, d1Name, d1Id, superDocsRepo, gcpProjectId, superRuntimeRepo, zoneId, workerImage, railwayWorkspaceId] = process.argv.slice(2);
const cfg = {
  name,
  main: 'worker.mjs',
  compatibility_date: '2026-11-24',
  account_id: accountId,
  workers_dev: false,
  observability: {
    enabled: true,
    traces: { enabled: true },
  },
  triggers: {
    crons: ['0 3 * * *'],
  },
  routes: [
    { pattern: hostname, custom_domain: true },
  ],
  d1_databases: [
    {
      binding: 'DB',
      database_name: d1Name,
      database_id: d1Id,
    },
  ],
  vars: {
    CF_ACCOUNT_ID: accountId,
    CF_DOMAIN: domain,
    ROSTER_NAME: orgName,
    ORG_NAME: orgName,
    ...(zoneId ? { CF_ZONE_ID: zoneId } : {}),
    ...(superDocsRepo ? { SUPER_DOCS_REPO: superDocsRepo } : {}),
    ...(gcpProjectId ? { GCP_PROJECT_ID: gcpProjectId } : {}),
    ...(superRuntimeRepo ? { SUPER_RUNTIME_REPO: superRuntimeRepo } : {}),
    ...(workerImage ? { RAILWAY_WORKER_IMAGE: workerImage } : {}),
    ...(railwayWorkspaceId ? { RAILWAY_WORKSPACE_ID: railwayWorkspaceId } : {}),
  },
};
fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
NODE_EOF

echo "[deploy-dispatch] Applying D1 schema.sql (idempotent)..."
(cd "${STAGE_DIR}" && npx -y wrangler d1 execute "${D1_NAME}" --remote --yes --file "${STAGE_DIR}/schema.sql" --config "${STAGE_DIR}/wrangler.jsonc" >/dev/null)

echo "[deploy-dispatch] Deploying Cloudflare Worker '${SUBDOMAIN}' to https://${HOSTNAME}..."
(cd "${STAGE_DIR}" && npx -y wrangler deploy --config "${STAGE_DIR}/wrangler.jsonc")

echo "[deploy-dispatch] Syncing encrypted Worker secrets in memory (never written to disk)..."
SECRETS_JSON="$(node - "${CLEAN_CF_API_TOKEN}" "${SCL_CF_ACCESS_CLIENT_ID:?SCL_CF_ACCESS_CLIENT_ID required}" "${SCL_CF_ACCESS_CLIENT_SECRET:?SCL_CF_ACCESS_CLIENT_SECRET required}" "${SCL_MCP_BASE_SECRET:-}" "${SCL_ORDERBOOK_INGEST_TOKEN:-}" "${SCL_RAILWAY_API_TOKEN:-}" "${SCL_GHCR_TOKEN:-}" "${SCL_GHCR_USERNAME:-}" "${SUPER_DOCS_RO_TOKEN_VAL}" "${LITE_MODE}" << 'NODE_EOF'
const [cfToken, cid, csec, baseSecret, ingestTok, railwayTok, ghcrTok, ghcrUser, docsRoTok, liteRaw] = process.argv.slice(2);
const payload = {
  CF_API_TOKEN: cfToken,
  CF_ACCESS_CLIENT_ID: cid,
  CF_ACCESS_CLIENT_SECRET: csec,
};
if (liteRaw !== '1' && baseSecret) {
  payload.MCP_BASE_SECRET = baseSecret;
}
if (ingestTok) {
  payload.ORDERBOOK_INGEST_TOKEN = ingestTok;
}
if (railwayTok) {
  payload.RAILWAY_API_TOKEN = railwayTok;
}
if (ghcrTok) {
  payload.GHCR_TOKEN = ghcrTok;
}
if (ghcrUser) {
  payload.GHCR_USERNAME = ghcrUser;
}
if (docsRoTok) {
  payload.SUPER_DOCS_RO_TOKEN = docsRoTok;
}
process.stdout.write(JSON.stringify(payload));
NODE_EOF
)"

printf '%s' "${SECRETS_JSON}" | (cd "${STAGE_DIR}" && npx -y wrangler secret bulk --config "${STAGE_DIR}/wrangler.jsonc")
unset SECRETS_JSON CLEAN_CF_API_TOKEN SUPER_DOCS_RO_TOKEN_VAL

echo "[deploy-dispatch] Done! CC Dispatch + D1 Orderbook live at: https://${HOSTNAME}"
