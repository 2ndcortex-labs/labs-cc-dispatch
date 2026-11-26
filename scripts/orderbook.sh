#!/usr/bin/env bash
# CLI helper for the CC Orchestrations D1 Orderbook & Progress Feed
# hosted at https://cc-orchestrations.<SCL_CF_DOMAIN>.
#
# Usage:
#   orderbook.sh [--org <org>] create <worker-slug> "<title>" [--priority 0..3] [--payload '<json>'] [--ref <external-ref>]
#   orderbook.sh [--org <org>] list [<worker-slug>] [--status queued|claimed|in_progress|completed|failed|cancelled|all] [--limit 50]
#   orderbook.sh [--org <org>] claim <worker-slug> [--by <actor>]
#   orderbook.sh [--org <org>] update <worker-slug> <order-id> --status <status> [--summary "..."] [--result '<json>'] [--priority 0..3]
#   orderbook.sh [--org <org>] complete <worker-slug> <order-id> "<summary>" [--result '<json>']
#   orderbook.sh [--org <org>] fail <worker-slug> <order-id> "<summary>" [--result '<json>']
#   orderbook.sh [--org <org>] progress <worker-slug> "<summary>" [--order <id>] [--phase <phase>] [--percent 0..100] [--details '<json>'] [--author <name>]
#   orderbook.sh [--org <org>] feed [<worker-slug>] [--order <id>] [--phase <phase>] [--since <iso>] [--limit 50]
#   orderbook.sh [--org <org>] ingest-token
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

CMD="${1:?Usage: orderbook.sh [--org <org>] <create|list|claim|update|complete|fail|progress|feed|ingest-token> ...}"
shift

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
HUB_URL="${SCL_ORDERBOOK_URL:-https://cc-orchestrations.${CLEAN_DOMAIN}}"

derive_token() {
  local key="$1"
  if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
    "${SCRIPT_DIR}/derive-token.sh" "${key}"
  elif [ "${key}" = "orderbook-admin" ] && [ -n "${SCL_ORDERBOOK_INGEST_TOKEN:-}" ]; then
    printf '%s' "${SCL_ORDERBOOK_INGEST_TOKEN}"
  elif [ -n "${SCL_MCP_BEARER_TOKEN:-}" ]; then
    printf '%s' "${SCL_MCP_BEARER_TOKEN}"
  else
    echo "ERROR: Missing SCL_MCP_BASE_SECRET / SCL_ORDERBOOK_INGEST_TOKEN / SCL_MCP_BEARER_TOKEN" >&2
    exit 1
  fi
}

if [ "${CMD}" = "ingest-token" ]; then
  if [ -n "${SCL_ORDERBOOK_INGEST_TOKEN:-}" ]; then
    printf '%s\n' "${SCL_ORDERBOOK_INGEST_TOKEN}"
  else
    derive_token "orderbook-admin"
    printf '\n'
  fi
  exit 0
fi

export HUB_URL

DEFAULT_TOOL="AG"
if [ -n "${CODEX_CI:-}${CODEX_THREAD_ID:-}${CODEX_HOME:-}" ]; then
  DEFAULT_TOOL="Codex"
fi
SHORT_HOST="$(hostname -s 2>/dev/null || hostname 2>/dev/null || true)"
SHORT_HOST="${SHORT_HOST%.local}"
DEFAULT_ACTOR="${SCL_ORCHESTRATOR_NAME:-${DEFAULT_TOOL}${SHORT_HOST:+ · ${SHORT_HOST}}}"

call_api() {
  local method="$1"
  local path="$2"
  local bearer="$3"
  local body="${4-}"

  node - "${method}" "${HUB_URL}${path}" "${bearer}" "${body}" << 'NODE_EOF'
const [method, url, bearer, rawBody] = process.argv.slice(2);
const headers = {
  'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
  'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
  Authorization: `Bearer ${bearer}`,
};
const init = { method, headers };
if (rawBody) {
  headers['Content-Type'] = 'application/json';
  init.body = rawBody;
}
fetch(url, init)
  .then(async (res) => {
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    console.log(JSON.stringify(parsed, null, 2));
    if (!res.ok) process.exit(1);
  })
  .catch((err) => {
    console.error(`[orderbook] ERROR: ${err.message || err}`);
    process.exit(1);
  });
NODE_EOF
}

