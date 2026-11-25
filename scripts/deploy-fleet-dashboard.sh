#!/usr/bin/env bash
# Deploy the CC Orchestrations Fleet Dashboard Cloudflare Worker and sync its
# encrypted Worker secrets directly from Google Secret Manager (zero secrets on disk).
#
# Usage:
#   ./scripts/deploy-fleet-dashboard.sh [--org <org>] [--subdomain <name>] [--lite]
#
# Defaults:
#   --subdomain cc-orchestrations   -> https://cc-orchestrations.<SCL_CF_DOMAIN>
#   Full Live Status mode (syncs MCP_BASE_SECRET so cards show Claude state, session ID,
#   GitHub status, and Pause/Resume controls). Pass --lite to omit MCP_BASE_SECRET.
#
# Auth:
#   Uses CLOUDFLARE_API_TOKEN (if set with Workers Scripts: Edit) OR interactive Wrangler OAuth
#   (run `npx wrangler login` once if not yet signed in).
set -euo pipefail

SUBDOMAIN="cc-orchestrations"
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
    --lite)
      LITE_MODE=1
      shift
      ;;
    -h|--help)
      echo "Usage: deploy-fleet-dashboard.sh [--org <org>] [--subdomain <name>] [--lite]"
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
ZONE_ID="${SCL_CF_ZONE_ID:?SCL_CF_ZONE_ID required}"
CLEAN_CF_API_TOKEN="$(printf '%s' "${SCL_CF_API_TOKEN:?SCL_CF_API_TOKEN required}" | tr -d '\r\n' | sed -E 's/^[[:space:]"'"'"']+//; s/[[:space:]"'"'"']+$//; s/^[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+//')"
ORG_LABEL="${SCL_ORG:-}"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT
cp "${REPO_ROOT}/templates/fleet-dashboard/worker.mjs" "${STAGE_DIR}/worker.mjs"

node - "${STAGE_DIR}/wrangler.jsonc" "${SUBDOMAIN}" "${ACCOUNT_ID}" "${CLEAN_DOMAIN}" "${HOSTNAME}" "${ORG_LABEL}" << 'NODE_EOF'
const fs = require('node:fs');
const [outPath, name, accountId, domain, hostname, orgName] = process.argv.slice(2);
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
  routes: [
    { pattern: hostname, custom_domain: true },
  ],
  vars: {
    CF_ACCOUNT_ID: accountId,
    CF_DOMAIN: domain,
    ORG_NAME: orgName,
  },
};
fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
NODE_EOF

echo "[deploy-fleet-dashboard] Deploying Cloudflare Worker '${SUBDOMAIN}' to https://${HOSTNAME}..."
(cd "${STAGE_DIR}" && npx -y wrangler deploy --config "${STAGE_DIR}/wrangler.jsonc")

echo "[deploy-fleet-dashboard] Syncing encrypted Worker secrets in memory (never written to disk)..."
SECRETS_JSON="$(node - "${CLEAN_CF_API_TOKEN}" "${SCL_CF_ACCESS_CLIENT_ID:?SCL_CF_ACCESS_CLIENT_ID required}" "${SCL_CF_ACCESS_CLIENT_SECRET:?SCL_CF_ACCESS_CLIENT_SECRET required}" "${SCL_MCP_BASE_SECRET:-}" "${LITE_MODE}" << 'NODE_EOF'
const [cfToken, cid, csec, baseSecret, liteRaw] = process.argv.slice(2);
const payload = {
  CF_API_TOKEN: cfToken,
  CF_ACCESS_CLIENT_ID: cid,
  CF_ACCESS_CLIENT_SECRET: csec,
};
if (liteRaw !== '1' && baseSecret) {
  payload.MCP_BASE_SECRET = baseSecret;
}
process.stdout.write(JSON.stringify(payload));
NODE_EOF
)"

printf '%s' "${SECRETS_JSON}" | (cd "${STAGE_DIR}" && npx -y wrangler secret bulk --config "${STAGE_DIR}/wrangler.jsonc")
unset SECRETS_JSON CLEAN_CF_API_TOKEN

echo "[deploy-fleet-dashboard] Done! Fleet dashboard live at: https://${HOSTNAME}"
