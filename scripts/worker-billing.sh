#!/usr/bin/env bash
# Inspect or switch the billing/auth mode of an isolated Railway Claude Code worker (rw-<slug>).
# Admin-only script (lives in labs-cc-dispatch; NOT synced to cc-chauf).
#
# Supported modes:
#   interactive    Persistent claude.ai OAuth (Remote Control enabled; restores parked .credentials.json)
#   anthropic-api  Direct Anthropic API key (pay-as-you-go; pulls SCL_ANTHROPIC_API_KEY from GSM; parks OAuth)
#   openrouter     OpenRouter Anthropic-compatible API (pulls SCL_OPENROUTER_API_KEY from GSM; parks OAuth)
#
# Usage:
#   ./scripts/worker-billing.sh [--org <org>] status <slug>
#   ./scripts/worker-billing.sh [--org <org>] set <slug> <interactive|anthropic-api|openrouter> [--model <model-id>] [--base-url <url>] [--no-wait]
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

CMD="${1:?Usage: worker-billing.sh [--org <org>] <status|set> <slug> ...}"
shift
if [ "${CMD}" = "-h" ] || [ "${CMD}" = "--help" ]; then
  echo "Usage: worker-billing.sh [--org <org>] <status|set> <slug> [interactive|anthropic-api|openrouter] [--model <id>] [--base-url <url>] [--no-wait]"
  exit 0
fi

SLUG="${1:?Missing <slug> argument}"
shift

if ! printf '%s' "${SLUG}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
  echo "ERROR: Invalid worker slug '${SLUG}'" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
WORKER_URL="https://${SLUG}.${CLEAN_DOMAIN}"
if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
  WORKER_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" "${SLUG}")"
else
  WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN:?SCL_MCP_BASE_SECRET or SCL_MCP_BEARER_TOKEN required}"
fi

show_live_status() {
  node - "${WORKER_URL}/orchestration/status" "${WORKER_TOKEN}" "${SLUG}" << 'NODE_EOF'
const [url, token, slug] = process.argv.slice(2);
const headers = {
  'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
  'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
  Authorization: `Bearer ${token}`,
};
fetch(url, { headers, signal: AbortSignal.timeout(10000) })
  .then(async (res) => {
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      console.error(`[worker-billing] HTTP ${res.status} from ${url}`);
      process.exit(1);
    }
    const b = data.billing || { mode: 'interactive', isApiBilled: false, providerHost: 'claude.ai', sessionCostUsd: null };
    console.log(JSON.stringify({
      worker: slug,
      billing: b,
      claudeActivity: data.claudeActivity || data.state || 'unknown',
      planMode: data.rationing?.planMode || 'normal',
    }, null, 2));
  })
  .catch((err) => {
    console.error(`[worker-billing] ERROR: ${err.message || err}`);
    process.exit(1);
  });
NODE_EOF
}