case "${CMD}" in
  create)
    SLUG="${1:?Usage: orderbook.sh create <worker-slug> \"<title>\" [--priority 0..3] [--payload '<json>'] [--ref <ref>]}"
    TITLE="${2:?Missing title}"
    shift 2
    PRIORITY="2"
    PAYLOAD="{}"
    EXT_REF=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --priority) PRIORITY="$2"; shift 2 ;;
        --payload)  PAYLOAD="$2"; shift 2 ;;
        --ref)      EXT_REF="$2"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    BODY="$(node -e 'console.log(JSON.stringify({worker_slug:process.argv[1],title:process.argv[2],priority:Number(process.argv[3]),payload:JSON.parse(process.argv[4]),external_ref:process.argv[5]}))' "${SLUG}" "${TITLE}" "${PRIORITY}" "${PAYLOAD}" "${EXT_REF}")"
    TOKEN="$(derive_token "orderbook-admin")"
    call_api "POST" "/api/orders" "${TOKEN}" "${BODY}"
    ;;

  list)
    SLUG=""
    STATUS=""
    LIMIT="50"
    if [ $# -gt 0 ] && [[ "$1" != --* ]]; then
      SLUG="$1"
      shift
    fi
    while [ $# -gt 0 ]; do
      case "$1" in
        --status) STATUS="$2"; shift 2 ;;
        --limit)  LIMIT="$2"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    if [ -n "${SLUG}" ]; then
      TOKEN="$(derive_token "${SLUG}")"
      QS="limit=${LIMIT}"
      [ -n "${STATUS}" ] && QS="${QS}&status=${STATUS}"
      call_api "GET" "/api/workers/${SLUG}/orders?${QS}" "${TOKEN}"
    else
      TOKEN="$(derive_token "orderbook-admin")"
      QS="limit=${LIMIT}"
      [ -n "${STATUS}" ] && QS="${QS}&status=${STATUS}"
      call_api "GET" "/api/orders?${QS}" "${TOKEN}"
    fi
    ;;

  claim)
    SLUG="${1:?Usage: orderbook.sh claim <worker-slug> [--by <actor>]}"
    shift
    BY="${DEFAULT_ACTOR}"
    while [ $# -gt 0 ]; do
      case "$1" in
        --by) BY="$2"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    BODY="$(node -e 'console.log(JSON.stringify({claimed_by:process.argv[1]}))' "${BY}")"
    TOKEN="$(derive_token "${SLUG}")"
    call_api "POST" "/api/workers/${SLUG}/orders/claim" "${TOKEN}" "${BODY}"
    ;;

  update)
    SLUG="${1:?Usage: orderbook.sh update <worker-slug> <order-id> --status <status> [--summary ...] [--result '<json>']}"
    ORDER_ID="${2:?Missing order-id}"
    shift 2
    STATUS=""
    SUMMARY=""
    RESULT=""
    PRIORITY=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --status)   STATUS="$2"; shift 2 ;;
        --summary)  SUMMARY="$2"; shift 2 ;;
        --result)   RESULT="$2"; shift 2 ;;
        --priority) PRIORITY="$2"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    BODY="$(node -e '
      const out = {};
      if (process.argv[1]) out.status = process.argv[1];
      if (process.argv[2]) out.result_summary = process.argv[2];
      if (process.argv[3]) out.result = JSON.parse(process.argv[3]);
      if (process.argv[4]) out.priority = Number(process.argv[4]);
      console.log(JSON.stringify(out));
    ' "${STATUS}" "${SUMMARY}" "${RESULT}" "${PRIORITY}")"
    TOKEN="$(derive_token "${SLUG}")"
    call_api "PATCH" "/api/workers/${SLUG}/orders/${ORDER_ID}" "${TOKEN}" "${BODY}"
    ;;

  complete|fail)
    SLUG="${1:?Usage: orderbook.sh ${CMD} <worker-slug> <order-id> \"<summary>\" [--result '<json>']}"
    ORDER_ID="${2:?Missing order-id}"
    SUMMARY="${3:?Missing summary}"
    shift 3
    RESULT="{}"
    while [ $# -gt 0 ]; do
      case "$1" in
        --result) RESULT="$2"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    TARGET_STATUS="completed"
    [ "${CMD}" = "fail" ] && TARGET_STATUS="failed"
    BODY="$(node -e 'console.log(JSON.stringify({status:process.argv[1],result_summary:process.argv[2],result:JSON.parse(process.argv[3])}))' "${TARGET_STATUS}" "${SUMMARY}" "${RESULT}")"
    TOKEN="$(derive_token "${SLUG}")"
    call_api "PATCH" "/api/workers/${SLUG}/orders/${ORDER_ID}" "${TOKEN}" "${BODY}"
    ;;

  progress)
    SLUG="${1:?Usage: orderbook.sh progress <worker-slug> \"<summary>\" [--order <id>] [--phase <phase>] [--percent 0..100] [--details '<json>'] [--author <name>]}"
    SUMMARY="${2:?Missing summary}"
    shift 2
    ORDER_ID="${SCL_ACTIVE_ORDER_ID:-}"
    PHASE="progress"
    PERCENT=""
    DETAILS="{}"
    AUTHOR="${DEFAULT_ACTOR}"
    while [ $# -gt 0 ]; do
      case "$1" in
        --order)   ORDER_ID="$2"; shift 2 ;;
        --phase)   PHASE="$2"; shift 2 ;;
        --percent) PERCENT="$2"; shift 2 ;;
        --details) DETAILS="$2"; shift 2 ;;
        --author)  AUTHOR="$2"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    BODY="$(node -e '
      const out = { summary: process.argv[1], order_id: process.argv[2], phase: process.argv[3], details: JSON.parse(process.argv[5]), author: process.argv[6] };
      if (process.argv[4] !== "") out.percent = Number(process.argv[4]);
      console.log(JSON.stringify(out));
    ' "${SUMMARY}" "${ORDER_ID}" "${PHASE}" "${PERCENT}" "${DETAILS}" "${AUTHOR}")"
    TOKEN="$(derive_token "${SLUG}")"
    call_api "POST" "/api/workers/${SLUG}/progress" "${TOKEN}" "${BODY}"
    ;;

  feed)
    SLUG=""
    ORDER_ID=""
    PHASE=""
    SINCE=""
    LIMIT="50"
    if [ $# -gt 0 ] && [[ "$1" != --* ]]; then
      SLUG="$1"
      shift
    fi
    while [ $# -gt 0 ]; do
      case "$1" in
        --order) ORDER_ID="$2"; shift 2 ;;
        --phase) PHASE="$2"; shift 2 ;;
        --since) SINCE="$2"; shift 2 ;;
        --limit) LIMIT="$2"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    QS="$(node -e '
      const q = new URLSearchParams({ limit: process.argv[1] });
      if (process.argv[2]) q.set("order_id", process.argv[2]);
      if (process.argv[3]) q.set("phase", process.argv[3]);
      if (process.argv[4]) q.set("since", process.argv[4]);
      process.stdout.write(q.toString());
    ' "${LIMIT}" "${ORDER_ID}" "${PHASE}" "${SINCE}")"
    if [ -n "${SLUG}" ]; then
      TOKEN="$(derive_token "${SLUG}")"
      call_api "GET" "/api/workers/${SLUG}/progress?${QS}" "${TOKEN}"
    else
      TOKEN="$(derive_token "orderbook-admin")"
      call_api "GET" "/api/progress?${QS}" "${TOKEN}"
    fi
    ;;

  *)
    echo "ERROR: Unknown command '${CMD}'. Expected: create, list, claim, update, complete, fail, progress, feed, ingest-token" >&2
    exit 2
    ;;
esac
