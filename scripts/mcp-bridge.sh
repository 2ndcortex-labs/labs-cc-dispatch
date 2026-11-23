#!/usr/bin/env bash
# Stdio-to-SSE MCP bridge for Antigravity / Gemini CLI.
# Keeps secrets out of mcp_config.json by loading SCL_* at runtime (via Google
# Secret Manager or shell env) and deriving the per-project bearer token in memory.
#
# Usage: scripts/mcp-bridge.sh <project-slug> <tmux|files>
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

PROJECT_SLUG="${1:?Usage: mcp-bridge.sh [--org <org>] <project-slug> <tmux|files>}"
SERVICE="${2:?Usage: mcp-bridge.sh [--org <org>] <project-slug> <tmux|files>}"

case "${SERVICE}" in
  tmux|files) ;;
  *)
    echo "ERROR: Service must be 'tmux' or 'files', got: ${SERVICE}" >&2
    exit 2
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

SESSION_FILE="/tmp/cce-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
if [ -f "${SESSION_FILE}" ]; then
  # shellcheck disable=SC1090
  source "${SESSION_FILE}"
elif [ -z "${SCL_ORG:-}" ] && [ -f "/tmp/cce-session-${PROJECT_SLUG}.env" ]; then
  # shellcheck disable=SC1090
  source "/tmp/cce-session-${PROJECT_SLUG}.env"
fi

if [ -z "${WORKER_URL:-}" ]; then
  CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required (set in Google Secret Manager or shell env)}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
  WORKER_URL="https://${PROJECT_SLUG}.${CLEAN_DOMAIN}"
fi

if [ -z "${WORKER_TOKEN:-}" ]; then
  if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
    WORKER_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" "${PROJECT_SLUG}")"
  elif [ -n "${SCL_MCP_BEARER_TOKEN:-}" ]; then
    WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN}"
  else
    echo "ERROR: SCL_MCP_BASE_SECRET or SCL_MCP_BEARER_TOKEN required" >&2
    exit 1
  fi
fi

: "${SCL_CF_ACCESS_CLIENT_ID:?SCL_CF_ACCESS_CLIENT_ID required}"
: "${SCL_CF_ACCESS_CLIENT_SECRET:?SCL_CF_ACCESS_CLIENT_SECRET required}"

if ! command -v npx >/dev/null 2>&1; then
  echo "ERROR: npx (Node.js >=22) is required to run supergateway stdio bridge" >&2
  exit 1
fi

exec npx -y supergateway \
  --sse "${WORKER_URL}/${SERVICE}/sse" \
  --oauth2Bearer "${WORKER_TOKEN}" \
  --header "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID}" \
  --header "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET}"