case "${CMD}" in
  status)
    show_live_status
    ;;

  set)
    MODE="${1:?Usage: worker-billing.sh set <slug> <interactive|anthropic-api|openrouter> [--model <id>] [--base-url <url>] [--no-wait]}"
    shift
    MODEL=""
    BASE_URL="https://openrouter.ai/api"
    WAIT_HEALTH=1
    while [ $# -gt 0 ]; do
      case "$1" in
        --model)    MODEL="${2:?Missing value for --model}"; shift 2 ;;
        --base-url) BASE_URL="${2:?Missing value for --base-url}"; shift 2 ;;
        --no-wait)  WAIT_HEALTH=0; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done

    export RAILWAY_API_TOKEN="${SCL_RAILWAY_API_TOKEN:?SCL_RAILWAY_API_TOKEN required to update Railway variables}"
    if ! command -v railway >/dev/null 2>&1; then
      echo "ERROR: railway CLI not found on PATH." >&2
      exit 1
    fi

    TMP_LINK="$(mktemp -d)"
    trap 'rm -rf "${TMP_LINK}"' EXIT
    (cd "${TMP_LINK}" && railway link --project "rw-${SLUG}" --service worker >/dev/null)

    delete_var_quiet() {
      (cd "${TMP_LINK}" && railway variable delete "$1" --service worker >/dev/null 2>&1 || true)
    }

    case "${MODE}" in
      interactive)
        echo "[worker-billing] Switching 'rw-${SLUG}' -> interactive (claude.ai OAuth, Remote Control enabled)..."
        delete_var_quiet "ANTHROPIC_API_KEY"
        delete_var_quiet "ANTHROPIC_BASE_URL"
        delete_var_quiet "ANTHROPIC_AUTH_TOKEN"
        delete_var_quiet "ANTHROPIC_DEFAULT_SONNET_MODEL"
        delete_var_quiet "ANTHROPIC_DEFAULT_OPUS_MODEL"
        delete_var_quiet "ANTHROPIC_DEFAULT_HAIKU_MODEL"
        delete_var_quiet "CLAUDE_CODE_OAUTH_TOKEN"
        ;;

      anthropic-api)
        API_KEY="${SCL_ANTHROPIC_API_KEY:-}"
        if [ -z "${API_KEY}" ]; then
          echo "ERROR: SCL_ANTHROPIC_API_KEY is not set (add to GSM 'cce-orchestrator-admin' or export it in your shell)." >&2
          exit 1
        fi
        echo "[worker-billing] Switching 'rw-${SLUG}' -> anthropic-api (pay-as-you-go; Remote Control disabled; consumer OAuth parked)..."
        delete_var_quiet "ANTHROPIC_BASE_URL"
        delete_var_quiet "ANTHROPIC_AUTH_TOKEN"
        delete_var_quiet "CLAUDE_CODE_OAUTH_TOKEN"
        if [ -n "${MODEL}" ]; then
          (cd "${TMP_LINK}" && railway variable set "ANTHROPIC_API_KEY=${API_KEY}" "ANTHROPIC_DEFAULT_SONNET_MODEL=${MODEL}" --service worker >/dev/null)
        else
          delete_var_quiet "ANTHROPIC_DEFAULT_SONNET_MODEL"
          (cd "${TMP_LINK}" && railway variable set "ANTHROPIC_API_KEY=${API_KEY}" --service worker >/dev/null)
        fi
        unset API_KEY
        ;;

      openrouter)
        OR_KEY="${SCL_OPENROUTER_API_KEY:-}"
        if [ -z "${OR_KEY}" ]; then
          echo "ERROR: SCL_OPENROUTER_API_KEY is not set (add to GSM 'cce-orchestrator-admin' or export it in your shell)." >&2
          exit 1
        fi
        echo "[worker-billing] Switching 'rw-${SLUG}' -> openrouter (${BASE_URL}; Remote Control disabled; consumer OAuth parked)..."
        delete_var_quiet "CLAUDE_CODE_OAUTH_TOKEN"
        if [ -n "${MODEL}" ]; then
          (cd "${TMP_LINK}" && railway variable set \
            "ANTHROPIC_BASE_URL=${BASE_URL}" \
            "ANTHROPIC_AUTH_TOKEN=${OR_KEY}" \
            "ANTHROPIC_API_KEY=" \
            "ANTHROPIC_DEFAULT_SONNET_MODEL=${MODEL}" \
            --service worker >/dev/null)
        else
          delete_var_quiet "ANTHROPIC_DEFAULT_SONNET_MODEL"
          (cd "${TMP_LINK}" && railway variable set \
            "ANTHROPIC_BASE_URL=${BASE_URL}" \
            "ANTHROPIC_AUTH_TOKEN=${OR_KEY}" \
            "ANTHROPIC_API_KEY=" \
            --service worker >/dev/null)
        fi
        unset OR_KEY
        ;;

      *)
        echo "ERROR: Unsupported billing mode '${MODE}'. Expected: interactive, anthropic-api, openrouter" >&2
        exit 2
        ;;
    esac

    echo "[worker-billing] Railway variables updated for 'rw-${SLUG}' (container will redeploy automatically)."
    if [ "${WAIT_HEALTH}" = "1" ]; then
      echo "[worker-billing] Waiting up to 90s for live billing mode '${MODE}' on ${WORKER_URL}..."
      for _ in $(seq 1 18); do
        sleep 5
        LIVE_MODE="$(node - "${WORKER_URL}/orchestration/status" "${WORKER_TOKEN}" << 'NODE_EOF' 2>/dev/null || true
const [url, token] = process.argv.slice(2);
fetch(url, {
  headers: {
    'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
    'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
    Authorization: `Bearer ${token}`,
  },
  signal: AbortSignal.timeout(5000),
}).then((r) => r.json()).then((d) => {
  if (d?.billing?.mode) process.stdout.write(String(d.billing.mode));
}).catch(() => {});
NODE_EOF
        )"
        if [ "${LIVE_MODE}" = "${MODE}" ] || { [ "${MODE}" = "openrouter" ] && [ "${LIVE_MODE}" = "custom-api" ]; }; then
          echo "[worker-billing] Verified live billing mode: ${LIVE_MODE}"
          show_live_status
          exit 0
        fi
      done
      echo "[worker-billing] Timed out waiting for redeploy; check live status with: ./scripts/worker-billing.sh status ${SLUG}" >&2
    fi
    ;;

  *)
    echo "ERROR: Unknown command '${CMD}'. Expected: status, set" >&2
    exit 2
    ;;
esac
