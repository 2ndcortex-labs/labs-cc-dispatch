#!/usr/bin/env bash
# Deploy the CC Orchestrations Fleet Dashboard + D1 Orderbook/Progress Cloudflare Worker
# and sync its encrypted Worker secrets directly from Google Secret Manager (zero secrets on disk).
#
# Usage:
#   ./scripts/deploy-fleet-dashboard.sh [--org <org>] [--subdomain <name>] [--d1-name <db>] [--lite]
#
# Defaults:
#   --subdomain cc-orchestrations   -> https://cc-orchestrations.<SCL_CF_DOMAIN>
#   --d1-name   cc-orchestrations-db (auto-discovered or created, schema.sql applied)
#   Daily Cron Trigger (03:00 UTC) prunes progress updates & terminal orders > 60 days old.
set -euo pipefail

SUBDOMAIN="cc-orchestrations"
D1_NAME="cc-orchestrations-db"
LITE_MODE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --org)
      export SCL_ORG="${2:?Missing value for --org}"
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
    --lite)
      LITE_MODE=1
      shift
      ;;
    -h|--help)
      echo "Usage: deploy-fleet-dashboard.sh [--org <org>] [--subdomain <name>] [--d1-name <db>] [--lite]"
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

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT
cp "${REPO_ROOT}/templates/fleet-dashboard/worker.mjs" "${STAGE_DIR}/worker.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/orderbook.mjs" "${STAGE_DIR}/orderbook.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/schema.sql" "${STAGE_DIR}/schema.sql"

echo "[deploy-fleet-dashboard] Ensuring D1 SQLite database '${D1_NAME}' exists..."
D1_LIST_JSON="$(CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 list --json 2>/dev/null || echo '[]')"
D1_ID="$(printf '%s' "${D1_LIST_JSON}" | node - "${D1_NAME}" << 'NODE_EOF'
const fs = require('node:fs');
const target = process.argv[2];
try {
  const arr = JSON.parse(fs.readFileSync(0, 'utf8'));
  const found = (Array.isArray(arr) ? arr : []).find((d) => d && d.name === target);
  if (found?.uuid) process.stdout.write(found.uuid);
} catch {
  // Ignore
}
NODE_EOF
)"

if [ -z "${D1_ID}" ]; then
  echo "[deploy-fleet-dashboard] Creating D1 database '${D1_NAME}'..."
  CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 create "${D1_NAME}" >/dev/null
  D1_LIST_JSON="$(CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 list --json)"
  D1_ID="$(printf '%s' "${D1_LIST_JSON}" | node - "${D1_NAME}" << 'NODE_EOF'
const fs = require('node:fs');
const target = process.argv[2];
const arr = JSON.parse(fs.readFileSync(0, 'utf8'));
const found = (Array.isArray(arr) ? arr : []).find((d) => d && d.name === target);
if (found?.uuid) process.stdout.write(found.uuid);
NODE_EOF
)"
fi

if [ -z "${D1_ID}" ]; then
  echo "ERROR: Could not resolve D1 database UUID for '${D1_NAME}'" >&2
  exit 1
fi
echo "[deploy-fleet-dashboard] Using D1 database '${D1_NAME}' (${D1_ID})."

node - "${STAGE_DIR}/wrangler.jsonc" "${SUBDOMAIN}" "${ACCOUNT_ID}" "${CLEAN_DOMAIN}" "${HOSTNAME}" "${ORG_LABEL}" "${D1_NAME}" "${D1_ID}" << 'NODE_EOF'
const fs = require('node:fs');
const [outPath, name, accountId, domain, hostname, orgName, d1Name, d1Id] = process.argv.slice(2);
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
    ORG_NAME: orgName,
  },
};
fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
NODE_EOF

echo "[deploy-fleet-dashboard] Applying D1 schema.sql (idempotent)..."
(cd "${STAGE_DIR}" && npx -y wrangler d1 execute "${D1_NAME}" --remote --yes --file "${STAGE_DIR}/schema.sql" --config "${STAGE_DIR}/wrangler.jsonc" >/dev/null)

echo "[deploy-fleet-dashboard] Deploying Cloudflare Worker '${SUBDOMAIN}' to https://${HOSTNAME}..."
(cd "${STAGE_DIR}" && npx -y wrangler deploy --config "${STAGE_DIR}/wrangler.jsonc")

echo "[deploy-fleet-dashboard] Syncing encrypted Worker secrets in memory (never written to disk)..."
SECRETS_JSON="$(node - "${CLEAN_CF_API_TOKEN}" "${SCL_CF_ACCESS_CLIENT_ID:?SCL_CF_ACCESS_CLIENT_ID required}" "${SCL_CF_ACCESS_CLIENT_SECRET:?SCL_CF_ACCESS_CLIENT_SECRET required}" "${SCL_MCP_BASE_SECRET:-}" "${SCL_ORDERBOOK_INGEST_TOKEN:-}" "${LITE_MODE}" << 'NODE_EOF'
const [cfToken, cid, csec, baseSecret, ingestTok, liteRaw] = process.argv.slice(2);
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
process.stdout.write(JSON.stringify(payload));
NODE_EOF
)"

printf '%s' "${SECRETS_JSON}" | (cd "${STAGE_DIR}" && npx -y wrangler secret bulk --config "${STAGE_DIR}/wrangler.jsonc")
unset SECRETS_JSON CLEAN_CF_API_TOKEN

echo "[deploy-fleet-dashboard] Done! Fleet dashboard + D1 Orderbook live at: https://${HOSTNAME}"
