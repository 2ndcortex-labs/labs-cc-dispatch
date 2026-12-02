#!/usr/bin/env bash
# Discover all provisioned CC Railway crews, their live status, and Dispatch orderbook counts
# via the CC Dispatch API (https://cc-dispatch.<SCL_CF_DOMAIN>/api/fleet).
#
# Usage:
#   ./scripts/roster-discover.sh [--roster <roster>] [--json]
set -euo pipefail

JSON_MODE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --roster|--fleet|--org)
      export SCL_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --json)
      JSON_MODE=1
      shift
      ;;
    -h|--help)
      echo "Usage: roster-discover.sh [--roster <roster>] [--json]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
HUB_URL="${SCL_DISPATCH_URL:-${SCL_ORDERBOOK_URL:-https://cc-dispatch.${CLEAN_DOMAIN}}}"

ADMIN_BEARER=""
if [ -n "${SCL_ORDERBOOK_INGEST_TOKEN:-}" ]; then
  ADMIN_BEARER="${SCL_ORDERBOOK_INGEST_TOKEN}"
elif [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
  ADMIN_BEARER="$("${SCRIPT_DIR}/derive-token.sh" "orderbook-admin")"
fi

node - "${HUB_URL}/api/fleet" "${ADMIN_BEARER}" "${JSON_MODE}" << 'NODE_EOF'
const [url, bearer, jsonFlag] = process.argv.slice(2);
const headers = {
  Accept: 'application/json',
  'X-Requested-With': 'fetch',
};
if (process.env.SCL_CF_ACCESS_CLIENT_ID) {
  headers['CF-Access-Client-Id'] = process.env.SCL_CF_ACCESS_CLIENT_ID;
}
if (process.env.SCL_CF_ACCESS_CLIENT_SECRET) {
  headers['CF-Access-Client-Secret'] = process.env.SCL_CF_ACCESS_CLIENT_SECRET;
}
if (bearer) {
  headers.Authorization = `Bearer ${bearer}`;
}

fetch(url, { headers, signal: AbortSignal.timeout(12000) })
  .then(async (res) => {
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: false, raw: text }; }
    if (!res.ok || !data.ok) {
      console.error(`[roster-discover] HTTP ${res.status}: ${data.error || text.slice(0, 200)}`);
      process.exit(1);
    }
    if (jsonFlag === '1') {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const workers = Array.isArray(data.workers) ? data.workers : [];
    const docsRepo = data.superDocsRepo || data.chaufDocsRepo || data.orcaDocsRepo || '';
    console.log(`Dispatch (${data.roster || data.org || 'default'} · ${data.domain || ''}) — ${data.onlineCount || 0}/${data.totalCount || workers.length} online` +
      (docsRepo ? ` · Docs: https://github.com/${docsRepo}` : ''));
    if (!workers.length) {
      console.log('  (no cc-* / rw-* crews discovered)');
      return;
    }
    for (const w of workers) {
      const state = !w.online
        ? 'offline'
        : (w.orchestrationPaused
            ? `super-paused`
            : (w.operatorFeedback?.waiting
                ? 'waiting_operator'
                : (w.claudeActivity || 'idle')));
      const ob = w.orderbook || {};
      const bilMode = w.billing?.mode || 'interactive';
      const bilTag = bilMode === 'openrouter' ? 'OR' : (bilMode === 'anthropic-api' ? 'API' : (bilMode === 'custom-api' ? 'GW' : 'Sub'));
      const activeStr = ob.activeOrder ? `${ob.activeOrder.id}:${ob.activeOrder.title.slice(0, 36)}` : 'none';
      const queuedStr = `${Number(ob.queuedCount || 0)} queued`;
      console.log(`  - ${w.slug} | ${state} | ${bilTag} | ${w.rationing?.priority ?? 'P2'} | order=${activeStr} (${queuedStr}) | ${w.urls?.terminal || ''}`);
    }
  })
  .catch((err) => {
    console.error(`[roster-discover] ERROR: ${err.message || err}`);
    process.exit(1);
  });
NODE_EOF
