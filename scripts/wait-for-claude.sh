#!/usr/bin/env bash
# Deterministic event-driven waiter for Claude Code on an isolated Railway worker.
# Talks to gateway.mjs's authenticated /claude-state and /claude-state/wait endpoints
# (backed by Claude Code UserPromptSubmit / Stop / PermissionRequest / Notification hooks).
#
# Usage:
#   scripts/wait-for-claude.sh [--org <org>] <project-slug> --state
#   scripts/wait-for-claude.sh [--org <org>] <project-slug> [--after-seq <N>] [--max-wait <sec>]
#   scripts/wait-for-claude.sh [--org <org>] <project-slug> --wait-for-resume [--max-wait <sec>]
#
# Exit codes:
#   0   - State retrieved (--state), Claude reached idle / waiting_permission / waiting_input, OR resumed (--wait-for-resume)
#   42  - Human barge-in active (state: paused_by_human / orchestrationPaused: true) — stop sending prompts and wait for resume
#   124 - Timed out after --max-wait seconds (prints last known state JSON to stdout)
#   1   - Auth / network / configuration error
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

PROJECT_SLUG="${1:?Usage: wait-for-claude.sh [--org <org>] <project-slug> [--state | --wait-for-resume | --after-seq <N> --max-wait <sec>]}"
shift

STATE_ONLY=0
WAIT_FOR_RESUME=0
AFTER_SEQ=""
MAX_WAIT=300
POLL_SLICE=45

while [ $# -gt 0 ]; do
  case "$1" in
    --org)
      export SCL_ORG="${2:?Missing value for --org}"
      shift 2
      ;;
    --state)
      STATE_ONLY=1
      shift
      ;;
    --wait-for-resume)
      WAIT_FOR_RESUME=1
      shift
      ;;
    --after-seq)
      AFTER_SEQ="${2:?Missing value for --after-seq}"
      shift 2
      ;;
    --max-wait)
      MAX_WAIT="${2:?Missing value for --max-wait}"
      shift 2
      ;;
    --poll-slice)
      POLL_SLICE="${2:?Missing value for --poll-slice}"
      shift 2
      ;;
    *)
      echo "Usage: wait-for-claude.sh [--org <org>] <project-slug> [--state | --wait-for-resume | --after-seq <N> --max-wait <sec>]" >&2
      exit 2
      ;;
  esac
done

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

node - "${STATE_ONLY}" "${WAIT_FOR_RESUME}" "${AFTER_SEQ}" "${MAX_WAIT}" "${POLL_SLICE}" << 'NODE_EOF'
const [stateOnlyRaw, waitForResumeRaw, afterSeqRaw, maxWaitRaw, pollSliceRaw] = process.argv.slice(2);
const stateOnly = stateOnlyRaw === '1';
const waitForResume = waitForResumeRaw === '1';
const maxWaitSec = Math.max(1, Number.parseInt(maxWaitRaw || '300', 10) || 300);
const pollSliceSec = Math.min(Math.max(1, Number.parseInt(pollSliceRaw || '45', 10) || 45), 55);

const workerUrl = process.env.WORKER_URL;
const headers = {
  'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
  'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
  'Authorization': `Bearer ${process.env.WORKER_TOKEN}`,
};

async function fetchJson(url) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text}`);
  }
  return JSON.parse(text);
}

async function main() {
  if (stateOnly) {
    const st = await fetchJson(`${workerUrl}/claude-state`);
    console.log(JSON.stringify(st, null, 2));
    return;
  }

  let afterSeq = 0;
  if (!waitForResume) {
    if (afterSeqRaw !== '') {
      afterSeq = Number.parseInt(afterSeqRaw, 10) || 0;
    } else {
      const cur = await fetchJson(`${workerUrl}/claude-state`);
      afterSeq = Number(cur.seq || 0);
    }
  }

  const deadline = Date.now() + maxWaitSec * 1000;
  let lastState = { state: 'unknown', seq: afterSeq, timedOut: true };

  while (true) {
    const remainingSec = Math.ceil((deadline - Date.now()) / 1000);
    if (remainingSec <= 0) {
      console.log(JSON.stringify({ ...lastState, timedOut: true }, null, 2));
      process.exit(124);
    }

    const slice = Math.min(pollSliceSec, remainingSec);
    const url = waitForResume
      ? `${workerUrl}/claude-state/wait?mode=resume&timeout=${encodeURIComponent(slice)}`
      : `${workerUrl}/claude-state/wait?afterSeq=${encodeURIComponent(afterSeq)}&timeout=${encodeURIComponent(slice)}`;
    const res = await fetchJson(url);
    lastState = res;
    if (res.timedOut === false) {
      console.log(JSON.stringify(res, null, 2));
      if (!waitForResume && (res.state === 'paused_by_human' || res.orchestrationPaused === true)) {
        process.exit(42);
      }
      return;
    }
  }
}

main().catch((err) => {
  console.error(`[wait-for-claude] ERROR: ${err.message || err}`);
  process.exit(1);
});
NODE_EOF
