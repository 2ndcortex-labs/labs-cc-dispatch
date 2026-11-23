#!/usr/bin/env bash
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

PROJECT_SLUG="${1:?Usage: derive-token.sh [--org <org>] <project-slug>}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

: "${SCL_MCP_BASE_SECRET:?SCL_MCP_BASE_SECRET environment variable must be set (Google Secret Manager or shell env)}"

printf "%s" "${PROJECT_SLUG}" | openssl dgst -sha256 -hmac "${SCL_MCP_BASE_SECRET}" | awk '{print $NF}'
