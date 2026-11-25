#!/usr/bin/env bash
# Pause orchestration on a worker to request Operator feedback on the Fleet Dashboard
# (https://cc-orchestrations.<domain>) and optionally wait until the Operator replies.
#
# Usage:
#   scripts/request-feedback.sh [--org <org>] <project-slug> "<question>" [--wait] [--max-wait <sec>]
#
# Exit codes:
#   0   - Feedback requested (without --wait) OR Operator replied (with --wait)
#   124 - Timed out waiting for Operator reply (--wait)
#   1   - Auth / network / error
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

PROJECT_SLUG="${1:?Usage: request-feedback.sh [--org <org>] <project-slug> \"<question>\" [--wait] [--max-wait <sec>]}"
shift

QUESTION=""
WAIT_REPLY=0
MAX_WAIT=600
POLL_SLICE=45

while [ $# -gt 0 ]; do
  case "$1" in
    --org)
      export SCL_ORG="${2:?Missing value for --org}"
      shift 2
      ;;
    --wait)
      WAIT_REPLY=1
      shift
      ;;
    --max-wait)
      MAX_WAIT="${2:?Missing value for --max-wait}"
      shift 2
      ;;
    --poll-slice)
      POLL_SLICE="${2:?Missing value for --poll-slice}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: request-feedback.sh [--org <org>] <project-slug> \"<question>\" [--wait] [--max-wait <sec>]"
      exit 0
      ;;
    -*)
      echo "ERROR: Unknown option: $1" >&2
      exit 2
      ;;
    *)
      if [ -z "${QUESTION}" ]; then
        QUESTION="$1"
        shift
      else
        echo "ERROR: Unexpected extra argument: $1" >&2
        exit 2
      fi
      ;;
  esac
done

if [ -z "${QUESTION}" ]; then
  echo "ERROR: Question text is required." >&2
  exit 2
fi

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
  CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
  WORKER_URL="https://${PROJECT_SLUG}.${CLEAN_DOMAIN}"
fi

if [ -z "${WORKER_TOKEN:-}" ]; then
  if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
    WORKER_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" "${PROJECT_SLUG}")"
  else
    WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN:?SCL_MCP_BEARER_TOKEN or SCL_MCP_BASE_SECRET required}"
  fi
fi

export WORKER_URL WORKER_TOKEN

node - "${QUESTION}" "${WAIT_REPLY}" "${MAX_WAIT}" "${POLL_SLICE}" << 'NODE_EOF'
const [question, waitRaw, maxWaitRaw, pollSliceRaw] = process.argv.slice(2);
const waitReply = waitRaw === '1';
const maxWaitSec = Math.max(1, Number.parseInt(maxWaitRaw || '600', 10) || 600);
const pollSliceSec = Math.min(Math.max(1, Number.parseInt(pollSliceRaw || '45', 10) || 45), 55);

const workerUrl = process.env.WORKER_URL;
const headers = {
  'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
  'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
  Authorization: `Bearer ${process.env.WORKER_TOKEN}`,
  'Content-Type': 'application/json',
};

const orchName = process.env.SCL_ORCHESTRATOR_NAME
  || (process.env.CODEX_CI || process.env.CODEX_THREAD_ID ? 'Codex' : 'AG');
const orchModel = process.env.SCL_ORCHESTRATOR_MODEL || '';
const orchEffort = process.env.SCL_ORCHESTRATOR_EFFORT || '';

async function fetchJson(url, init = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text}`);
  }
  return JSON.parse(text);
}

async function main() {
  const reqRes = await fetchJson(`${workerUrl}/orchestration/request-feedback`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      question,
      requestedBy: orchName,
      orchestratorName: orchName,
      orchestratorModel: orchModel,
      orchestratorEffort: orchEffort,
    }),
  });

  if (!waitReply) {
    console.log(JSON.stringify(reqRes, null, 2));
    return;
  }

  const deadline = Date.now() + maxWaitSec * 1000;
  let lastState = { ...reqRes, timedOut: true };

  while (true) {
    const remainingSec = Math.ceil((deadline - Date.now()) / 1000);
    if (remainingSec <= 0) {
      console.log(JSON.stringify({ ...lastState, timedOut: true }, null, 2));
      process.exit(124);
    }

    const slice = Math.min(pollSliceSec, remainingSec);
    const waitRes = await fetchJson(`${workerUrl}/claude-state/wait?mode=feedback&timeout=${encodeURIComponent(slice)}`, {
      headers,
    });
    lastState = waitRes;
    if (waitRes.timedOut === false) {
      console.log(JSON.stringify(waitRes, null, 2));
      return;
    }
  }
}

main().catch((err) => {
  console.error(`[request-feedback] ERROR: ${err.message || err}`);
  process.exit(1);
});
NODE_EOF
