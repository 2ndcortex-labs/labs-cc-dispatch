#!/usr/bin/env bash
set -euo pipefail

echo "1. Checking Node.js runtime version (>=22 required)..."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "ERROR: Node.js >=22 required, found $(node -v)" >&2
  exit 1
fi

echo "2. Checking executable bits on repository scripts..."
for script in \
  scripts/cce-init.sh \
  scripts/load-env.sh \
  scripts/install-railway-cli.sh \
  scripts/derive-token.sh \
  scripts/provision-cf-tunnel.sh \
  scripts/mcp-call.sh \
  scripts/mcp-bridge.sh \
  scripts/mcp-config.sh \
  scripts/validate.sh \
  templates/railway-worker/entrypoint.sh; do
  if [ ! -x "${script}" ]; then
    echo "ERROR: ${script} is not executable. Run: chmod +x ${script} && git update-index --chmod=+x ${script}" >&2
    exit 1
  fi
done

echo "3. Checking Bash syntax..."
bash -n \
  scripts/cce-init.sh \
  scripts/load-env.sh \
  scripts/install-railway-cli.sh \
  scripts/derive-token.sh \
  scripts/provision-cf-tunnel.sh \
  scripts/mcp-call.sh \
  scripts/mcp-bridge.sh \
  scripts/mcp-config.sh \
  scripts/validate.sh \
  templates/railway-worker/entrypoint.sh

echo "4. Checking Node.js syntax on gateway.mjs..."
node --check templates/railway-worker/gateway.mjs

echo "5. Running gateway.mjs unit & routing smoke tests..."
node --input-type=module << 'NODE_EOF'
import http from 'node:http';
import assert from 'node:assert/strict';

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.TMUX_MCP_PORT = '18001';
process.env.TTYD_PORT = '17681';

const { server, resolveTarget } = await import('./templates/railway-worker/gateway.mjs');

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ proxiedPath: req.url }));
});

await new Promise((r) => upstream.listen(18001, '127.0.0.1', r));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  const healthRes = await fetch(`${base}/health`);
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.status, 'ok');

  const unauthRes = await fetch(`${base}/tmux/sse`);
  assert.equal(unauthRes.status, 401);

  const authRes = await fetch(`${base}/tmux/sse`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(authRes.status, 200);
  const body = await authRes.json();
  assert.equal(body.proxiedPath, '/tmux/sse');

  const msgRes = await fetch(`${base}/tmux/message?sessionId=test123`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(msgRes.status, 200);
  const msgBody = await msgRes.json();
  assert.equal(msgBody.proxiedPath, '/tmux/message?sessionId=test123');

  assert.deepEqual(resolveTarget('/files/sse'), { port: 8002, path: '/files/sse' });
  assert.deepEqual(resolveTarget('/files/message?sessionId=abc'), { port: 8002, path: '/files/message?sessionId=abc' });
  assert.deepEqual(resolveTarget('/terminal'), { port: 17681, path: '/terminal' });
  assert.equal(resolveTarget('/tmuxfoo'), null);

  const notFoundRes = await fetch(`${base}/unknown`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(notFoundRes.status, 404);

  console.log('All gateway smoke tests passed!');
} finally {
  server.close();
  upstream.close();
}
NODE_EOF

echo "6. Testing deterministic token derivation..."
TEST_OUT="$(SCL_MCP_BASE_SECRET="unit-test-secret" ./scripts/derive-token.sh "sample-slug")"
if [ "${#TEST_OUT}" -ne 64 ]; then
  echo "ERROR: Expected 64-char hex token from derive-token.sh, got: ${TEST_OUT}" >&2
  exit 1
fi

echo "7. Testing shared env loader (safe dotenv parsing & precedence)..."
TMP_ENV_FILE="$(mktemp)"
trap 'rm -f "${TMP_ENV_FILE}" "${TMP_MCP_CFG:-}"' EXIT
cat << 'ENV_EOF' > "${TMP_ENV_FILE}"
# Comment line
SCL_TEST_PLAIN=hello-world
export SCL_TEST_QUOTED="quoted value"
SCL_TEST_OVERRIDE=from-file
ENV_EOF
LOAD_OUT="$(
  SCL_GCP_PROJECT="" SCL_USE_GSM=0 SCL_ENV_FILE="${TMP_ENV_FILE}" SCL_TEST_OVERRIDE="from-shell" \
    bash -c 'source ./scripts/load-env.sh && printf "%s|%s|%s|%s\n" "${SCL_TEST_PLAIN}" "${SCL_TEST_QUOTED}" "${SCL_TEST_OVERRIDE}" "${SCL_ENV_SOURCE}"'
)"
if [ "${LOAD_OUT}" != "hello-world|quoted value|from-shell|dotenv:${TMP_ENV_FILE}" ]; then
  echo "ERROR: Unexpected load-env.sh output: ${LOAD_OUT}" >&2
  exit 1
fi

echo "8. Testing Antigravity / Gemini CLI zero-secret MCP config generator..."
TMP_MCP_CFG="$(mktemp)"
rm -f "${TMP_MCP_CFG}"
SCL_GCP_PROJECT="unit-test-proj" ./scripts/mcp-config.sh "demo-app" --write "${TMP_MCP_CFG}" >/dev/null
python3 - "${TMP_MCP_CFG}" << 'PY_EOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    cfg = json.load(fh)
servers = cfg["mcpServers"]
assert "rw-demo-app-tmux" in servers
assert "rw-demo-app-files" in servers
assert servers["rw-demo-app-tmux"]["args"] == ["demo-app", "tmux"]
assert servers["rw-demo-app-files"]["args"] == ["demo-app", "files"]
assert servers["rw-demo-app-tmux"]["env"]["SCL_GCP_PROJECT"] == "unit-test-proj"
raw = json.dumps(cfg)
assert "Bearer" not in raw and "SECRET" not in raw
PY_EOF

echo "VALIDATION PASSED SUCCESSFULLY."
