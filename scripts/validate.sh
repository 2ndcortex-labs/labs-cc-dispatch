#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "1. Checking Node.js runtime version (>=22 required)..."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "ERROR: Node.js >=22 required, found $(node -v)" >&2
  exit 1
fi

echo "2. Checking executable bits on repository scripts..."
for script in \
  scripts/cc-init.sh \
  scripts/load-env.sh \
  scripts/org-profile.sh \
  scripts/org-setup-gsm.sh \
  scripts/install-railway-cli.sh \
  scripts/derive-token.sh \
  scripts/provision-cf-tunnel.sh \
  scripts/mcp-call.sh \
  scripts/mcp-bridge.sh \
  scripts/mcp-config.sh \
  scripts/wait-for-claude.sh \
  scripts/send-and-wait.sh \
  scripts/request-feedback.sh \
  scripts/dispatch.sh \
  scripts/super-docs.sh \
  scripts/crew-secrets.sh \
  scripts/project-factory.sh \
  scripts/super-preflight.sh \
  scripts/roster-discover.sh \
  scripts/sync-cc-super.sh \
  scripts/crew-billing.sh \
  scripts/deploy-dispatch.sh \
  scripts/validate.sh \
  templates/railway-worker/entrypoint.sh \
  templates/railway-worker/cc-launch \
  templates/railway-worker/claude-hook.mjs \
  templates/railway-worker/claude-statusline.mjs; do
  if [ ! -x "${script}" ]; then
    echo "ERROR: ${script} is not executable. Run: chmod +x ${script} && git update-index --chmod=+x ${script}" >&2
    exit 1
  fi
done

echo "3. Checking Bash syntax..."
bash -n \
  scripts/cc-init.sh \
  scripts/load-env.sh \
  scripts/org-profile.sh \
  scripts/org-setup-gsm.sh \
  scripts/install-railway-cli.sh \
  scripts/derive-token.sh \
  scripts/provision-cf-tunnel.sh \
  scripts/mcp-call.sh \
  scripts/mcp-bridge.sh \
  scripts/mcp-config.sh \
  scripts/wait-for-claude.sh \
  scripts/send-and-wait.sh \
  scripts/request-feedback.sh \
  scripts/dispatch.sh \
  scripts/super-docs.sh \
  scripts/crew-secrets.sh \
  scripts/project-factory.sh \
  scripts/super-preflight.sh \
  scripts/roster-discover.sh \
  scripts/sync-cc-super.sh \
  scripts/crew-billing.sh \
  scripts/deploy-dispatch.sh \
  scripts/validate.sh \
  templates/railway-worker/entrypoint.sh \
  templates/railway-worker/cc-launch

echo "4. Checking Node.js syntax on orchestration-control.mjs, gateway.mjs, claude-hook.mjs, fleet-dashboard/worker.mjs, and gsm-fetch.mjs..."
node --check templates/railway-worker/orchestration-control.mjs
node --check templates/railway-worker/preview-server.mjs
node --check templates/railway-worker/crew-secrets.mjs
node --check templates/railway-worker/gateway.mjs
node --check templates/railway-worker/claude-hook.mjs
node --check templates/railway-worker/claude-statusline.mjs
node --check templates/fleet-dashboard/orderbook.mjs
node --check templates/fleet-dashboard/railway.mjs
node --check templates/fleet-dashboard/docs.mjs
node --check templates/fleet-dashboard/worker.mjs
node --check scripts/gsm-fetch.mjs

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
  SCL_ENV_SOURCE="" SCL_GCP_PROJECT="" SCL_USE_GSM=0 SCL_ENV_FILE="${TMP_ENV_FILE}" SCL_TEST_OVERRIDE="from-shell" \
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

echo "9. Testing gsm-fetch.mjs offline JWT signing and payload decoding..."
node --input-type=module << 'NODE_EOF'
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { loadServiceAccount, createSignedJwt, decodeSecretPayload } from './scripts/gsm-fetch.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const saObj = {
  project_id: 'demo-gcp-proj',
  client_email: 'orchestrator-ro@demo-gcp-proj.iam.gserviceaccount.com',
  private_key: privateKey,
};
const b64 = Buffer.from(JSON.stringify(saObj), 'utf8').toString('base64');
const loaded = loadServiceAccount({ SCL_GCP_SA_KEY_B64: b64 });
assert.equal(loaded.project_id, 'demo-gcp-proj');
assert.equal(loaded.client_email, saObj.client_email);

const jwt = createSignedJwt(loaded, 1700000000);
const [hdrB64, payB64, sigB64] = jwt.split('.');
const verifier = crypto.createVerify('RSA-SHA256');
verifier.update(`${hdrB64}.${payB64}`);
verifier.end();
assert.equal(verifier.verify(publicKey, Buffer.from(sigB64, 'base64url')), true);

const claims = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
assert.equal(claims.iss, saObj.client_email);
assert.equal(claims.exp, 1700003600);

const decoded = decodeSecretPayload({
  payload: { data: Buffer.from('SCL_CF_DOMAIN=mytunnels.fyi\n', 'utf8').toString('base64') },
});
assert.equal(decoded, 'SCL_CF_DOMAIN=mytunnels.fyi\n');
console.log('gsm-fetch.mjs unit tests passed!');
NODE_EOF

echo "10. Testing multi-org profile isolation (separate Secret Managers & non-colliding MCP entries)..."
TMP_ORGS_DIR="$(mktemp -d)"
TMP_MOCK_BIN="$(mktemp -d)"
TMP_MULTI_MCP="$(mktemp)"
rm -f "${TMP_MULTI_MCP}"
trap 'rm -f "${TMP_ENV_FILE:-}" "${TMP_MCP_CFG:-}" "${TMP_MULTI_MCP:-}"; rm -rf "${TMP_ORGS_DIR:-}" "${TMP_MOCK_BIN:-}"' EXIT

cat << 'GCLOUD_MOCK' > "${TMP_MOCK_BIN}/gcloud"
#!/bin/sh
proj=""; sec=""
for arg in "$@"; do
  case "$arg" in
    --project=*) proj="${arg#--project=}" ;;
    --secret=*)  sec="${arg#--secret=}" ;;
  esac
done
if [ "${sec}" = "cce-orchestrator-shared" ]; then
  printf 'SCL_CF_DOMAIN=%s.example.com\nSCL_CF_ACCESS_CLIENT_ID=cid-%s\nSCL_CF_ACCESS_CLIENT_SECRET=csec-%s\n' "${proj}" "${CLOUDSDK_ACTIVE_CONFIG_NAME:-default}" "${proj}"
  exit 0
fi
exit 1
GCLOUD_MOCK
chmod +x "${TMP_MOCK_BIN}/gcloud"

SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/org-profile.sh init acme --gcp-project acme-gcp --gcloud-config cfg-acme >/dev/null
SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/org-profile.sh init beta --gcp-project beta-gcp --gcloud-config cfg-beta >/dev/null

ORG_LIST="$(SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/org-profile.sh list | tr '\n' ',')"
if [ "${ORG_LIST}" != "acme,beta," ]; then
  echo "ERROR: Unexpected org-profile list: ${ORG_LIST}" >&2
  exit 1
fi

ACME_OUT="$(
  PATH="${TMP_MOCK_BIN}:${PATH}" SCL_ORGS_DIR="${TMP_ORGS_DIR}" SCL_ORG="acme" SCL_ENV_SOURCE="" SCL_GCP_PROJECT="" SCL_CF_DOMAIN="" SCL_CF_ACCESS_CLIENT_ID="" \
    bash -c 'source ./scripts/load-env.sh && printf "%s|%s|%s\n" "${SCL_CF_DOMAIN}" "${SCL_CF_ACCESS_CLIENT_ID}" "${SCL_ENV_SOURCE}"'
)"
BETA_OUT="$(
  PATH="${TMP_MOCK_BIN}:${PATH}" SCL_ORGS_DIR="${TMP_ORGS_DIR}" SCL_ORG="beta" SCL_ENV_SOURCE="" SCL_GCP_PROJECT="" SCL_CF_DOMAIN="" SCL_CF_ACCESS_CLIENT_ID="" \
    bash -c 'source ./scripts/load-env.sh && printf "%s|%s|%s\n" "${SCL_CF_DOMAIN}" "${SCL_CF_ACCESS_CLIENT_ID}" "${SCL_ENV_SOURCE}"'
)"
if [ "${ACME_OUT}" != "acme-gcp.example.com|cid-cfg-acme|org:acme/gcp-secret-manager:acme-gcp" ]; then
  echo "ERROR: Unexpected acme org load output: ${ACME_OUT}" >&2
  exit 1
fi
if [ "${BETA_OUT}" != "beta-gcp.example.com|cid-cfg-beta|org:beta/gcp-secret-manager:beta-gcp" ]; then
  echo "ERROR: Unexpected beta org load output: ${BETA_OUT}" >&2
  exit 1
fi

SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/mcp-config.sh --org acme billing --write "${TMP_MULTI_MCP}" >/dev/null
SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/mcp-config.sh --org beta billing --write "${TMP_MULTI_MCP}" >/dev/null
python3 - "${TMP_MULTI_MCP}" << 'PY_EOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    servers = json.load(fh)["mcpServers"]
assert "rw-acme-billing-tmux" in servers and "rw-acme-billing-files" in servers
assert "rw-beta-billing-tmux" in servers and "rw-beta-billing-files" in servers
assert servers["rw-acme-billing-tmux"]["args"] == ["--org", "acme", "billing", "tmux"]
assert servers["rw-beta-billing-tmux"]["args"] == ["--org", "beta", "billing", "tmux"]
assert servers["rw-acme-billing-tmux"]["env"]["SCL_ORG"] == "acme"
assert servers["rw-beta-billing-tmux"]["env"]["SCL_ORG"] == "beta"
PY_EOF

echo "11. Testing Claude Code hook handler (claude-hook.mjs) and gateway /claude-state long-poll..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hook-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const transcriptFile = path.join(tmpDir, 'transcript.jsonl');

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = path.join(tmpDir, 'orchestration-lock.json');
process.env.AG_TICKET_FILE = path.join(tmpDir, 'ag-tickets.json');
process.env.CLAUDE_LAST_SESSION_FILE = path.join(tmpDir, 'last-session.json');
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

const { handleHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const authHeaders = { Authorization: 'Bearer test-secret-token-12345' };

try {
  // Unauthenticated /claude-state must be rejected
  const unauth = await fetch(`${base}/claude-state`);
  assert.equal(unauth.status, 401);

  // Initial missing file returns unknown / seq 0
  const initRes = await fetch(`${base}/claude-state`, { headers: authHeaders });
  assert.equal(initRes.status, 200);
  const initState = await initRes.json();
  assert.equal(initState.state, 'unknown');
  assert.equal(initState.seq, 0);

  // 1. UserPromptSubmit -> working (seq 1)
  const s1 = handleHookPayload({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: '/workspace/corhub/nexus' }, stateFile);
  assert.equal(s1.state, 'working');
  assert.equal(s1.seq, 1);

  // 2. PermissionRequest -> waiting_permission (seq 2)
  const s2 = handleHookPayload({
    hook_event_name: 'PermissionRequest',
    session_id: 's1',
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
  }, stateFile);
  assert.equal(s2.state, 'waiting_permission');
  assert.equal(s2.seq, 2);
  assert.equal(s2.toolName, 'Bash');

  // 3. Stop -> idle (seq 3) and extracts clean last assistant reply from JSONL transcript
  fs.writeFileSync(
    transcriptFile,
    [
      JSON.stringify({ message: { role: 'user', content: 'Hello' } }),
      JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'All 8 launch checks passed.' }] } }),
    ].join('\n') + '\n'
  );
  const s3 = handleHookPayload({
    hook_event_name: 'Stop',
    session_id: 's1',
    transcript_path: transcriptFile,
  }, stateFile);
  assert.equal(s3.state, 'idle');
  assert.equal(s3.seq, 3);
  assert.equal(s3.lastMessage, 'All 8 launch checks passed.');

  // 4. Notification(idle_prompt) must be ignored (no duplicate wakeup)
  const sIgnored = handleHookPayload({
    hook_event_name: 'Notification',
    notification_type: 'idle_prompt',
    message: 'Claude is waiting',
  }, stateFile);
  assert.equal(sIgnored.seq, 3);

  // 5. Fast-finish race test: wait with afterSeq=1 returns immediately because seq=3 & idle
  const fastRes = await fetch(`${base}/claude-state/wait?afterSeq=1&timeout=5`, { headers: authHeaders });
  assert.equal(fastRes.status, 200);
  const fastBody = await fastRes.json();
  assert.equal(fastBody.timedOut, false);
  assert.equal(fastBody.seq, 3);
  assert.equal(fastBody.lastMessage, 'All 8 launch checks passed.');

  // 6. Real-time async long-poll wakeup: start wait(afterSeq=3), fire Stop 150ms later
  const waitPromise = fetch(`${base}/claude-state/wait?afterSeq=3&timeout=5`, { headers: authHeaders }).then((r) => r.json());
  setTimeout(() => {
    handleHookPayload({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, stateFile);
    handleHookPayload({
      hook_event_name: 'Stop',
      session_id: 's1',
      last_assistant_message: 'Next turn complete!',
    }, stateFile);
  }, 150);

  const asyncBody = await waitPromise;
  assert.equal(asyncBody.timedOut, false);
  assert.equal(asyncBody.state, 'idle');
  assert.equal(asyncBody.seq, 5);
  assert.equal(asyncBody.lastMessage, 'Next turn complete!');
  console.log('Claude hook & /claude-state/wait long-poll tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "12. Testing send-and-wait.sh single-step send + event-driven wait end-to-end..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-wait-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const sessionFile = `/tmp/cc-session-unit-test-sw-demo-sw.env`;

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = path.join(tmpDir, 'orchestration-lock.json');
process.env.AG_TICKET_FILE = path.join(tmpDir, 'ag-tickets.json');
process.env.CLAUDE_LAST_SESSION_FILE = path.join(tmpDir, 'last-session.json');
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

const { handleHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');

let sseRes = null;
let capturedCommand = null;

// Mock supergateway + tmux-mcp server
const mockTmux = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/tmux/sse') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    sseRes = res;
    res.write('event: endpoint\ndata: /tmux/message?sessionId=s1\n\n');
    return;
  }
  if (req.method === 'POST' && req.url.startsWith('/tmux/message')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(202).end();
      const msg = JSON.parse(body);
      if (msg.id === undefined) return; // notification
      let result = {};
      if (msg.method === 'initialize') {
        result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock-tmux', version: '1.0' } };
      } else if (msg.method === 'tools/list') {
        result = {
          tools: [
            { name: 'list-sessions', inputSchema: { type: 'object', properties: {} } },
            { name: 'list-windows', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } },
            { name: 'list-panes', inputSchema: { type: 'object', properties: { windowId: { type: 'string' } } } },
            { name: 'execute-command', inputSchema: { type: 'object', properties: { paneId: { type: 'string' }, command: { type: 'string' }, rawMode: { type: 'boolean' }, noEnter: { type: 'boolean' } } } },
          ],
        };
      } else if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params;
        if (name === 'list-sessions') {
          result = { content: [{ type: 'text', text: JSON.stringify([{ id: '$0', name: 'claude-work' }]) }] };
        } else if (name === 'list-windows') {
          result = { content: [{ type: 'text', text: JSON.stringify([{ id: '@0', name: 'main' }]) }] };
        } else if (name === 'list-panes') {
          result = { content: [{ type: 'text', text: JSON.stringify([{ id: '%0', active: true }]) }] };
        } else if (name === 'execute-command') {
          capturedCommand = args;
          result = { content: [{ type: 'text', text: 'sent' }] };
          // Simulate Claude Code processing then firing Stop hook 100ms later
          setTimeout(() => {
            handleHookPayload({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, stateFile);
            handleHookPayload({
              hook_event_name: 'Stop',
              session_id: 's1',
              last_assistant_message: 'Tests green!',
            }, stateFile);
          }, 100);
        }
      }
      if (sseRes) {
        sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
      }
    });
    return;
  }
  res.writeHead(404).end();
});

await new Promise((r) => mockTmux.listen(0, '127.0.0.1', r));
process.env.TMUX_MCP_PORT = String(mockTmux.address().port);

const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const gwPort = server.address().port;

fs.writeFileSync(
  sessionFile,
  `export WORKER_URL="http://127.0.0.1:${gwPort}"\nexport WORKER_TOKEN="test-secret-token-12345"\n`
);

try {
  const { code, stdout, stderr } = await new Promise((resolve) => {
    const child = spawn('./scripts/send-and-wait.sh', ['--org', 'unit-test-sw', 'demo-sw', 'run the\ntest suite', '--max-wait', '10'], {
      env: { ...process.env, SCL_CF_ACCESS_CLIENT_ID: 'cid', SCL_CF_ACCESS_CLIENT_SECRET: 'csec' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (c) => resolve({ code: c, stdout: out, stderr: err }));
  });

  assert.equal(code, 0, `send-and-wait.sh exited ${code}: ${stderr}`);
  assert.deepEqual(capturedCommand, {
    paneId: '%0',
    command: 'run the test suite',
    rawMode: true,
    noEnter: false,
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.state, 'idle');
  assert.equal(parsed.seq, 2);
  assert.equal(parsed.paneId, '%0');
  assert.equal(parsed.lastMessage, 'Tests green!');
  assert.equal(parsed.timedOut, false);
  console.log('send-and-wait.sh end-to-end test passed!');
} finally {
  if (sseRes) sseRes.end();
  server.close();
  mockTmux.close();
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "13. Testing gateway.mjs /github-auth web form, CSRF guard, and token handoff..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-auth-test-'));
const mockBinDir = path.join(tmpDir, 'bin');
const xdgDir = path.join(tmpDir, 'xdg');
fs.mkdirSync(mockBinDir, { recursive: true });
fs.mkdirSync(path.join(xdgDir, 'corhub'), { recursive: true });

const ghLog = path.join(tmpDir, 'gh-stdin.txt');
const credLog = path.join(tmpDir, 'cred-store.txt');

const mockGh = path.join(mockBinDir, 'gh');
fs.writeFileSync(
  mockGh,
  `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  cat > "${ghLog}"
  grep -q "^github_pat_good" "${ghLog}"
  exit $?
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  [ -f "${ghLog}" ]
  exit $?
fi
exit 0
`,
  { mode: 0o755 }
);

const mockCorhubAuth = path.join(mockBinDir, 'corhub-github-auth');
fs.writeFileSync(mockCorhubAuth, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

const mockCredHelper = path.join(xdgDir, 'corhub', 'corhub-git-credential');
fs.writeFileSync(
  mockCredHelper,
  `#!/bin/sh
if [ "$1" = "store" ]; then
  cat > "${credLog}"
  exit 0
fi
if [ "$1" = "erase" ]; then
  rm -f "${credLog}"
  exit 0
fi
exit 0
`,
  { mode: 0o755 }
);

const mockGit = path.join(mockBinDir, 'git');
fs.writeFileSync(
  mockGit,
  `#!/bin/sh
if [ "$1" = "ls-remote" ]; then
  case "$2" in
    https://corhub.*)
      grep -q "password=github_pat_owner_ok" "${credLog}" 2>/dev/null
      exit $?
      ;;
    *)
      grep -q "^github_pat_good" "${ghLog}" 2>/dev/null
      exit $?
      ;;
  esac
fi
exit 0
`,
  { mode: 0o755 }
);

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-worker';
process.env.XDG_CONFIG_HOME = xdgDir;
process.env.GH_BIN = mockGh;
process.env.GIT_BIN = mockGit;
process.env.CORHUB_AUTH_SCRIPT = mockCorhubAuth;

const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  // Unauthenticated GET must return 401
  const unauth = await fetch(`${base}/github-auth`);
  assert.equal(unauth.status, 401);
  const unauthStatus = await fetch(`${base}/github-auth/status`);
  assert.equal(unauthStatus.status, 401);

  // Pre-login /github-auth/status reports connected: false
  const preStatusRes = await fetch(`${base}/github-auth/status`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(preStatusRes.status, 200);
  const preStatus = await preStatusRes.json();
  assert.equal(preStatus.ok, true);
  assert.equal(preStatus.worker, 'demo-worker');
  assert.equal(preStatus.connected, false);

  // Authenticated via Cloudflare Access JWT returns granular worker + repo heading & button
  const pageRes = await fetch(`${base}/github-auth?mode=primary&purpose=nexus&repo=${encodeURIComponent('https://github.com/acme/nexus-demo-worker')}`, {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
  });
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes('Grant demo-worker access to acme/nexus-demo-worker'));
  assert.ok(html.includes('Worker: demo-worker'));
  assert.ok(html.includes('Repo: acme/nexus-demo-worker'));
  assert.ok(html.includes('type="password"'));
  assert.ok(html.includes('id="status-badge"'));
  assert.ok(!html.includes("resultEl.style.display = 'none'"));

  // Missing X-Requested-With: fetch must be blocked (CSRF guard)
  const csrfRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'github_pat_good_123' }),
  });
  assert.equal(csrfRes.status, 403);

  // Primary login with target repo verifies both gh login AND repo ls-remote
  const primaryRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ token: 'github_pat_good_123', mode: 'primary', repoUrl: 'https://github.com/acme/nexus-demo-worker' }),
  });
  assert.equal(primaryRes.status, 200);
  const primaryBody = await primaryRes.json();
  assert.equal(primaryBody.ok, true);
  assert.equal(primaryBody.mode, 'primary');
  assert.equal(primaryBody.repo, 'acme/nexus-demo-worker');
  assert.ok(primaryBody.message.includes("Worker 'demo-worker' now has verified access to acme/nexus-demo-worker"));
  assert.equal(fs.readFileSync(ghLog, 'utf8').trim(), 'github_pat_good_123');

  // Post-login /github-auth/status reports connected: true (ghLoggedIn + gitHookedUp)
  const postStatusRes = await fetch(`${base}/github-auth/status`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(postStatusRes.status, 200);
  const postStatus = await postStatusRes.json();
  assert.equal(postStatus.connected, true);
  assert.equal(postStatus.ghLoggedIn, true);
  assert.equal(postStatus.gitHookedUp, true);

  // Different-owner repo login succeeds and verifies ls-remote
  const ownerRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ token: 'github_pat_owner_ok', mode: 'owner', repoUrl: 'https://github.com/other-org/app.git' }),
  });
  assert.equal(ownerRes.status, 200);
  const ownerBody = await ownerRes.json();
  assert.equal(ownerBody.ok, true);
  assert.equal(ownerBody.owner, 'other-org');
  assert.ok(ownerBody.message.includes("Worker 'demo-worker' now has verified access to other-org/app"));

  // Different-owner bad token is erased and returns 422
  const badOwnerRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ token: 'github_pat_bad', repoUrl: 'https://github.com/other-org/app' }),
  });
  assert.equal(badOwnerRes.status, 422);
  assert.equal(fs.existsSync(credLog), false);

  console.log('/github-auth web form & token handoff tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "14. Testing persistent Claude auth default (CLAUDE_CONFIG_DIR & optional SCL_CLAUDE_CODE_OAUTH_TOKEN)..."
grep -q '^ENV CLAUDE_CONFIG_DIR=/workspace/\.config/claude$' templates/railway-worker/Dockerfile

TMP_CLAUDE_CFG="$(mktemp -d)"
printf '{"theme":"dark"}\n' > "${TMP_CLAUDE_CFG}/settings.json"
CLAUDE_CONFIG_DIR="${TMP_CLAUDE_CFG}" CLAUDE_CODE_OAUTH_TOKEN="" bash -c '
  eval "$(awk "/^configure_claude_hooks\(\)/{f=1} f{print} f && /^NODE_EOF$/{seen=1} seen && /^}$/{exit}" templates/railway-worker/entrypoint.sh)"
  configure_claude_hooks
'
python3 - "${TMP_CLAUDE_CFG}" << 'PY_EOF'
import json, os, sys
cfg_dir = sys.argv[1]
with open(os.path.join(cfg_dir, "settings.json"), "r", encoding="utf-8") as fh:
    cfg = json.load(fh)
assert cfg.get("theme") == "dark", "existing settings in CLAUDE_CONFIG_DIR must be preserved"
assert cfg.get("remoteControlAtStartup") is True, "remoteControlAtStartup must default to true in persistent interactive mode"
assert cfg.get("statusLine", {}).get("command") == "node /app/claude-statusline.mjs", "statusLine collector must be configured"
for ev in ("UserPromptSubmit", "PreToolUse", "Stop", "PermissionRequest", "Notification"):
    assert ev in cfg.get("hooks", {}), f"missing hook {ev}"
for skill in ("cc-super-pause", "cc-super-resume"):
    p = os.path.join(cfg_dir, "skills", skill, "SKILL.md")
    assert os.path.isfile(p), f"missing user-level skill {p}"
PY_EOF
rm -rf "${TMP_CLAUDE_CFG}"

# cc-init.sh --mode bootstrap must succeed without SCL_CLAUDE_CODE_OAUTH_TOKEN
TMP_BOOTSTRAP_HOME="$(mktemp -d)"
mkdir -p "${TMP_BOOTSTRAP_HOME}/.local/bin"
printf '#!/bin/sh\necho "railway 4.3.0"\nexit 0\n' > "${TMP_BOOTSTRAP_HOME}/.local/bin/railway"
chmod +x "${TMP_BOOTSTRAP_HOME}/.local/bin/railway"
HOME="${TMP_BOOTSTRAP_HOME}" \
PATH="${TMP_BOOTSTRAP_HOME}/.local/bin:${PATH}" \
SCL_SECRET_PROVIDER="shell" \
SCL_ENV_SOURCE="" \
SCL_ORG="" \
SCL_GCP_PROJECT="" \
SCL_CF_DOMAIN="example.com" \
SCL_CF_ACCESS_CLIENT_ID="cid.access" \
SCL_CF_ACCESS_CLIENT_SECRET="cfast_secret" \
SCL_MCP_BASE_SECRET="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" \
SCL_CF_ACCOUNT_ID="acct123" \
SCL_CF_ZONE_ID="zone123" \
SCL_CF_API_TOKEN="cftok" \
SCL_RAILWAY_API_TOKEN="rwtok" \
SCL_CLAUDE_CODE_OAUTH_TOKEN="" \
  ./scripts/cc-init.sh --mode bootstrap --skip-validate >/dev/null
rm -rf "${TMP_BOOTSTRAP_HOME}"
echo "Persistent Claude auth default tests passed!"

echo "15. Testing Auto-Pause, /cc-super-pause & /cc-super-resume, /control web toggle, and 423 tmux write lock..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'barge-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(tmpDir, 'orchestration-lock.json');
const ticketFile = path.join(tmpDir, 'ag-tickets.json');
const sessionFile = `/tmp/cc-session-unit-test-barge-demo-barge.env`;

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-barge';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.AG_TICKET_FILE = ticketFile;
process.env.CLAUDE_LAST_SESSION_FILE = path.join(tmpDir, 'last-session.json');
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

let tmuxWriteCount = 0;
let tmuxReadCount = 0;

// Mock tmux-mcp backend to verify read-only passes while paused & writes are blocked
const mockTmux = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const rpc = JSON.parse(body || '{}');
    if (rpc.method === 'tools/call' && rpc.params?.name === 'capture-pane') {
      tmuxReadCount += 1;
    } else if (rpc.method === 'tools/call') {
      tmuxWriteCount += 1;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result: { ok: true } }));
  });
});

await new Promise((r) => mockTmux.listen(0, '127.0.0.1', r));
process.env.TMUX_MCP_PORT = String(mockTmux.address().port);

const { processHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bearerHeaders = { Authorization: 'Bearer test-secret-token-12345', 'Content-Type': 'application/json' };
const cfHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt' };

try {
  // 1. Register AG prompt ticket via /orchestration/expect-prompt + POST /tmux/message (deduped to 1 single-use ticket!)
  const expRes = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ prompt: 'Run launch checks   now' }),
  });
  assert.equal(expRes.status, 200);

  const agTmuxSend = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'execute-command', arguments: { paneId: '%0', command: 'Run launch checks now', rawMode: true } } }),
  });
  assert.equal(agTmuxSend.status, 200);

  const agTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Run launch checks now' });
  assert.equal(agTurn.state.state, 'working');
  assert.equal(agTurn.state.orchestrationPaused, false);
  assert.equal(agTurn.hookOutput, null);

  // 1b. Direct native /tmux MCP write (without calling /orchestration/expect-prompt) ALSO auto-tickets cleanly
  const directTmux = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'execute-command', arguments: { paneId: '%0', command: 'Direct MCP prompt', rawMode: true } } }),
  });
  assert.equal(directTmux.status, 200);
  const directTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Direct MCP prompt' });
  assert.equal(directTurn.state.state, 'working');
  assert.equal(directTurn.state.orchestrationPaused, false);
  assert.equal(directTurn.hookOutput, null);

  // Reset write counter before paused-mode lock assertions
  tmuxWriteCount = 0;

  // 2. Unticketed human prompt (even matching the earlier already-consumed AG prompt text!) -> AUTO-BARGE + one-time chat notice
  const bargeTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Run launch checks now' });
  assert.equal(bargeTurn.state.state, 'paused_by_human');
  assert.equal(bargeTurn.state.orchestrationPaused, true);
  assert.equal(bargeTurn.state.pausedReason, 'auto-barge');
  assert.ok(bargeTurn.hookOutput, 'first auto-barge transition must emit hook notice');
  assert.ok(bargeTurn.hookOutput.systemMessage.includes('Super paused'));
  assert.ok(bargeTurn.hookOutput.hookSpecificOutput.additionalContext.includes('/cc-super-resume'));

  // 3. Follow-up human message while already paused -> stays paused, NO repeated banner spam
  const followUp = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Also inspect invoice.ts' });
  assert.equal(followUp.state.state, 'paused_by_human');
  assert.equal(followUp.state.orchestrationPaused, true);
  assert.equal(followUp.hookOutput, null);

  // 4. Hard gate on gateway.mjs while paused:
  //    a) /orchestration/expect-prompt returns 423 Locked
  const lockedExp = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ prompt: 'AG trying to intrude' }),
  });
  assert.equal(lockedExp.status, 423);

  //    b) /tmux mutating call (execute-command) returns 423 Locked and never hits backend
  const blockedWrite = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'execute-command', arguments: { paneId: '%0', command: 'echo hi' } } }),
  });
  assert.equal(blockedWrite.status, 423);
  const blockedWriteJson = await blockedWrite.json();
  assert.equal(blockedWriteJson.id, 7);
  assert.ok(blockedWriteJson.error.message.includes('ORCHESTRATION_PAUSED'));
  assert.equal(tmuxWriteCount, 0);

  //    c) /tmux read-only call (capture-pane) is STILL allowed while paused
  const allowedRead = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'capture-pane', arguments: { paneId: '%0' } } }),
  });
  assert.equal(allowedRead.status, 200);
  assert.equal(tmuxReadCount, 1);

  //    d) send-and-wait.sh exits 42 cleanly without touching tmux
  fs.writeFileSync(
    sessionFile,
    `export WORKER_URL="${base}"\nexport WORKER_TOKEN="test-secret-token-12345"\n`,
    { mode: 0o600 }
  );
  const swResult = await new Promise((resolve) => {
    const child = spawn('./scripts/send-and-wait.sh', ['--org', 'unit-test-barge', 'demo-barge', 'Hello while paused', '--max-wait', '5'], {
      env: { ...process.env, SCL_ORG: 'unit-test-barge', SCL_CF_ACCESS_CLIENT_ID: 'cid', SCL_CF_ACCESS_CLIENT_SECRET: 'csec' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
  assert.equal(swResult.code, 42);
  const swParsed = JSON.parse(swResult.out);
  assert.equal(swParsed.state, 'paused_by_human');
  assert.equal(tmuxWriteCount, 0);

  // 5. Async /claude-state/wait?mode=resume wakes up immediately on /cc-super-resume
  const resumeWait = fetch(`${base}/claude-state/wait?mode=resume&timeout=5`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  }).then((r) => r.json());
  setTimeout(() => {
    const resTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: '/cc-super-resume' });
    assert.equal(resTurn.state.orchestrationPaused, false);
    assert.ok(resTurn.hookOutput.systemMessage.includes('Super resumed'));
  }, 150);
  const resumed = await resumeWait;
  assert.equal(resumed.timedOut, false);
  assert.equal(resumed.orchestrationPaused, false);

  // 6. /control web page + CSRF guard + /orchestration/pause & /resume
  const ctrlRes = await fetch(`${base}/control`, { headers: cfHeaders });
  assert.equal(ctrlRes.status, 200);
  const ctrlHtml = await ctrlRes.text();
  assert.ok(ctrlHtml.includes('Super Control — demo-barge'));
  assert.ok(ctrlHtml.includes('Pause Super on demo-barge'));
  assert.ok(ctrlHtml.includes('/cc-super-pause'));

  const csrfFail = await fetch(`${base}/orchestration/pause`, { method: 'POST', headers: cfHeaders });
  assert.equal(csrfFail.status, 403);

  const webPause = await fetch(`${base}/orchestration/pause`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ source: 'web-control' }),
  });
  assert.equal(webPause.status, 200);
  const webPauseJson = await webPause.json();
  assert.equal(webPauseJson.paused, true);
  assert.equal(webPauseJson.state, 'paused_by_human');

  const webResume = await fetch(`${base}/orchestration/resume`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ source: 'web-control' }),
  });
  assert.equal(webResume.status, 200);
  const webResumeJson = await webResume.json();
  assert.equal(webResumeJson.paused, false);

  // 7. Explicit /cc-super-pause (and legacy /cc-chauf-barge) with inline instruction
  const explicitBarge = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: '/cc-super-pause check auth.ts' });
  assert.equal(explicitBarge.state.orchestrationPaused, true);
  assert.equal(explicitBarge.state.pausedReason, 'slash-command');
  assert.ok(explicitBarge.hookOutput.hookSpecificOutput.additionalContext.includes('addressing the user'));

  console.log('Auto-Pause, /cc-super-pause & /cc-super-resume, /control, and 423 lock tests passed!');
} finally {
  server.close();
  mockTmux.close();
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "16. Testing persistent lastSessionId across restarts and cc-launch --resume helper..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-test-'));
const workspaceDir = path.join(tmpDir, 'workspace');
const nexusDir = path.join(workspaceDir, 'corhub', 'nexus');
const configDir = path.join(workspaceDir, '.config', 'claude');
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(configDir, 'orchestration-lock.json');
const lastSessionFile = path.join(configDir, 'last-session.json');
const mockClaude = path.join(tmpDir, 'mock-claude');

fs.mkdirSync(nexusDir, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(
  mockClaude,
  '#!/bin/sh\nprintf "%s|%s\\n" "$(pwd -P)" "$*"\n',
  { mode: 0o755 }
);

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-resume';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.CLAUDE_LAST_SESSION_FILE = lastSessionFile;
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

const { processHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const realNexusDir = fs.realpathSync(nexusDir);

try {
  // 1. Brand-new worker (no last-session.json): cc-launch starts plain `claude` in corhub/nexus
  const freshBoot = spawnSync('./templates/railway-worker/cc-launch', [], {
    encoding: 'utf8',
    env: { ...process.env, WORKSPACE_DIR: workspaceDir, CLAUDE_CONFIG_DIR: configDir, CLAUDE_LAST_SESSION_FILE: lastSessionFile, CLAUDE_BIN: mockClaude },
  });
  assert.equal(freshBoot.status, 0);
  assert.equal(freshBoot.stdout.trim(), `${realNexusDir}|`);

  // 2. Hook records session_id persistently in last-session.json
  const turn = processHookPayload({ hook_event_name: 'Stop', session_id: 'sess_restart_42', cwd: nexusDir, last_assistant_message: 'Ready.' });
  assert.equal(turn.state.lastSessionId, 'sess_restart_42');
  assert.equal(fs.existsSync(lastSessionFile), true);

  // 3. Simulate container restart by deleting ephemeral /tmp/claude-state.json
  fs.rmSync(stateFile, { force: true });

  const stRes = await fetch(`${base}/claude-state`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.state, 'unknown');
  assert.equal(st.lastSessionId, 'sess_restart_42');

  const ctrlRes = await fetch(`${base}/control`, {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
  });
  assert.equal(ctrlRes.status, 200);
  const ctrlHtml = await ctrlRes.text();
  assert.ok(ctrlHtml.includes('claude --resume sess_restart_42'));

  // 4. After restart (before .credentials.json): cc-launch resumes without --remote-control so unauthenticated login never fails
  const baseEnv = {
    ...process.env,
    WORKSPACE_DIR: workspaceDir,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_LAST_SESSION_FILE: lastSessionFile,
    CLAUDE_BIN: mockClaude,
    CLAUDE_CODE_OAUTH_TOKEN: '',
  };
  const resumedNoCreds = spawnSync('./templates/railway-worker/cc-launch', [], { encoding: 'utf8', env: baseEnv });
  assert.equal(resumedNoCreds.status, 0);
  assert.equal(resumedNoCreds.stdout.trim(), `${realNexusDir}|--resume sess_restart_42`);

  // 5. Once persistent interactive OAuth (.credentials.json) exists: cc-launch enables --remote-control by default + --resume
  fs.writeFileSync(path.join(configDir, '.credentials.json'), '{"claudeAiOauth":{}}\n', { mode: 0o600 });
  const resumedWithRc = spawnSync('./templates/railway-worker/cc-launch', [], { encoding: 'utf8', env: baseEnv });
  assert.equal(resumedWithRc.status, 0);
  assert.equal(resumedWithRc.stdout.trim(), `${realNexusDir}|--remote-control --resume sess_restart_42`);

  // 6. --no-rc opt-out omits --remote-control
  const resumedNoRc = spawnSync('./templates/railway-worker/cc-launch', ['--no-rc'], { encoding: 'utf8', env: baseEnv });
  assert.equal(resumedNoRc.status, 0);
  assert.equal(resumedNoRc.stdout.trim(), `${realNexusDir}|--resume sess_restart_42`);

  // 7. Headless CLAUDE_CODE_OAUTH_TOKEN automatically omits --remote-control
  const headlessResume = spawnSync('./templates/railway-worker/cc-launch', [], {
    encoding: 'utf8',
    env: { ...baseEnv, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-dummy' },
  });
  assert.equal(headlessResume.status, 0);
  assert.equal(headlessResume.stdout.trim(), `${realNexusDir}|--resume sess_restart_42`);

  // 8. Explicit `cc-launch --fresh` starts a brand-new session with --remote-control
  const explicitFresh = spawnSync('./templates/railway-worker/cc-launch', ['--fresh'], { encoding: 'utf8', env: baseEnv });
  assert.equal(explicitFresh.status, 0);
  assert.equal(explicitFresh.stdout.trim(), `${realNexusDir}|--remote-control`);

  console.log('Persistent lastSessionId & cc-launch --resume tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "17. Testing Fleet Dashboard Cloudflare Worker (token parity, auth gate, /api/fleet, & Pause/Resume)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const mod = await import('./templates/fleet-dashboard/worker.mjs');
const worker = mod.default;

// 1. Web Crypto HMAC token derivation must match scripts/derive-token.sh byte-for-byte
const baseSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const expectedTok = execFileSync('./scripts/derive-token.sh', ['test-worker'], {
  encoding: 'utf8',
  env: { ...process.env, SCL_SECRET_PROVIDER: 'shell', SCL_MCP_BASE_SECRET: baseSecret },
}).trim();
const derivedTok = await mod.deriveWorkerToken(baseSecret, 'test-worker');
assert.equal(derivedTok, expectedTok);

const env = {
  CF_ACCOUNT_ID: 'acct-123',
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  CF_API_TOKEN: 'cf-secret-token',
  CF_ACCESS_CLIENT_ID: 'cid.access',
  CF_ACCESS_CLIENT_SECRET: 'cfast_secret',
  MCP_BASE_SECRET: baseSecret,
};

// 2. Unauthenticated request without Cloudflare Access JWT must be rejected (403)
const unauthRes = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/'), env);
assert.equal(unauthRes.status, 403);

// 3. Authenticated HTML dashboard renders with security headers
const htmlRes = await worker.fetch(
  new Request('https://cc-orchestrations.mytunnels.fyi/', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
  }),
  env
);
assert.equal(htmlRes.status, 200);
assert.equal(htmlRes.headers.get('X-Frame-Options'), 'DENY');
const html = await htmlRes.text();
assert.ok(html.includes('CC Dispatch'));
assert.ok(html.includes('2ndcortex-labs'));
assert.ok(!html.includes(baseSecret), 'must never leak MCP_BASE_SECRET in HTML');

// 4. Mock Cloudflare Tunnel API + live worker probes for GET /api/fleet & POST toggle
const origFetch = globalThis.fetch;
let pausedCalledAuth = '';
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (s.includes('/cfd_tunnel')) {
    return new Response(JSON.stringify({
      success: true,
      result: [
        { id: 't1', name: 'rw-test-worker', status: 'healthy', created_at: '2026-11-24T00:00:00Z' },
        { id: 't2', name: 'rw-offline-box', status: 'down', created_at: '2026-11-24T00:00:00Z' },
        { id: 't3', name: 'unrelated-tunnel', status: 'healthy' },
      ],
    }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/health') {
    return new Response(JSON.stringify({ ok: true, status: 'ok' }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/orchestration/status') {
    assert.equal(init.headers.Authorization, `Bearer ${expectedTok}`);
    return new Response(JSON.stringify({
      ok: true,
      state: 'idle',
      claudeActivity: 'idle',
      orchestrationPaused: false,
      lastSessionId: 'sess-fleet-99',
    }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/github-auth/status') {
    return new Response(JSON.stringify({ ok: true, connected: true, account: '2ndcortex-labs' }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/orchestration/pause') {
    pausedCalledAuth = init.headers.Authorization || '';
    return new Response(JSON.stringify({ ok: true, paused: true, message: 'Suspended.' }), { status: 200 });
  }
  return new Response('offline', { status: 530 });
};

try {
  const fleetRes = await worker.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/api/fleet', {
      headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
    }),
    env
  );
  assert.equal(fleetRes.status, 200);
  const fleet = await fleetRes.json();
  assert.equal(fleet.ok, true);
  assert.equal(fleet.mode, 'full');
  assert.equal(fleet.totalCount, 2);
  assert.equal(fleet.onlineCount, 1);
  assert.equal(fleet.workers[0].slug, 'test-worker');
  assert.equal(fleet.workers[0].online, true);
  assert.equal(fleet.workers[0].claudeActivity, 'idle');
  assert.equal(fleet.workers[0].lastSessionId, 'sess-fleet-99');
  assert.equal(fleet.workers[0].githubConnected, true);
  assert.equal(fleet.workers[0].urls.terminal, 'https://test-worker.mytunnels.fyi/terminal');
  assert.equal(fleet.workers[1].slug, 'offline-box');
  assert.equal(fleet.workers[1].online, false);

  // CSRF guard on POST toggle
  const csrfFail = await worker.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/test-worker/pause', {
      method: 'POST',
      headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
    }),
    env
  );
  assert.equal(csrfFail.status, 403);

  const toggleOk = await worker.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/test-worker/pause', {
      method: 'POST',
      headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'X-Requested-With': 'fetch' },
    }),
    env
  );
  assert.equal(toggleOk.status, 200);
  assert.equal(pausedCalledAuth, `Bearer ${expectedTok}`);

  console.log('Fleet Dashboard Cloudflare Worker tests passed!');
} finally {
  globalThis.fetch = origFetch;
}
NODE_EOF

echo "18. Testing Mission Control telemetry (PreToolUse, tokens/context, 24h/48h/7d turns, redacted ticker, & Operator Feedback flow)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(tmpDir, 'orchestration-lock.json');
const ticketFile = path.join(tmpDir, 'ag-tickets.json');
const lastSessionFile = path.join(tmpDir, 'last-session.json');
const telemetryFile = path.join(tmpDir, 'telemetry.json');
const feedbackFile = path.join(tmpDir, 'operator-feedback.json');
const transcriptFile = path.join(tmpDir, 'transcript.jsonl');

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-mc';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.AG_TICKET_FILE = ticketFile;
process.env.CLAUDE_LAST_SESSION_FILE = lastSessionFile;
process.env.CLAUDE_TELEMETRY_FILE = telemetryFile;
process.env.OPERATOR_FEEDBACK_FILE = feedbackFile;

const { processHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
const fleetMod = await import('./templates/fleet-dashboard/worker.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bearer = { Authorization: 'Bearer test-secret-token-12345', 'Content-Type': 'application/json' };
const cfHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };

try {
  // 1. Register AG prompt with orchestrator model & effort metadata
  const expRes = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({
      prompt: 'Check auth token github_pat_SUPERSECRET12345 please',
      orchestratorName: 'Codex',
      orchestratorModel: 'o3',
      orchestratorEffort: 'high',
    }),
  });
  assert.equal(expRes.status, 200);

  const uTurn = processHookPayload({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'sess-mc-1',
    prompt: 'Check auth token github_pat_SUPERSECRET12345 please',
  });
  assert.equal(uTurn.state.state, 'working');
  const seqBeforeTool = uTurn.state.seq;

  // 2. PreToolUse updates live currentTool without bumping seq
  const toolTurn = processHookPayload({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test -- auth.spec.ts' },
  });
  assert.equal(toolTurn.state.seq, seqBeforeTool);

  const midStatus = await (await fetch(`${base}/orchestration/status`, { headers: bearer })).json();
  assert.equal(midStatus.telemetry.claude.currentTool, 'Bash');
  assert.ok(midStatus.telemetry.claude.currentToolTarget.includes('npm test'));
  assert.equal(midStatus.telemetry.orchestrator.name, 'Codex');
  assert.equal(midStatus.telemetry.orchestrator.model, 'o3');
  assert.equal(midStatus.telemetry.orchestrator.effort, 'high');
  // Verify secret redaction in recentMessages ticker
  assert.ok(midStatus.telemetry.recentMessages.some((m) => m.sender === 'ag' && m.text.includes('[REDACTED]') && !m.text.includes('SUPERSECRET')));

  // 3. Stop extracts model + usage tokens + contextPct + rolling 24h/48h/7d turn counts
  fs.writeFileSync(
    transcriptFile,
    JSON.stringify({
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 12000, output_tokens: 1500, cache_read_input_tokens: 68000, cache_creation_input_tokens: 0 },
        content: [{ type: 'text', text: 'All auth tests passed cleanly.' }],
      },
    }) + '\n'
  );
  processHookPayload({ hook_event_name: 'Stop', session_id: 'sess-mc-1', transcript_path: transcriptFile });

  const afterStop = await (await fetch(`${base}/orchestration/status`, { headers: bearer })).json();
  assert.equal(afterStop.telemetry.claude.model, 'claude-opus-4-6');
  assert.equal(afterStop.telemetry.claude.currentTool, '');
  assert.equal(afterStop.telemetry.claude.lastTurnTokens.output, 1500);
  assert.equal(afterStop.telemetry.claude.contextUsed, 80000);
  assert.equal(afterStop.telemetry.claude.contextPct, 40);
  assert.equal(afterStop.telemetry.rolling.turns24h, 1);
  assert.equal(afterStop.telemetry.rolling.turns48h, 1);
  assert.equal(afterStop.telemetry.rolling.turns7d, 1);
  assert.ok(afterStop.telemetry.recentMessages.some((m) => m.sender === 'claude' && m.text.includes('All auth tests passed')));

  // 4. Request Operator Feedback -> state becomes waiting_operator -> feedback-reply wakes /claude-state/wait?mode=feedback
  const reqFb = await fetch(`${base}/orchestration/request-feedback`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({ question: 'Use Postgres or SQLite for billing?' }),
  });
  assert.equal(reqFb.status, 200);
  const reqFbJson = await reqFb.json();
  assert.equal(reqFbJson.state, 'waiting_operator');
  assert.equal(reqFbJson.feedback.waiting, true);

  const waitPromise = fetch(`${base}/claude-state/wait?mode=feedback&timeout=5`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  }).then((r) => r.json());

  setTimeout(async () => {
    await fetch(`${base}/orchestration/feedback-reply`, {
      method: 'POST',
      headers: cfHeaders,
      body: JSON.stringify({ reply: 'Use Postgres with Prisma.' }),
    });
  }, 120);

  const woke = await waitPromise;
  assert.equal(woke.timedOut, false);
  assert.equal(woke.operatorFeedback.waiting, false);
  assert.equal(woke.operatorFeedback.reply, 'Use Postgres with Prisma.');

  // 5. Fleet Worker HTML contains icon-tagged ticker & feedback reply support + forwards feedback-reply cleanly
  const html = await (await fleetMod.default.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/', { headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' } }),
    { CF_DOMAIN: 'mytunnels.fyi', ORG_NAME: '2ndcortex-labs', MCP_BASE_SECRET: '0123456789abcdef' }
  )).text();
  assert.ok(html.includes('👷 Super'));
  assert.ok(html.includes('👤 YOU'));
  assert.ok(html.includes('✦ CC'));
  assert.ok(html.includes('🔔 ASK'));
  assert.ok(html.includes('Operator Feedback Requested'));
  assert.ok(html.includes('Super: Paused'));
  assert.ok(html.includes('Priority 0 — Critical'));
  assert.ok(html.includes('mode-strip'));
  assert.ok(html.includes('id="tip-box"'));
  assert.ok(html.includes('✦ 7 day usage'));
  assert.ok(html.includes('All Claude'));
  assert.ok(html.includes('Fable'));
  assert.ok(html.includes('Use +Work button to add work item'));
  assert.ok(html.includes('+ Work'));
  assert.ok(html.includes('+ New Crew'));
  assert.ok(html.includes('Roster: 2ndcortex-labs'));
  assert.ok(html.includes('id="fleet-railway-pill"'));
  assert.ok(html.includes('id="new-worker-modal"'));
  assert.ok(html.includes('id="nw-flavor"'));
  assert.ok(html.includes('id="doc-preview-modal"'));
  assert.ok(html.includes('id="docs-help-modal"'));
  assert.ok(html.includes('cc-super-docs'));
  assert.ok(html.includes('Roadwork (Corhub / Full Crew)'));
  assert.ok(html.includes('Utility (Bare / empty /workspace)'));
  assert.ok(html.includes('Assign Super'));
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'dashboard HTML must include inline script');
  new Function(scriptMatch[1]);
  // Execute emitted renderMarkdownSafe + formatMdInline directly to verify zero template-literal regex bugs
  const mdIdx = scriptMatch[1].indexOf('const BT = String.fromCharCode(96);');
  const mdEnd = scriptMatch[1].indexOf('function setDocPin(');
  assert.ok(mdIdx > 0 && mdEnd > mdIdx, 'renderMarkdownSafe block found');
  const runMd = new Function('esc', scriptMatch[1].slice(mdIdx, mdEnd) + '\nreturn renderMarkdownSafe;');
  const escFn = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const renderMd = runMd(escFn);
  const renderedMd = renderMd('# Title\n\n- **Bold** and `code` and [link](https://example.com)\n- <script>alert(1)</script>\n\n```\nconst x = 1;\n```');
  assert.ok(renderedMd.includes('<h1>Title</h1>'));
  assert.ok(renderedMd.includes('<strong>Bold</strong>'));
  assert.ok(renderedMd.includes('<code>code</code>'));
  assert.ok(renderedMd.includes('<a href="https://example.com"'));
  assert.ok(!renderedMd.includes('<script>'), 'XSS script tag must be escaped');
  assert.ok(renderedMd.includes('<pre><code>const x = 1;</code></pre>'));

  console.log('Mission Control telemetry & Operator Feedback tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "19. Testing Plan Usage (statusLine 5h/7d), P0-P3 Priority Rationing, Reset Sprint, Boost, 429/exit 43, & Codex rollout usage..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ration-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(tmpDir, 'orchestration-lock.json');
const ticketFile = path.join(tmpDir, 'ag-tickets.json');
const lastSessionFile = path.join(tmpDir, 'last-session.json');
const telemetryFile = path.join(tmpDir, 'telemetry.json');
const feedbackFile = path.join(tmpDir, 'operator-feedback.json');
const policyFile = path.join(tmpDir, 'ration-policy.json');
const sessionFile = `/tmp/cc-session-unit-test-ration-demo-ration.env`;

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-ration';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.AG_TICKET_FILE = ticketFile;
process.env.CLAUDE_LAST_SESSION_FILE = lastSessionFile;
process.env.CLAUDE_TELEMETRY_FILE = telemetryFile;
process.env.OPERATOR_FEEDBACK_FILE = feedbackFile;
process.env.RATION_POLICY_FILE = policyFile;

const { processStatusLinePayload } = await import('./templates/railway-worker/claude-statusline.mjs');
const { evaluateRationing, summarizeTelemetry, readRationPolicy } = await import('./templates/railway-worker/orchestration-control.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bearer = { Authorization: 'Bearer test-secret-token-12345', 'Content-Type': 'application/json' };
const cfHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };

try {
  // 1. Official Claude Code statusLine payload captures exact 5h + 7d plan usage & resets
  const nowSec = Math.floor(Date.now() / 1000);
  const line = processStatusLinePayload({
    model: { display_name: 'Fable 5.2' },
    context_window: { used_percentage: 31.6 },
    rate_limits: {
      five_hour: { used_percentage: 84.5, resets_at: nowSec + 7200 },
      seven_day: { used_percentage: 62.0, resets_at: nowSec + 5 * 86400 },
      seven_day_fable: { used_percentage: 27.5, resets_at: nowSec + 5 * 86400 },
    },
  }, telemetryFile);
  assert.ok(line.includes('5h 85%') && line.includes('7d 62%') && line.includes('fable 28%'));
  const tSnap = summarizeTelemetry(undefined);
  assert.equal(tSnap.claude.planUsage.fableSevenDayPct, 27.5);
  assert.ok(tSnap.claude.planUsage.rateLimitKeys.includes('seven_day_fable'));

  // 2. Conservation mode (5h = 84.5% >= 80%): P3 is deferred (429 RATION_COOLDOWN), P0 is still allowed!
  const setP3 = await fetch(`${base}/orchestration/policy`, {
    method: 'POST',
    headers: cfHeaders,
    body: JSON.stringify({ priority: 'P3' }),
  });
  assert.equal(setP3.status, 200);
  const p3Json = await setP3.json();
  assert.equal(p3Json.rationing.planMode, 'conserve');
  assert.equal(p3Json.rationing.throttled, true);

  const blocked429 = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({ prompt: 'Low-priority background task' }),
  });
  assert.equal(blocked429.status, 429);
  const blockedBody = await blocked429.json();
  assert.equal(blockedBody.error, 'RATION_COOLDOWN');
  assert.equal(blockedBody.priority, 'P3');

  // 3. send-and-wait.sh exits 43 immediately with --no-ration-wait (or long >120s cooldown)
  fs.writeFileSync(sessionFile, `export WORKER_URL="${base}"\nexport WORKER_TOKEN="test-secret-token-12345"\n`, { mode: 0o600 });
  const sw43 = await new Promise((resolve) => {
    const child = spawn('./scripts/send-and-wait.sh', ['--org', 'unit-test-ration', 'demo-ration', 'Should defer', '--no-ration-wait', '--max-wait', '5'], {
      env: { ...process.env, SCL_ORG: 'unit-test-ration', SCL_CF_ACCESS_CLIENT_ID: 'cid', SCL_CF_ACCESS_CLIENT_SECRET: 'csec' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
  assert.equal(sw43.code, 43);
  assert.equal(JSON.parse(sw43.out).error, 'RATION_COOLDOWN');

  // 4. Boost 30m overrides P3 conservation throttle -> 200 OK!
  const boostRes = await fetch(`${base}/orchestration/policy`, {
    method: 'POST',
    headers: cfHeaders,
    body: JSON.stringify({ boostMinutes: 30 }),
  });
  assert.equal(boostRes.status, 200);
  const boostJson = await boostRes.json();
  assert.equal(boostJson.rationing.boosted, true);
  assert.equal(boostJson.rationing.allowed, true);

  // Also test Codex local rollout-*.jsonl telemetry forwarding through expect-prompt
  const codexHome = path.join(tmpDir, 'codex-home');
  const codexDayDir = path.join(codexHome, 'sessions', '2026', '11', '24');
  fs.mkdirSync(codexDayDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDayDir, 'rollout-demo.jsonl'),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 200000,
          total_token_usage: { input_tokens: 30000, output_tokens: 4500, total_tokens: 34500 },
          last_token_usage: { input_tokens: 24000, cached_input_tokens: 16000 },
        },
        rate_limits: {
          primary: { used_percent: 18, resets_at: nowSec + 10800 },
          secondary: { used_percent: 33, resets_at: nowSec + 4 * 86400 },
        },
      },
    }) + '\n'
  );

  // Clear boost, switch to Reset Sprint (<24h left & 7d < 85%) -> P3 opens up automatically with 2x cap!
  await fetch(`${base}/orchestration/policy`, { method: 'POST', headers: cfHeaders, body: JSON.stringify({ clearBoost: true }) });
  processStatusLinePayload({
    rate_limits: {
      five_hour: { used_percentage: 25, resets_at: nowSec + 10800 },
      seven_day: { used_percentage: 55, resets_at: nowSec + 12 * 3600 },
    },
  }, telemetryFile);
  const sprintEval = evaluateRationing({ policy: readRationPolicy(policyFile), telemetry: summarizeTelemetry() });
  assert.equal(sprintEval.planMode, 'sprint');
  assert.equal(sprintEval.allowed, true);
  assert.equal(sprintEval.effectiveMaxTurnsPerHour, 16);

  // 5. Verify Codex rollout usage arrives via expect-prompt when sent
  const expCodex = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({
      prompt: 'Sprint task',
      orchestratorName: 'Codex',
      orchestratorUsage: {
        sessionTokens: { input: 30000, output: 4500, total: 34500 },
        contextPct: 20,
        planUsage: { fiveHourPct: 18, sevenDayPct: 33 },
      },
    }),
  });
  assert.equal(expCodex.status, 200);
  const stAfter = await (await fetch(`${base}/orchestration/status`, { headers: bearer })).json();
  assert.equal(stAfter.telemetry.orchestrator.sessionTokens.total, 34500);
  assert.equal(stAfter.telemetry.orchestrator.planUsage.fiveHourPct, 18);
  assert.equal(stAfter.rationing.planMode, 'sprint');

  console.log('Plan Usage, P0-P3 Priority Rationing, Reset Sprint, Boost, and Codex telemetry tests passed!');
} finally {
  server.close();
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "20. Testing D1 Orderbook & Progress Feed (real SQLite, worker isolation, external ingest, atomic claim, & 60d retention)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');
const worker = workerMod.default;

// Real SQLite-backed D1 adapter using Node 22 built-in node:sqlite
function createD1SqliteAdapter() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schemaSql);
  return {
    sqlite,
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async first() {
          const ps = sqlite.prepare(sql);
          return ps.get(...bound) ?? null;
        },
        async all() {
          const ps = sqlite.prepare(sql);
          return { results: ps.all(...bound) };
        },
        async run() {
          const ps = sqlite.prepare(sql);
          const info = ps.run(...bound);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      };
      return stmt;
    },
  };
}

const db = createD1SqliteAdapter();
const baseSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ingestToken = 'ext_webhook_secret_token_999';
const tokSite = await workerMod.deriveWorkerToken(baseSecret, 'web-factory');
const tokOther = await workerMod.deriveWorkerToken(baseSecret, 'other-worker');

const env = {
  DB: db,
  CF_ACCOUNT_ID: 'acct-123',
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  CF_API_TOKEN: 'cf-tok',
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  MCP_BASE_SECRET: baseSecret,
  ORDERBOOK_INGEST_TOKEN: ingestToken,
};

// 1. External webhook ingests two orders (P2 then P0) + tests external_ref idempotency
const r1 = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/orders', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Normal site build', priority: 2, external_ref: 'crm-101', payload: { client: 'Beta' } }),
}), env);
assert.equal(r1.status, 201);
const o1 = (await r1.json()).order;
assert.equal(o1.status, 'queued');

const r1Dup = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/orders', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Normal site build', priority: 2, external_ref: 'crm-101' }),
}), env);
assert.equal(r1Dup.status, 200);
const o1Dup = await r1Dup.json();
assert.equal(o1Dup.deduplicated, true);
assert.equal(o1Dup.order.id, o1.id);

const r2 = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/orders', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Urgent VIP site', priority: 0, payload: { client: 'Acme' } }),
}), env);
assert.equal(r2.status, 201);
const o2 = (await r2.json()).order;

// 2. Strict per-worker isolation: other-worker token CANNOT claim or view web-factory's orders
const crossClaim = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/orders/claim', {
  method: 'POST',
  headers: { Authorization: `Bearer ${tokOther}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ claimed_by: 'other-worker' }),
}), env);
assert.equal(crossClaim.status, 403);

// 3. Atomic priority claim by web-factory gets P0 first, then P2, then null
const c1 = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/orders/claim', {
  method: 'POST',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ claimed_by: 'codex-mini' }),
}), env);
assert.equal(c1.status, 200);
const claimed1 = (await c1.json()).order;
assert.equal(claimed1.id, o2.id);
assert.equal(claimed1.status, 'claimed');

// 4. Post progress update (auto-moves claimed -> in_progress & redacts tokens) + query per-slug AND cross-fleet
const pPost = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/progress', {
  method: 'POST',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ order_id: o2.id, phase: 'building', percent: 55, summary: 'Built hero section (no github_pat_SECRET999 leak)' }),
}), env);
assert.equal(pPost.status, 201);
const pCreated = (await pPost.json()).progress;
assert.equal(pCreated.percent, 55);
assert.ok(pCreated.summary.includes('[REDACTED]') && !pCreated.summary.includes('SECRET999'));

// Worker-scoped progress query
const wpRes = await worker.fetch(new Request(`https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/progress?order_id=${o2.id}`, {
  headers: { Authorization: `Bearer ${tokSite}` },
}), env);
assert.equal(wpRes.status, 200);
const wpJson = await wpRes.json();
assert.ok(wpJson.progress.length >= 2);
assert.equal(wpJson.retentionDays, 60);

// Cross-fleet progress query (admin token)
const allProgRes = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/progress?limit=20', {
  headers: { Authorization: `Bearer ${ingestToken}` },
}), env);
assert.equal(allProgRes.status, 200);
const allProg = await allProgRes.json();
assert.ok(allProg.progress.some((p) => p.order_id === o2.id && p.phase === 'building'));

// Complete the order via PATCH
const compRes = await worker.fetch(new Request(`https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/orders/${o2.id}`, {
  method: 'PATCH',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'completed', result_summary: 'Deployed to acme.example.com', result: { url: 'https://acme.example.com' } }),
}), env);
assert.equal(compRes.status, 200);
assert.equal((await compRes.json()).order.status, 'completed');

// 5. 60-day retention prune deletes >60d progress & completed orders, preserves >60d queued orders & recent records
const oldIso = new Date(Date.now() - 65 * 24 * 60 * 60 * 1000).toISOString();
db.sqlite.prepare("INSERT INTO work_orders (id, worker_slug, title, priority, status, created_at, updated_at) VALUES ('ord_old_done', 'web-factory', 'Old done', 2, 'completed', ?, ?)").run(oldIso, oldIso);
db.sqlite.prepare("INSERT INTO work_orders (id, worker_slug, title, priority, status, created_at, updated_at) VALUES ('ord_old_queued', 'web-factory', 'Old still queued', 2, 'queued', ?, ?)").run(oldIso, oldIso);
db.sqlite.prepare("INSERT INTO progress_updates (worker_slug, order_id, phase, summary, created_at) VALUES ('web-factory', 'ord_old_done', 'done', 'Old progress', ?)").run(oldIso);

const pruneStats = await obMod.pruneExpiredRecords(db, 60);
assert.equal(pruneStats.deletedOrders, 1);
assert.equal(pruneStats.deletedProgress, 1);
assert.equal(db.sqlite.prepare("SELECT id FROM work_orders WHERE id = 'ord_old_done'").get(), undefined);
assert.ok(db.sqlite.prepare("SELECT id FROM work_orders WHERE id = 'ord_old_queued'").get(), 'queued orders must not be pruned');
assert.ok(db.sqlite.prepare("SELECT id FROM work_orders WHERE id = ?").get(o2.id), 'recent completed order must remain');

console.log('D1 Orderbook, Progress Feed, isolation, & 60-day retention tests passed!');
NODE_EOF

echo "21. Testing super-docs.sh (sparse clones, scaffold, hydrate, secret guard, rebase-retry), roster-discover.sh, & Dispatch bonuses..."
SUPER_TEST_DIR="$(mktemp -d)"
trap 'rm -rf "${SUPER_TEST_DIR}"' EXIT
git init --bare -b main "${SUPER_TEST_DIR}/remote.git" >/dev/null 2>&1
git clone "${SUPER_TEST_DIR}/remote.git" "${SUPER_TEST_DIR}/seed" >/dev/null 2>&1
cp -R templates/super-docs-skeleton/. "${SUPER_TEST_DIR}/seed/"
mkdir -p "${SUPER_TEST_DIR}/seed/crews"
touch "${SUPER_TEST_DIR}/seed/crews/.gitkeep"
git -C "${SUPER_TEST_DIR}/seed" config user.name "Test"
git -C "${SUPER_TEST_DIR}/seed" config user.email "test@example.com"
git -C "${SUPER_TEST_DIR}/seed" add -A
git -C "${SUPER_TEST_DIR}/seed" commit -m "Initial starter" >/dev/null
git -C "${SUPER_TEST_DIR}/seed" push -u origin main >/dev/null 2>&1

export SCL_SUPER_DOCS_REPO="${SUPER_TEST_DIR}/remote.git"
export SCL_SUPER_DOCS_CACHE_DIR="${SUPER_TEST_DIR}/cache"

# Scaffold alpha & beta into isolated per-slug sparse clones
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh scaffold alpha >/dev/null
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh scaffold beta >/dev/null

ALPHA_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh path alpha)"
BETA_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh path beta)"
[ -f "${ALPHA_DIR}/northstar.md" ] && [ -f "${ALPHA_DIR}/manifesto.md" ] && [ -f "${ALPHA_DIR}/PLAYBOOK_local.md" ]
[ ! -d "$(dirname "${ALPHA_DIR}")/beta" ] || { echo "ERROR: sparse checkout leaked beta into alpha clone" >&2; exit 1; }

# Add a nested working note and verify hydrate reads shared/PLAYBOOK.md + canonical files + notes/**
printf '# Extra Spec\nUnique note marker 9482\n' > "${ALPHA_DIR}/notes/spec.md"
# First verify dirty-worktree guard blocks hydrate with exit 3
set +e
SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh hydrate alpha --no-live >/dev/null 2>&1
DIRTY_RC=$?
set -e
[ "${DIRTY_RC}" -eq 3 ] || { echo "ERROR: expected exit 3 on dirty worktree, got ${DIRTY_RC}" >&2; exit 1; }

# Verify secret guard blocks accidental API key commit with exit 4
printf 'leaked=ghp_1234567890abcdef1234567890abcdef1234\n' > "${ALPHA_DIR}/notes/bad.md"
set +e
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh save alpha "should fail" >/dev/null 2>&1
SEC_RC=$?
set -e
[ "${SEC_RC}" -eq 4 ] || { echo "ERROR: expected exit 4 from secret guard, got ${SEC_RC}" >&2; exit 1; }
rm -f "${ALPHA_DIR}/notes/bad.md"

# Simulate concurrent push from beta before alpha saves (must auto-rebase and push cleanly!)
printf '\n- Beta update\n' >> "${BETA_DIR}/HANDOFF.md"
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh save beta "concurrent beta handoff" >/dev/null
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh save alpha "add alpha note" >/dev/null

HYDRATE_OUT="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh hydrate alpha --no-live)"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "Roster Super Playbook"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/northstar.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/manifesto.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/charter.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/PLAYBOOK_local.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "Unique note marker 9482"

# Test 2-tier Project (northstar/manifesto/geometry) -> Multi-Crew (projects/<project>/crews/<crew>/)
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh project-scaffold acme >/dev/null
ACME_PROJ_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh project-path acme)"
[ -f "${ACME_PROJ_DIR}/northstar.md" ] && [ -f "${ACME_PROJ_DIR}/manifesto.md" ] && [ -f "${ACME_PROJ_DIR}/geometry.md" ]
printf '\n## Plane: api-core\n- Tech Stack: Go 1.24 + Postgres\n' >> "${ACME_PROJ_DIR}/geometry.md"
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh project-save acme "define api-core plane" >/dev/null

SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh --project acme scaffold api-core >/dev/null
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh --project acme scaffold web-ui >/dev/null

API_CORE_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh --project acme path api-core)"
[ -f "${API_CORE_DIR}/charter.md" ] && [ -f "${API_CORE_DIR}/BRIEF.md" ] && [ -f "${API_CORE_DIR}/HANDOFF.md" ]
[ ! -f "${API_CORE_DIR}/northstar.md" ] || { echo "ERROR: nested crew should not duplicate northstar.md" >&2; exit 1; }
[ ! -d "$(dirname "${API_CORE_DIR}")/web-ui" ] || { echo "ERROR: sparse cone leaked sibling crew web-ui into api-core clone" >&2; exit 1; }

# Verify auto-discovery WITHOUT --project flag on a fresh cache pulls parent project docs + crew charter
rm -rf "${SUPER_TEST_DIR}/cache"/*/api-core
AUTO_HYDRATE="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh hydrate api-core --no-live)"
printf '%s' "${AUTO_HYDRATE}" | grep -Fq "FILE: projects/acme/geometry.md"
printf '%s' "${AUTO_HYDRATE}" | grep -Fq "Tech Stack: Go 1.24 + Postgres"
printf '%s' "${AUTO_HYDRATE}" | grep -Fq "FILE: projects/acme/crews/api-core/charter.md"
PROJ_HYDRATE="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh project-hydrate acme)"
printf '%s' "${PROJ_HYDRATE}" | grep -Fq "api-core:"
printf '%s' "${PROJ_HYDRATE}" | grep -Fq "web-ui:"
unset SCL_SUPER_DOCS_REPO SCL_SUPER_DOCS_CACHE_DIR

# Verify Dispatch docs.mjs 2-tier indexing & preview (projects/<project>/crews/<slug> + @project/* + flat fallback)
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { listFleetWorkerDocs, getWorkerDocContent, resetDocsCache } from './templates/fleet-dashboard/docs.mjs';

resetDocsCache();
const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/git/trees/main?recursive=1')) {
    return new Response(JSON.stringify({
      tree: [
        { type: 'blob', path: 'projects/acme/northstar.md' },
        { type: 'blob', path: 'projects/acme/manifesto.md' },
        { type: 'blob', path: 'projects/acme/geometry.md' },
        { type: 'blob', path: 'projects/acme/crews/api-core/charter.md' },
        { type: 'blob', path: 'projects/acme/crews/api-core/HANDOFF.md' },
        { type: 'blob', path: 'crews/solo-ops/BRIEF.md' },
      ],
    }), { status: 200 });
  }
  if (u.includes('/contents/projects/acme/geometry.md')) {
    return new Response('# Project Geometry\n## Plane: api-core\n', { status: 200 });
  }
  if (u.includes('/contents/projects/acme/crews/api-core/charter.md')) {
    return new Response('# Crew Charter — api-core\n', { status: 200 });
  }
  return new Response('Not found', { status: 404 });
};
try {
  const env = { SUPER_DOCS_REPO: '2ndcortex-labs/super-docs', SUPER_DOCS_RO_TOKEN: 'ghp_dummy' };
  const idx = await listFleetWorkerDocs(env, { forceFresh: true });
  assert.equal(idx.enabled, true);
  assert.deepEqual(idx.projects.acme.crews, ['api-core']);
  const apiDocs = idx.bySlug['api-core'];
  assert.ok(apiDocs.some((d) => d.relPath === 'charter.md' && d.path === 'projects/acme/crews/api-core/charter.md'));
  assert.ok(apiDocs.some((d) => d.relPath === '@project/geometry.md' && d.path === 'projects/acme/geometry.md' && d.scope === 'project'));
  assert.ok(idx.bySlug['solo-ops'].some((d) => d.relPath === 'BRIEF.md' && d.path === 'crews/solo-ops/BRIEF.md'));

  const geom = await getWorkerDocContent(env, 'api-core', '@project/geometry.md');
  assert.match(geom.content, /Plane: api-core/);
  const ch = await getWorkerDocContent(env, 'api-core', 'charter.md');
  assert.match(ch.content, /Crew Charter — api-core/);
  await assert.rejects(() => getWorkerDocContent(env, 'solo-ops', '@project/geometry.md'), /not found/i);
} finally {
  globalThis.fetch = origFetch;
  resetDocsCache();
}
NODE_EOF

# Verify roster-discover.sh + Dispatch Dashboard bonuses (SUPER_DOCS_REPO, staleOrder, Assign Super, Alerts, Payload drawer)
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import worker from './templates/fleet-dashboard/worker.mjs';
import * as obMod from './templates/fleet-dashboard/orderbook.mjs';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schemaSql);
  return {
    sqlite,
    prepare(sql) {
      let args = [];
      const stmt = sqlite.prepare(sql);
      return {
        bind(...b) { args = b; return this; },
        async first() { return stmt.get(...args) ?? null; },
        async all() { return { results: stmt.all(...args) }; },
        async run() {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      };
    },
  };
}

const db = makeD1();
const staleTs = new Date(Date.now() - 25 * 60 * 1000).toISOString();
db.sqlite.prepare(
  "INSERT INTO work_orders (id, worker_slug, title, priority, status, payload_json, created_at, updated_at, claimed_at, claimed_by) VALUES ('ord_stale1', 'demo-site', 'Build landing', 1, 'in_progress', '{\"url\":\"https://preview.example\"}', ?, ?, ?, 'Codex · Mac-Mini')"
).run(staleTs, staleTs, staleTs);

const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/cfd_tunnel')) {
    return new Response(JSON.stringify({ success: true, result: [{ id: 't1', name: 'rw-demo-site', status: 'healthy' }] }), { status: 200 });
  }
  if (u.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
  if (u.endsWith('/orchestration/status')) {
    return new Response(JSON.stringify({
      ok: true,
      state: 'idle',
      claudeActivity: 'idle',
      orchestrationPaused: false,
      telemetry: { orchestrator: { name: 'Codex · Mac-Mini', lastSentAt: staleTs }, claude: { lastReplyAt: staleTs } },
    }), { status: 200 });
  }
  if (u.endsWith('/github-auth/status')) return new Response(JSON.stringify({ ok: true, connected: true, account: 'bot' }), { status: 200 });
  return new Response('{}', { status: 404 });
};

const env = {
  CF_ACCOUNT_ID: 'acc',
  CF_DOMAIN: 'mytunnels.fyi',
  CF_API_TOKEN: 'tok',
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  MCP_BASE_SECRET: 'base-secret-test',
  ORG_NAME: '2ndcortex-labs',
  SUPER_DOCS_REPO: 'https://github.com/2ndcortex-labs/super-docs.git',
  DB: db,
};

try {
  const fleetRes = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/fleet', {
    headers: { 'cf-access-jwt-assertion': 'test-jwt' },
  }), env);
  assert.equal(fleetRes.status, 200);
  const fleet = await fleetRes.json();
  assert.equal(fleet.superDocsRepo, '2ndcortex-labs/super-docs');
  assert.equal(fleet.workers.length, 1);
  const w = fleet.workers[0];
  assert.equal(w.urls.docs, 'https://github.com/2ndcortex-labs/super-docs/tree/main/crews/demo-site');
  assert.equal(w.urls.handoff, 'https://github.com/2ndcortex-labs/super-docs/blob/main/crews/demo-site/HANDOFF.md');
  assert.ok(w.staleOrder && w.staleOrder.orderId === 'ord_stale1' && w.staleOrder.silentMinutes >= 24);
  assert.equal(fleet.attentionCount, 1, 'stale order must increment attentionCount');

  const htmlRes = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/', {
    headers: { 'cf-access-jwt-assertion': 'test-jwt' },
  }), env);
  const html = await htmlRes.text();
  assert.ok(html.includes('CC Dispatch'));
  assert.ok(html.includes('alerts-toggle-btn'));
  assert.ok(html.includes('data-copy-pickup'));
  assert.ok(html.includes('data-open-ob-slug'));
  assert.ok(html.includes('Payload JSON'));
  assert.ok(html.includes('Result JSON'));
  // Syntax-check rendered client <script> so template-literal escaping bugs never ship
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1].length > 100, 'dashboard HTML must include client script');
  new Function(scriptMatch[1]);
} finally {
  globalThis.fetch = origFetch;
}

// Test roster-discover.sh against a real local HTTP mock
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    org: 'demo-org',
    roster: 'demo-org',
    domain: 'mytunnels.fyi',
    superDocsRepo: 'demo-org/super-docs',
    onlineCount: 1,
    totalCount: 1,
    workers: [{ slug: 'demo-site', online: true, claudeActivity: 'idle', rationing: { priority: 'P1' }, orderbook: { queuedCount: 2, activeOrder: null }, urls: { terminal: 'https://demo-site.mytunnels.fyi/terminal' } }],
  }));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
try {
  const { stdout: out } = await execFileAsync('./scripts/roster-discover.sh', [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SCL_SECRET_PROVIDER: 'shell',
      SCL_CF_DOMAIN: 'mytunnels.fyi',
      SCL_DISPATCH_URL: `http://127.0.0.1:${port}`,
    },
  });
  assert.ok(out.includes('demo-site') && out.includes('2 queued') && out.includes('demo-org/super-docs'));
} finally {
  srv.close();
}

console.log('super-docs.sh, roster-discover.sh, and Dispatch bonus tests passed!');
NODE_EOF

echo "22. Testing crew billing modes (interactive/anthropic-api/openrouter), OAuth parking, cost capture, & API rationing bypass..."
TMP_BILL_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_BILL_DIR}"' EXIT
mkdir -p "${TMP_BILL_DIR}/ws/corhub/nexus" "${TMP_BILL_DIR}/cfg/skills/cc-orchestration-barge"
printf '{"oauth":"fake"}\n' > "${TMP_BILL_DIR}/cfg/.credentials.json"
printf '# old\n' > "${TMP_BILL_DIR}/cfg/skills/cc-orchestration-barge/SKILL.md"
printf '#!/bin/sh\nprintf "ARGS:%%s\\n" "$*"\n' > "${TMP_BILL_DIR}/fake-claude"
chmod +x "${TMP_BILL_DIR}/fake-claude"

# Extract configure_claude_hooks and verify OpenRouter mode parks .credentials.json, sets remoteControlAtStartup=false, and removes legacy skills
HOOK_FN_FILE="${TMP_BILL_DIR}/hook-fn.sh"
awk '/^configure_claude_hooks\(\)/{f=1} f{print} f && /^NODE_EOF$/{seen=1} seen && /^}$/{exit}' templates/railway-worker/entrypoint.sh > "${HOOK_FN_FILE}"
CLAUDE_CONFIG_DIR="${TMP_BILL_DIR}/cfg" ANTHROPIC_BASE_URL="https://openrouter.ai/api" ANTHROPIC_AUTH_TOKEN="sk-or-test" ANTHROPIC_API_KEY="" \
  bash -c "source '${HOOK_FN_FILE}'; configure_claude_hooks"
[ ! -f "${TMP_BILL_DIR}/cfg/.credentials.json" ] || { echo "ERROR: .credentials.json must be parked in OpenRouter mode" >&2; exit 1; }
[ -f "${TMP_BILL_DIR}/cfg/.credentials.json.paused" ] || { echo "ERROR: .credentials.json.paused missing" >&2; exit 1; }
[ ! -d "${TMP_BILL_DIR}/cfg/skills/cc-orchestration-barge" ] || { echo "ERROR: legacy skill dir must be removed" >&2; exit 1; }
[ -f "${TMP_BILL_DIR}/cfg/skills/cc-super-pause/SKILL.md" ] && [ -f "${TMP_BILL_DIR}/cfg/skills/cc-super-resume/SKILL.md" ]

# Verify cc-launch skips --remote-control in OpenRouter mode even if credentials exist
OR_LAUNCH="$(WORKSPACE_DIR="${TMP_BILL_DIR}/ws" CLAUDE_CONFIG_DIR="${TMP_BILL_DIR}/cfg" CLAUDE_BIN="${TMP_BILL_DIR}/fake-claude" \
  ANTHROPIC_BASE_URL="https://openrouter.ai/api" ANTHROPIC_AUTH_TOKEN="sk-or-test" ANTHROPIC_API_KEY="" \
  ./templates/railway-worker/cc-launch 2>&1)"
printf '%s' "${OR_LAUNCH}" | grep -Fq "Billing mode: openrouter"
! printf '%s' "${OR_LAUNCH}" | grep -Fq -- "--remote-control"

# Verify switching back to interactive restores .credentials.json and re-enables remoteControlAtStartup
CLAUDE_CONFIG_DIR="${TMP_BILL_DIR}/cfg" ANTHROPIC_BASE_URL="" ANTHROPIC_AUTH_TOKEN="" ANTHROPIC_API_KEY="" CLAUDE_CODE_OAUTH_TOKEN="" \
  bash -c "source '${HOOK_FN_FILE}'; configure_claude_hooks"
[ -f "${TMP_BILL_DIR}/cfg/.credentials.json" ] || { echo "ERROR: .credentials.json must be restored in interactive mode" >&2; exit 1; }
[ ! -f "${TMP_BILL_DIR}/cfg/.credentials.json.paused" ]

node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectWorkerBilling, evaluateRationing, readTelemetry } from './templates/railway-worker/orchestration-control.mjs';
import { processStatusLinePayload } from './templates/railway-worker/claude-statusline.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bill-test-'));
try {
  const bInt = detectWorkerBilling({}, tmpDir);
  assert.equal(bInt.mode, 'interactive');
  assert.equal(bInt.isApiBilled, false);

  const bApi = detectWorkerBilling({ ANTHROPIC_API_KEY: 'sk-ant-test' }, tmpDir);
  assert.equal(bApi.mode, 'anthropic-api');
  assert.equal(bApi.isApiBilled, true);

  const bOr = detectWorkerBilling({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: 'sk-or-test', ANTHROPIC_API_KEY: '' }, tmpDir);
  assert.equal(bOr.mode, 'openrouter');
  assert.equal(bOr.isApiBilled, true);
  assert.equal(bOr.providerHost, 'openrouter.ai');

  // Verify statusLine captures cost.total_cost_usd and prints OR cost
  const telFile = path.join(tmpDir, 'telemetry.json');
  process.env.ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';
  process.env.ANTHROPIC_AUTH_TOKEN = 'sk-or-test';
  process.env.ANTHROPIC_API_KEY = '';
  const line = processStatusLinePayload({
    model: { display_name: 'Claude Sonnet' },
    context_window: { used_percentage: 22 },
    cost: { total_cost_usd: 0.42 },
  }, telFile);
  assert.ok(line.includes('OR $0.42'), `expected OR $0.42 in '${line}'`);
  assert.equal(readTelemetry(telFile).claude.sessionCostUsd, 0.42);

  // Verify evaluateRationing bypasses consumer hard_cap / conservation on API-billed workers
  const rat = evaluateRationing({
    policy: { priority: 'P3', maxTurnsPerHour: 0, maxTokensPerHour: 0, boostUntil: '' },
    telemetry: { claude: { planUsage: { fiveHourPct: 99, sevenDayPct: 99 } }, rolling: { turns1h: 50, tokens1h: 0 } },
    billing: bOr,
  });
  assert.equal(rat.planMode, 'api_payg');
  assert.equal(rat.allowed, true);
} finally {
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log('Worker billing modes, OAuth parking, cost capture, and API rationing bypass tests passed!');
NODE_EOF

echo "23. Verifying context-aware /terminal status bar, auto-launch, safety guards, and ?raw=1 escape hatch..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-term-test-'));
const claudeDir = path.join(tmpDir, 'claude');
const wsDir = path.join(tmpDir, 'ws');
fs.mkdirSync(claudeDir, { recursive: true });
fs.mkdirSync(path.join(wsDir, 'corhub/nexus'), { recursive: true });
fs.writeFileSync(path.join(wsDir, 'corhub/nexus/.gitkeep'), '');

const tmuxLogFile = path.join(tmpDir, 'tmux.log');
const scenarioFile = path.join(tmpDir, 'scenario.json');
const mockTmux = path.join(tmpDir, 'mock-tmux');
const mockPs = path.join(tmpDir, 'mock-ps');

fs.writeFileSync(mockTmux, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
if (args[0] === 'list-panes') {
  if (!scenario.paneLine) process.exit(1);
  process.stdout.write(scenario.paneLine + '\\n');
  process.exit(0);
}
if (args[0] === 'capture-pane') {
  process.stdout.write((scenario.capture || '') + '\\n');
  process.exit(0);
}
if (args[0] === 'send-keys') {
  fs.appendFileSync(${JSON.stringify(tmuxLogFile)}, JSON.stringify(args) + '\\n');
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

fs.writeFileSync(mockPs, `#!/usr/bin/env node
const fs = require('node:fs');
const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
process.stdout.write((scenario.psOut || '') + '\\n');
process.exit(0);
`, { mode: 0o755 });

// Mock ttyd backend
const mockTtyd = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('RAW_TTYD_OK:' + req.url);
});
await new Promise((resolve) => mockTtyd.listen(0, '127.0.0.1', resolve));
const ttydPort = mockTtyd.address().port;

process.env.MCP_BEARER_TOKEN = 'term-test-token';
process.env.PROJECT_SLUG = 'term-demo';
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.WORKSPACE_DIR = wsDir;
process.env.TMUX_BIN = mockTmux;
process.env.PS_BIN = mockPs;
process.env.TTYD_PORT = String(ttydPort);
process.env.TERMINAL_AUTOLAUNCH_DEBOUNCE_MS = '60000';
process.env.GH_BIN = '/bin/false';

const gwMod = await import('./templates/railway-worker/gateway.mjs?termtest=' + Date.now());
const gwServer = gwMod.server;
await new Promise((resolve) => gwServer.listen(0, '127.0.0.1', resolve));
const gwPort = gwServer.address().port;
const baseUrl = `http://127.0.0.1:${gwPort}`;
const authHeaders = { 'CF-Access-Jwt-Assertion': 'test-jwt' };

function readTmuxLog() {
  if (!fs.existsSync(tmuxLogFile)) return [];
  return fs.readFileSync(tmuxLogFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function clearTmuxLog() {
  if (fs.existsSync(tmuxLogFile)) fs.unlinkSync(tmuxLogFile);
}

try {
  // Case 1: Idle shell + interactive authenticated + lastSessionId -> GET /terminal auto-sends cc-launch (auto-resumes!)
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), '{}');
  fs.writeFileSync(path.join(claudeDir, 'last-session.json'), JSON.stringify({ sessionId: 'sess-abc-123' }));
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|bash|/workspace/corhub/nexus|100',
    capture: 'root@box:/workspace/corhub/nexus# ',
    psOut: '100 1 bash /bin/bash',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();

  const termRes = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termRes.status, 200);
  const termHtml = await termRes.text();
  assert.ok(termHtml.includes('id="bar"'), 'wrapper should render status bar');
  assert.ok(termHtml.includes('id="tip-box"'), 'wrapper should include instant hover tooltip box');
  assert.ok(termHtml.includes('id="model-effort-btn"'), 'wrapper should include model/effort switcher button');
  assert.ok(termHtml.includes('id="me-popover"'), 'wrapper should include model/effort popover');
  assert.ok(termHtml.includes('id="ctx-pill"') && termHtml.includes('id="ctx-popover"') && termHtml.includes('id="ctx-compact-btn"') && termHtml.includes('400000') && termHtml.includes('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'), 'wrapper should include clickable Ctx popover with /compact and 400k auto-compact instructions');
  assert.ok(termHtml.includes('🛣️ Get On Road') && termHtml.includes('🔄 Get Back On Road'), 'wrapper should include Get On Road and Get Back On Road states');
  assert.ok(termHtml.includes('id="sugg-btn"'), 'wrapper should include prompt suggestions toggle');
  assert.ok(termHtml.includes('id="prompt-primary-btn"') && termHtml.includes('id="prompts-menu-btn"'), 'wrapper should include context-aware quick prompt controls');
  assert.ok(termHtml.includes('id="help-btn"'), 'wrapper should include ? help button');
  assert.ok(termHtml.includes('id="help-backdrop"'), 'wrapper should include help guide dialog');
  assert.ok(termHtml.includes('id="help-snapshot"') && termHtml.includes('id="help-full-prompt"') && termHtml.includes('id="help-copy-full-btn"'), 'wrapper should include dynamic help snapshot and full prompt copy box');
  assert.ok(termHtml.includes('👷 Assign Super') && termHtml.includes('Super, take the lead on '), 'wrapper should use Assign Super label and Super prompt');
  assert.ok(termHtml.includes('src="/terminal/?embed=1"'), 'wrapper should embed raw ttyd');
  assert.ok(termHtml.includes('href="/terminal/?raw=1"'), 'wrapper should include Raw escape hatch link');
  assert.ok(termHtml.includes('Auto-resuming last Claude session'), 'wrapper should announce auto-resume');

  // Verify embedded client JS parses cleanly with zero syntax errors
  const scriptMatch = termHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'terminal wrapper should contain inline script');
  new Function(scriptMatch[1]);

  const log1 = readTmuxLog();
  assert.equal(log1.length, 2, 'expected send-keys -l + Enter');
  assert.equal(log1[0][log1[0].length - 1], 'cc-launch');
  assert.equal(log1[1][log1[1].length - 1], 'Enter');

  // Case 2: Debounce prevents double-send on immediate refresh
  clearTmuxLog();
  const termRes2 = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termRes2.status, 200);
  assert.equal(readTmuxLog().length, 0, 'debounce should prevent double-sending cc-launch');

  // Case 3: Idle shell + interactive unauthenticated -> sends claude auth login && cc-launch
  fs.unlinkSync(path.join(claudeDir, '.credentials.json'));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  const termResLogin = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termResLogin.status, 200);
  const logLogin = readTmuxLog();
  assert.equal(logLogin.length, 2);
  assert.equal(logLogin[0][logLogin[0].length - 1], 'claude auth login && cc-launch');

  // Case 4: Idle shell + OpenRouter API mode (no .credentials.json) -> sends cc-launch (NOT auth login)
  process.env.ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';
  process.env.ANTHROPIC_AUTH_TOKEN = 'sk-or-test';
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  const logOr = readTmuxLog();
  assert.equal(logOr.length, 2);
  assert.equal(logOr[0][logOr[0].length - 1], 'cc-launch');
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_AUTH_TOKEN;

  // Case 5: Partial half-typed input on shell prompt -> auto-launch backs off
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), '{}');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|bash|/workspace/corhub/nexus|100',
    capture: 'root@box:/workspace/corhub/nexus# git st',
    psOut: '100 1 bash /bin/bash',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(readTmuxLog().length, 0, 'partial input must block auto-launch');

  // Case 6: Claude already running (child process) -> auto-launch sends NOTHING and POST /terminal/launch returns 409
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|node|/workspace/corhub/nexus|100',
    capture: 'Claude Code >',
    psOut: '100 1 bash /bin/bash\n200 100 node node /usr/local/bin/claude --remote-control',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(readTmuxLog().length, 0, 'running Claude must never receive auto-launch keys');

  // Verify terminal wrapper HTML includes preview popover and valid inline JS
  const termPreviewRes = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termPreviewRes.status, 200);
  const termPreviewHtml = await termPreviewRes.text();
  assert.ok(termPreviewHtml.includes('id="preview-btn"'), 'terminal bar should include Preview button');
  assert.ok(termPreviewHtml.includes('id="preview-popover"'), 'terminal bar should include Preview popover');
  const termScriptMatch = termPreviewHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(termScriptMatch && termScriptMatch[1], 'terminal wrapper should include inline script');
  new Function(termScriptMatch[1]);

  process.env.ORG_NAME = 'demo-org';
  process.env.GCP_PROJECT_ID = 'demo-gcp-proj';
  const termPreviewDir = path.join(wsDir, 'preview');
  fs.mkdirSync(termPreviewDir, { recursive: true });
  fs.writeFileSync(path.join(termPreviewDir, 'demo.html'), '<h1>Demo</h1>');
  const stRes = await fetch(`${baseUrl}/terminal/status?refresh=1`, { headers: authHeaders });
  assert.equal(stRes.status, 200);
  const stData = await stRes.json();
  assert.equal(stData.terminal.paneStatus, 'claude_running');
  assert.equal(stData.lastSessionId, 'sess-abc-123');
  assert.equal(stData.orgMeta.orgName, 'demo-org');
  assert.equal(stData.orgMeta.gcpProject, 'demo-gcp-proj');
  assert.equal(stData.orgMeta.superRuntimeRepoUrl, 'https://github.com/demo-org/cc-super');
  assert.equal(stData.terminal.needsResumeChecks, false, 'uninitialized nexus should show Get On Road, not needsResumeChecks');
  assert.ok(stData.preview && Array.isArray(stData.preview.files), '/terminal/status should include preview summary');
  assert.ok(stData.preview.files.some((f) => f.name === 'demo.html' && f.urlPath === '/__files/demo.html'), '/terminal/status should list files in /workspace/preview/');
  fs.unlinkSync(path.join(termPreviewDir, 'demo.html'));

  // Initialized nexus with no turn since boot -> needsResumeChecks=true (Get Back On Road)
  fs.writeFileSync(path.join(wsDir, 'corhub/nexus/CLAUDE.md'), '# nexus\n');
  const stResumed = await (await fetch(`${baseUrl}/terminal/status`, { headers: authHeaders })).json();
  assert.equal(stResumed.terminal.nexusInitialized, true);
  assert.equal(stResumed.terminal.needsResumeChecks, true, 'initialized nexus without post-boot turn should set needsResumeChecks=true');

  // After a post-boot turn recorded in telemetry -> needsResumeChecks=false (hidden)
  fs.writeFileSync(path.join(claudeDir, 'telemetry.json'), JSON.stringify({
    claude: { lastTurnStartedAt: new Date(Date.now() + 60000).toISOString() },
  }));
  const stRolling = await (await fetch(`${baseUrl}/terminal/status`, { headers: authHeaders })).json();
  assert.equal(stRolling.terminal.needsResumeChecks, false, 'after post-boot turn needsResumeChecks should clear to false');
  fs.unlinkSync(path.join(wsDir, 'corhub/nexus/CLAUDE.md'));
  fs.unlinkSync(path.join(claudeDir, 'telemetry.json'));
  delete process.env.ORG_NAME;
  delete process.env.GCP_PROJECT_ID;

  const conflictRes = await fetch(`${baseUrl}/terminal/launch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ mode: 'auto' }),
  });
  assert.equal(conflictRes.status, 409, 'launching while Claude is running should return 409');

  // Case 7: ?raw=1 escape hatch skips wrapper AND skips auto-launch
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|bash|/workspace/corhub/nexus|100',
    capture: 'root@box:/workspace/corhub/nexus# ',
    psOut: '100 1 bash /bin/bash',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  const rawRedirect = await fetch(`${baseUrl}/terminal?raw=1`, { headers: authHeaders, redirect: 'manual' });
  assert.equal(rawRedirect.status, 302);
  assert.equal(rawRedirect.headers.get('location'), '/terminal/?raw=1');
  assert.equal(readTmuxLog().length, 0, '?raw=1 redirect must not auto-launch');

  const rawRes = await fetch(`${baseUrl}/terminal/?raw=1`, { headers: authHeaders });
  assert.equal(rawRes.status, 200);
  assert.equal(await rawRes.text(), 'RAW_TTYD_OK:/terminal/');
  assert.equal(readTmuxLog().length, 0, '/terminal/?raw=1 must not auto-launch');

  // Case 8: POST /terminal/launch CSRF guard + fresh mode
  const noCsrf = await fetch(`${baseUrl}/terminal/launch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'fresh' }),
  });
  assert.equal(noCsrf.status, 403, 'browser POST /terminal/launch must require X-Requested-With: fetch');

  const freshRes = await fetch(`${baseUrl}/terminal/launch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ mode: 'fresh' }),
  });
  assert.equal(freshRes.status, 200);
  const freshLog = readTmuxLog();
  assert.equal(freshLog.length, 2);
  assert.equal(freshLog[0][freshLog[0].length - 1], 'cc-launch --fresh');

  // Case 9: POST /terminal/prompt & POST /terminal/claude-settings (model/effort + promptSuggestionEnabled)
  // Refuses /terminal/prompt when Claude is NOT running (shell_idle)
  const promptWhileShell = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ prompt: 'Run launch checks' }),
  });
  assert.equal(promptWhileShell.status, 409, 'quick prompt must return 409 when Claude is not running');

  // Switch scenario to Claude running & idle
  const stateFile = path.join(tmpDir, 'claude-state.json');
  process.env.CLAUDE_STATE_FILE = stateFile;
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'idle', claudeActivity: 'idle', seq: 1 }));
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|claude|/workspace/corhub/nexus|100',
    capture: '>',
    psOut: '100 1 claude claude',
  }));
  clearTmuxLog();

  // CSRF check on /terminal/prompt & /terminal/claude-settings
  const promptNoCsrf = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'Run launch checks' }),
  });
  assert.equal(promptNoCsrf.status, 403);
  const settingsNoCsrf = await fetch(`${baseUrl}/terminal/claude-settings`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ effort: 'high' }),
  });
  assert.equal(settingsNoCsrf.status, 403);

  // Quick prompt succeeds when Claude is running & idle
  const promptOk = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ prompt: 'Run launch checks', preserveSuper: true }),
  });
  assert.equal(promptOk.status, 200);
  const pLog = readTmuxLog();
  assert.equal(pLog.length, 2);
  assert.equal(pLog[0][pLog[0].length - 1], 'Run launch checks');

  // Model & effort switcher persists to settings.json AND sends live /model + /effort
  clearTmuxLog();
  const meRes = await fetch(`${baseUrl}/terminal/claude-settings`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ model: 'sonnet', effort: 'high', promptSuggestionEnabled: true, applyLive: true }),
  });
  assert.equal(meRes.status, 200);
  const meData = await meRes.json();
  assert.equal(meData.claudeSettings.model, 'sonnet');
  assert.equal(meData.claudeSettings.effort, 'high');
  assert.equal(meData.claudeSettings.promptSuggestionEnabled, true);
  assert.equal(meData.appliedLive, true);
  assert.deepEqual(meData.liveCommands, ['/model sonnet', '/effort high']);
  await new Promise((r) => setTimeout(r, 420));
  const meLog = readTmuxLog();
  assert.equal(meLog.length, 4, 'expected /model sonnet + Enter and /effort high + Enter');
  assert.equal(meLog[0][meLog[0].length - 1], '/model sonnet');
  assert.equal(meLog[2][meLog[2].length - 1], '/effort high');

  // Verify settings.json persisted on disk and entrypoint defaults promptSuggestionEnabled to false
  const diskSettings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(diskSettings.model, 'sonnet');
  assert.equal(diskSettings.effortLevel, 'high');
  assert.equal(diskSettings.promptSuggestionEnabled, true);
  assert.ok(fs.readFileSync('./templates/railway-worker/entrypoint.sh', 'utf8').includes('cfg.promptSuggestionEnabled = false'), 'entrypoint.sh should default promptSuggestionEnabled to false');

  // Refuses /terminal/prompt when Claude is actively working
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'working', claudeActivity: 'working', seq: 2 }));
  const promptWhileWorking = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ prompt: '/compact' }),
  });
  assert.equal(promptWhileWorking.status, 409, 'quick prompt must return 409 while Claude is working');
} finally {
  delete process.env.CLAUDE_STATE_FILE;
  await new Promise((resolve) => gwServer.close(resolve));
  await new Promise((resolve) => mockTtyd.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log('Context-aware /terminal status bar, auto-launch, model/effort switcher, quick prompts, and ?raw=1 tests passed!');
NODE_EOF

echo "24. Testing Railway live cost tracking & 1-click + New Worker provisioning (CF Tunnel + Railway GraphQL + D1)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import worker, { deriveWorkerToken } from './templates/fleet-dashboard/worker.mjs';
import { calculateRailwayCosts, getFleetRailwayUsage, resetRailwayUsageCache } from './templates/fleet-dashboard/railway.mjs';
import { listFleetWorkerDocs, resetDocsCache, validateDocRelPath } from './templates/fleet-dashboard/docs.mjs';

function makeD1Adapter(sqlite) {
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      return {
        _params: [],
        bind(...params) { this._params = params; return this; },
        async first() { return stmt.get(...this._params) ?? null; },
        async all() { return { results: stmt.all(...this._params) }; },
        async run() {
          const info = stmt.run(...this._params);
          return { success: true, meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) } };
        },
      };
    },
  };
}

// 1. Exact Railway cost calculation math
const costRes = calculateRailwayCosts([
  { measurement: 'MEMORY_USAGE_GB', value: 2490.42 },
  { measurement: 'CPU_USAGE', value: 49.03 },
  { measurement: 'NETWORK_TX_GB', value: 0.335 },
  { measurement: 'DISK_USAGE_GB', value: 835.37 },
], 'value');
assert.equal(costRes.breakdown.memoryUsd, 0.58);
assert.equal(costRes.breakdown.cpuUsd, 0.02);
assert.equal(costRes.breakdown.networkUsd, 0.02);
assert.equal(costRes.totalUsd, 0.62);

// 2. Mock Cloudflare + Railway GraphQL for getFleetRailwayUsage & POST /api/workers/provision
const origFetch = globalThis.fetch;
const calls = [];
let createdVars = null;
let updatedImage = null;
let deployedServiceId = null;

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(String(init.body)) : null;
  calls.push({ url: u, method, body });

  if (u.startsWith('https://backboard.railway.com/graphql/v2')) {
    const q = String(body?.query || '');
    if (q.includes('ListWorkspacesAndProjects')) {
      return new Response(JSON.stringify({
        data: {
          me: {
            workspaces: [{
              id: 'ws-1',
              name: '2ndcortex-labs Projects',
              projects: {
                edges: [
                  { node: { id: 'proj-test', name: 'rw-test-worker', environments: { edges: [{ node: { id: 'env-1', name: 'production' } }] }, services: { edges: [{ node: { id: 'svc-1', name: 'worker' } }] } } },
                  { node: { id: 'proj-other', name: 'Externalities Endpoints', environments: { edges: [] }, services: { edges: [] } } },
                ],
              },
            }],
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('ProjectUsage')) {
      return new Response(JSON.stringify({
        data: {
          usage: [
            { measurement: 'MEMORY_USAGE_GB', value: 2490.42 },
            { measurement: 'CPU_USAGE', value: 49.03 },
            { measurement: 'NETWORK_TX_GB', value: 0.335 },
            { measurement: 'DISK_USAGE_GB', value: 835.37 },
          ],
          estimatedUsage: [
            { measurement: 'MEMORY_USAGE_GB', estimatedValue: 6333.82 },
            { measurement: 'CPU_USAGE', estimatedValue: 126.14 },
            { measurement: 'NETWORK_TX_GB', estimatedValue: 0.858 },
            { measurement: 'DISK_USAGE_GB', estimatedValue: 2190.12 },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('projectCreate')) {
      assert.equal(body.variables.input.name, 'cc-alpha-site');
      return new Response(JSON.stringify({
        data: { projectCreate: { id: 'proj-alpha', name: 'cc-alpha-site', environments: { edges: [{ node: { id: 'env-alpha', name: 'production' } }] } } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('serviceCreate')) {
      assert.equal(body.variables.input.name, 'worker');
      return new Response(JSON.stringify({
        data: { serviceCreate: { id: 'svc-alpha', name: 'worker' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('volumeCreate')) {
      assert.equal(body.variables.input.mountPath, '/workspace');
      return new Response(JSON.stringify({
        data: { volumeCreate: { id: 'vol-alpha', name: 'workspace' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('variableCollectionUpsert')) {
      createdVars = body.variables.input.variables;
      assert.equal(body.variables.input.skipDeploys, true);
      return new Response(JSON.stringify({ data: { variableCollectionUpsert: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('serviceInstanceUpdate')) {
      updatedImage = body.variables.input.source.image;
      return new Response(JSON.stringify({ data: { serviceInstanceUpdate: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('serviceInstanceDeployV2')) {
      deployedServiceId = body.variables.serviceId;
      return new Response(JSON.stringify({ data: { serviceInstanceDeployV2: 'dep-alpha-1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  }

  if (u.includes('/cfd_tunnel?name=cc-alpha-site') || u.includes('/cfd_tunnel?name=rw-alpha-site')) {
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.endsWith('/cfd_tunnel') && method === 'POST') {
    return new Response(JSON.stringify({ success: true, result: { id: 'tun-alpha' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/cfd_tunnel/tun-alpha/configurations') && method === 'PUT') {
    return new Response(JSON.stringify({ success: true, result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/dns_records?type=CNAME')) {
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.endsWith('/dns_records') && method === 'POST') {
    return new Response(JSON.stringify({ success: true, result: { id: 'dns-alpha' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/cfd_tunnel/tun-alpha/token')) {
    return new Response(JSON.stringify({ success: true, result: 'mock-cf-tunnel-token-alpha' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('api.github.com/repos/2ndcortex-labs/super-docs/git/trees/main')) {
    return new Response(JSON.stringify({
      tree: [
        { type: 'blob', path: 'crews/test-worker/BRIEF.md' },
        { type: 'blob', path: 'crews/test-worker/HANDOFF.md' },
        { type: 'blob', path: 'crews/test-worker/notes/spec.md' },
        { type: 'blob', path: 'crews/test-worker/northstar.md' },
        { type: 'blob', path: 'crews/test-worker/ignore.txt' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('api.github.com/repos/2ndcortex-labs/super-docs/contents/crews/test-worker/notes/spec.md')) {
    return new Response('# Spec\n\nAll good.', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }

  throw new Error(`Unexpected mocked fetch: ${method} ${u}`);
};

try {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8'));
  const db = makeD1Adapter(sqlite);

  const env = {
    DB: db,
    ORG_NAME: '2ndcortex-labs',
    CF_ACCOUNT_ID: 'acc-1',
    CF_ZONE_ID: 'zone-1',
    CF_DOMAIN: 'mytunnels.fyi',
    CF_API_TOKEN: 'cf-tok',
    CF_ACCESS_CLIENT_ID: 'cid',
    CF_ACCESS_CLIENT_SECRET: 'csec',
    MCP_BASE_SECRET: '0123456789abcdef',
    RAILWAY_API_TOKEN: 'rw-tok',
    RAILWAY_WORKER_IMAGE: 'ghcr.io/2ndcortex-labs/cc-railway-worker:latest',
    SUPER_DOCS_REPO: '2ndcortex-labs/super-docs',
    SUPER_DOCS_RO_TOKEN: 'ghp_mock_ro',
  };

  // A. Roster Railway usage sums ONLY cc-*/rw-* projects (ignores Externalities Endpoints) and caches 5m
  resetRailwayUsageCache();
  const u1 = await getFleetRailwayUsage(env, { nowMs: 1000000 });
  assert.equal(u1.enabled, true);
  assert.equal(u1.workerProjectCount, 1);
  assert.equal(u1.currentUsd, 0.62);
  assert.equal(u1.estimatedUsd, 1.57);
  assert.equal(u1.bySlug['test-worker'].projectId, 'proj-test');
  const callsAfterFirst = calls.length;
  const u2 = await getFleetRailwayUsage(env, { nowMs: 1005000 });
  assert.equal(calls.length, callsAfterFirst, 'second call within 5m should hit cache');
  assert.equal(u2.currentUsd, 0.62);
  await getFleetRailwayUsage(env, { forceFresh: true, nowMs: 1006000 });
  assert.ok(calls.length > callsAfterFirst, 'forceFresh should bypass cache');

  // B. POST /api/workers/provision requires admin auth + blocks reserved slugs
  const unauthRes = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/workers/provision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'alpha-site' }),
  }), env);
  assert.equal(unauthRes.status, 403);

  const reservedRes = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/workers/provision', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'cc-dispatch' }),
  }), env);
  assert.equal(reservedRes.status, 400);

  // C. Full 1-click provision: CF Tunnel + DNS + Railway project/service/volume/vars/image/deploy + D1 initial work order
  const provRes = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/workers/provision', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      slug: 'alpha-site',
      crewType: 'utility',
      billingMode: 'interactive',
      priority: 1,
      initialWorkTitle: 'Stand up Alpha Site',
      initialWorkDetails: 'Initialize repo and deploy MVP',
    }),
  }), env);
  assert.equal(provRes.status, 201);
  const provData = await provRes.json();
  assert.equal(provData.ok, true);
  assert.equal(provData.slug, 'alpha-site');
  assert.equal(provData.crewType, 'utility');
  assert.equal(provData.workerFlavor, 'bare');
  assert.equal(provData.tunnel.name, 'cc-alpha-site');
  assert.equal(provData.urls.terminal, 'https://alpha-site.mytunnels.fyi/terminal');
  assert.equal(provData.urls.preview, 'https://alpha-site-preview.mytunnels.fyi');
  assert.equal(provData.tunnel.previewHostname, 'alpha-site-preview.mytunnels.fyi');
  assert.equal(provData.railway.projectId, 'proj-alpha');
  assert.equal(provData.railway.deploymentId, 'dep-alpha-1');
  assert.equal(updatedImage, 'ghcr.io/2ndcortex-labs/cc-railway-worker:latest');
  assert.equal(deployedServiceId, 'svc-alpha');
  const expectedWorkerToken = await deriveWorkerToken('0123456789abcdef', 'alpha-site');
  assert.equal(createdVars.MCP_BEARER_TOKEN, expectedWorkerToken);
  assert.equal(createdVars.CF_TUNNEL_TOKEN, 'mock-cf-tunnel-token-alpha');
  assert.equal(createdVars.PROJECT_SLUG, 'alpha-site');
  assert.equal(createdVars.WORKER_FLAVOR, 'bare');
  assert.equal(createdVars.CF_DOMAIN, 'mytunnels.fyi');
  assert.ok(provData.initialOrder && provData.initialOrder.title === 'Stand up Alpha Site');
  assert.equal(provData.initialOrder.priority, 1);

  // D. Read-only super-docs .md lister + hover preview content endpoint + path traversal guard
  resetDocsCache();
  assert.equal(validateDocRelPath('../secret.md'), '');
  assert.equal(validateDocRelPath('notes/spec.md'), 'notes/spec.md');
  const docsIdx = await listFleetWorkerDocs(env, { forceFresh: true });
  assert.equal(docsIdx.enabled, true);
  assert.deepEqual(
    docsIdx.bySlug['test-worker'].map((d) => d.relPath),
    ['HANDOFF.md', 'northstar.md', 'BRIEF.md', 'notes/spec.md']
  );
  const docContentRes = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/workers/test-worker/docs/content?path=notes/spec.md', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), env);
  assert.equal(docContentRes.status, 200);
  const docContentData = await docContentRes.json();
  assert.equal(docContentData.ok, true);
  assert.ok(docContentData.content.includes('# Spec'));
  const badDocRes = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/workers/test-worker/docs/content?path=../etc/passwd.md', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), env);
  assert.equal(badDocRes.status, 400);

  console.log('Railway live cost tracking, Roadwork/Utility crew types, 1-click + New Crew, & super-docs .md preview tests passed!');
} finally {
  globalThis.fetch = origFetch;
  resetRailwayUsageCache();
  resetDocsCache();
}
NODE_EOF

echo "25. Testing dedicated Operator Review Preview Server (static /workspace/preview/, symlink/traversal guard, & live dev-server proxy)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-test-'));
const previewDir = path.join(tmpDir, 'preview');
const outsideFile = path.join(tmpDir, 'secret.txt');
fs.mkdirSync(path.join(previewDir, 'demo-app'), { recursive: true });
fs.writeFileSync(path.join(previewDir, 'report.html'), '<h1>Q4 Report</h1>');
fs.writeFileSync(path.join(previewDir, 'notes.md'), '# Review Notes\nHello');
fs.writeFileSync(path.join(previewDir, 'demo-app', 'index.html'), '<div>Demo App</div>');
fs.writeFileSync(outsideFile, 'TOP_SECRET');
fs.symlinkSync(outsideFile, path.join(previewDir, 'escape.txt'));

process.env.PROJECT_SLUG = 'demo-preview';
process.env.PREVIEW_DIR = previewDir;

const { createPreviewServer, getPreviewSummary, resetPreviewPortCache } = await import('./templates/railway-worker/preview-server.mjs');
const pvServer = createPreviewServer({
  isAuthorized: (req) => Boolean(req.headers['cf-access-jwt-assertion'] || req.headers['authorization'] === 'Bearer test-pv'),
});
await new Promise((r) => pvServer.listen(0, '127.0.0.1', r));
const pvBase = `http://127.0.0.1:${pvServer.address().port}`;

// Spin up a mock local dev server on an ephemeral port and expose via PREVIEW_APP_PORT
const mockDev = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`LIVE_DEV_OK:${req.url}`);
});
await new Promise((r) => mockDev.listen(0, '127.0.0.1', r));
const devPort = mockDev.address().port;

try {
  // 1. Health endpoint works without auth; gallery requires auth (401)
  const hRes = await fetch(`${pvBase}/__preview/health`);
  assert.equal(hRes.status, 200);
  const hData = await hRes.json();
  assert.equal(hData.ok, true);
  assert.equal(hData.service, 'cc-preview');

  const unauthRes = await fetch(`${pvBase}/__files/`);
  assert.equal(unauthRes.status, 401);

  const authHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt' };

  // 2. Gallery lists saved files & folder index
  const galRes = await fetch(`${pvBase}/__files/`, { headers: authHeaders });
  assert.equal(galRes.status, 200);
  const galHtml = await galRes.text();
  assert.ok(galHtml.includes('report.html'));
  assert.ok(galHtml.includes('demo-app/'));

  // 3. Serves HTML, subfolder index.html, and rendered Markdown
  const repRes = await fetch(`${pvBase}/__files/report.html`, { headers: authHeaders });
  assert.equal(repRes.status, 200);
  assert.ok(repRes.headers.get('content-type').includes('text/html'));
  assert.equal(await repRes.text(), '<h1>Q4 Report</h1>');

  const subRes = await fetch(`${pvBase}/__files/demo-app/`, { headers: authHeaders });
  assert.equal(subRes.status, 200);
  assert.equal(await subRes.text(), '<div>Demo App</div>');

  const mdRawRes = await fetch(`${pvBase}/__files/notes.md?raw=1`, { headers: authHeaders });
  assert.equal(mdRawRes.status, 200);
  assert.ok((await mdRawRes.text()).includes('# Review Notes'));

  // 4. Blocks path traversal AND symlink escape outside PREVIEW_DIR
  const travRes = await fetch(`${pvBase}/__files/%2e%2e/secret.txt`, { headers: authHeaders });
  assert.equal(travRes.status, 404);
  const symRes = await fetch(`${pvBase}/__files/escape.txt`, { headers: authHeaders });
  assert.equal(symRes.status, 404);

  // 5. Detects active live dev server and proxies root / while keeping /__files/ accessible!
  process.env.PREVIEW_APP_PORT = String(devPort);
  resetPreviewPortCache();
  const sum = await getPreviewSummary({ forceFresh: true });
  assert.equal(sum.livePort, devPort);
  assert.ok(sum.files.some((f) => f.name === 'report.html'));

  const liveRes = await fetch(`${pvBase}/hello?x=1`, { headers: authHeaders });
  assert.equal(liveRes.status, 200);
  assert.equal(await liveRes.text(), 'LIVE_DEV_OK:/hello?x=1');

  const stillFilesRes = await fetch(`${pvBase}/__files/report.html`, { headers: authHeaders });
  assert.equal(stillFilesRes.status, 200);
  assert.equal(await stillFilesRes.text(), '<h1>Q4 Report</h1>');

  // Rendered Markdown viewer for /workspace/preview/drafts/*.md and read-only /__roadwork/**/*.md (works even while dev server runs!)
  fs.mkdirSync(path.join(previewDir, 'drafts'), { recursive: true });
  fs.writeFileSync(path.join(previewDir, 'drafts', 'spec-draft.md'), '# Spec Draft\n\n- **Goal:** Save tokens\n- [x] Rendered cleanly\n');
  const rwDir = path.join(tmpDir, 'roadwork-mock');
  fs.mkdirSync(path.join(rwDir, 'atlases', 'core'), { recursive: true });
  fs.writeFileSync(path.join(rwDir, 'charter.md'), '# Crew Charter\n\n| Key | Value |\n|---|---|\n| Stack | Go |\n');
  fs.writeFileSync(path.join(rwDir, 'config.json'), '{"notify-token":"super-secret-must-never-serve"}');
  process.env.ROADWORK_DIR = rwDir;

  const rDraftHtml = await fetch(`${pvBase}/__files/drafts/spec-draft.md`, { headers: authHeaders });
  assert.equal(rDraftHtml.status, 200);
  const draftHtml = await rDraftHtml.text();
  assert.match(draftHtml, /<h1>Spec Draft<\/h1>/);
  assert.match(draftHtml, /<strong>Goal:<\/strong>/);

  const rRwIndex = await fetch(`${pvBase}/__roadwork/`, { headers: authHeaders });
  assert.equal(rRwIndex.status, 200);
  const rwIndexHtml = await rRwIndex.text();
  assert.match(rwIndexHtml, /charter\.md/);
  assert.ok(!rwIndexHtml.includes('config.json'), 'roadwork gallery must never list config.json');

  const rRwDoc = await fetch(`${pvBase}/__roadwork/charter.md`, { headers: authHeaders });
  assert.equal(rRwDoc.status, 200);
  const rwDocHtml = await rRwDoc.text();
  assert.match(rwDocHtml, /<h1>Crew Charter<\/h1>/);
  assert.match(rwDocHtml, /<td>Stack<\/td>/);

  const rRwRaw = await fetch(`${pvBase}/__roadwork/charter.md?raw=1`, { headers: authHeaders });
  assert.equal(rRwRaw.status, 200);
  assert.match(await rRwRaw.text(), /^# Crew Charter/);

  // Non-markdown files (like config.json holding notify-token) MUST be blocked!
  const rRwCfg = await fetch(`${pvBase}/__roadwork/config.json`, { headers: authHeaders });
  assert.equal(rRwCfg.status, 404);
  delete process.env.ROADWORK_DIR;

  console.log('Operator Review Preview Server tests passed!');
} finally {
  delete process.env.PREVIEW_APP_PORT;
  delete process.env.PREVIEW_DIR;
  resetPreviewPortCache();
  await new Promise((r) => pvServer.close(r));
  await new Promise((r) => mockDev.close(r));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "26. Verifying Super doc-creation skills (2-tier router, 5 grilling/compiler skills, voice protocol) & sync-cc-super.sh..."
for sk in cc-super-drive cc-super-docs cc-super-manifesto cc-super-geometry cc-super-charter cc-super-brief cc-super-playbook; do
  [ -f ".agents/skills/${sk}/SKILL.md" ] || { echo "ERROR: missing .agents/skills/${sk}/SKILL.md" >&2; exit 1; }
  grep -Fq "name: ${sk}" ".agents/skills/${sk}/SKILL.md" || { echo "ERROR: frontmatter name mismatch in ${sk}" >&2; exit 1; }
done
[ -f ".agents/skills/cc-super-docs/references/voice-grill-protocol.md" ] || { echo "ERROR: missing voice-grill-protocol.md" >&2; exit 1; }
[ -f ".agents/skills/cc-super-drive/references/roadwork-engagement.md" ] || { echo "ERROR: missing roadwork-engagement.md" >&2; exit 1; }
grep -Fq "nexus/roadwork/charter.md" ".agents/skills/cc-super-charter/SKILL.md" || { echo "ERROR: cc-super-charter missing Roadwork charter path" >&2; exit 1; }
grep -Fq "/roadwork-charter folder" ".agents/skills/cc-super-charter/SKILL.md" || { echo "ERROR: cc-super-charter missing /roadwork-charter folder receive command" >&2; exit 1; }
SYNC_TEST_DIR="$(mktemp -d)"
trap 'rm -rf "${SYNC_TEST_DIR}"' EXIT
git init --bare -b main "${SYNC_TEST_DIR}/cc-super.git" >/dev/null 2>&1
SYNC_DRY_OUT="$(./scripts/sync-cc-super.sh --target "${SYNC_TEST_DIR}/cc-super.git" --dry-run)"
for sk in cc-super-drive cc-super-docs cc-super-manifesto cc-super-geometry cc-super-charter cc-super-brief cc-super-playbook; do
  printf '%s' "${SYNC_DRY_OUT}" | grep -Fq ".agents/skills/${sk}/SKILL.md" || { echo "ERROR: sync-cc-super.sh did not stage ${sk}" >&2; exit 1; }
done
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "voice-grill-protocol.md" || { echo "ERROR: sync-cc-super.sh did not stage voice-grill-protocol.md" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "roadwork-engagement.md" || { echo "ERROR: sync-cc-super.sh did not stage roadwork-engagement.md" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "scripts/crew-secrets.sh" || { echo "ERROR: sync-cc-super.sh did not stage crew-secrets.sh" >&2; exit 1; }
echo "Super doc-creation skills & sync-cc-super.sh dry-run passed!"

echo "27. Testing Per-Crew Tooling Secret Stores (crew-secrets.sh, gateway /secrets/sync, 0600 env, reserved-key guard & Railway sync)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-crew-secrets-'));
const storeDir = path.join(tmpDir, 'gsm-mock');
const secretsFile = path.join(tmpDir, 'crew-secrets.env');
fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(
  path.join(storeDir, 'cce-tooling-pool.json'),
  JSON.stringify({ NPM_READ_TOKEN: "npm_pool_secret_'quoted'_991" }),
  { mode: 0o600 }
);
fs.writeFileSync(
  path.join(storeDir, 'cce-orchestrator-admin.json'),
  JSON.stringify({ SCL_RAILWAY_API_TOKEN: 'rw_admin_must_never_copy' }),
  { mode: 0o600 }
);

const railwayCalls = [];
const mockRailway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    railwayCalls.push(body);
    if (body.query.includes('projects(first: 100)')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        data: {
          projects: {
            edges: [{
              node: {
                id: 'proj_1',
                name: 'cc-api-core',
                environments: { edges: [{ node: { id: 'env_1', name: 'production' } }] },
                services: { edges: [{ node: { id: 'svc_1', name: 'worker' } }] },
              },
            }],
          },
        },
      }));
    }
    if (body.query.includes('variableCollectionUpsert')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { variableCollectionUpsert: true } }));
    }
    if (body.query.includes('variableDelete')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { variableDelete: true } }));
    }
    res.writeHead(400);
    res.end('{}');
  });
});

await new Promise((r) => mockRailway.listen(0, '127.0.0.1', r));
const railwayPort = mockRailway.address().port;

const gwToken = 'test-crew-secrets-token-987654';
process.env.MCP_BEARER_TOKEN = gwToken;
process.env.PROJECT_SLUG = 'api-core';
process.env.CREW_SECRETS_FILE = secretsFile;
process.env.CREW_SECRETS_SKIP_TMUX = '1';
const { server: gwServer } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => gwServer.listen(0, '127.0.0.1', r));
const gwPort = gwServer.address().port;
const gwBase = `http://127.0.0.1:${gwPort}`;

const baseEnv = {
  ...process.env,
  SCL_SECRET_PROVIDER: 'shell',
  SCL_CREW_SECRETS_STORE_DIR: storeDir,
  SCL_CREW_GATEWAY_URL: gwBase,
  SCL_MCP_BEARER_TOKEN: gwToken,
  SCL_MCP_BASE_SECRET: '',
  SCL_RAILWAY_API_TOKEN: 'rw_mock_tok',
  SCL_RAILWAY_GRAPHQL_URL: `http://127.0.0.1:${railwayPort}/graphql`,
};

function runCli(args, input = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn('./scripts/crew-secrets.sh', args, { env: baseEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

try {
  // 1. Gateway auth guard: unauthenticated /secrets/sync -> 401; CF Access without Bearer -> 401
  const rUnauth = await fetch(`${gwBase}/secrets/sync`, { method: 'POST', body: '{}' });
  assert.equal(rUnauth.status, 401);
  const rCfOnly = await fetch(`${gwBase}/secrets/sync`, {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': 'fake.jwt.sig' },
    body: '{}',
  });
  assert.equal(rCfOnly.status, 401);

  // 2. set via --from-stdin (zero value echoed, 0600 file written, Railway upserted)
  const secretVal = "cf_dev_tok_'special'_!@#42";
  const setRes = await runCli(['set', 'api-core', 'CF_PREVIEW_TOKEN', '--from-stdin'], `${secretVal}\n`);
  assert.equal(setRes.status, 0, setRes.stderr);
  assert.ok(!setRes.stdout.includes(secretVal), 'stdout must never leak secret value');
  assert.ok(!setRes.stderr.includes(secretVal), 'stderr must never leak secret value');
  const setJson = JSON.parse(setRes.stdout);
  assert.equal(setJson.ok, true);
  assert.equal(setJson.live.synced, true);
  assert.equal(setJson.railway.synced, true);

  // Verify 0600 permissions and valid bash sourcing recovers exact value
  const st = fs.statSync(secretsFile);
  assert.equal(st.mode & 0o777, 0o600);
  const srcCheck = spawnSync('bash', ['-c', `. "${secretsFile}" && printf '%s' "$CF_PREVIEW_TOKEN"`], { encoding: 'utf8' });
  assert.equal(srcCheck.stdout, secretVal);

  // 3. copy-from approved tooling pool (zero value echoed)
  const copyRes = await runCli(['copy-from', 'api-core', 'cce-tooling-pool', 'NPM_READ_TOKEN', '--as', 'NPM_TOKEN']);
  assert.equal(copyRes.status, 0, copyRes.stderr);
  assert.ok(!copyRes.stdout.includes('npm_pool_secret'), 'copy-from must never leak value');
  const srcCheck2 = spawnSync('bash', ['-c', `. "${secretsFile}" && printf '%s' "$NPM_TOKEN"`], { encoding: 'utf8' });
  assert.equal(srcCheck2.stdout, "npm_pool_secret_'quoted'_991");

  // 4. list returns key names only (both GSM and live container)
  const listRes = await runCli(['list', 'api-core']);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listJson = JSON.parse(listRes.stdout);
  assert.deepEqual(listJson.gsmKeys, ['CF_PREVIEW_TOKEN', 'NPM_TOKEN']);
  assert.deepEqual(listJson.liveContainer.keys, ['CF_PREVIEW_TOKEN', 'NPM_TOKEN']);
  assert.ok(!listRes.stdout.includes(secretVal) && !listRes.stdout.includes('npm_pool_secret'));

  // 5. Security guards: reserved platform keys blocked; copy-from admin store blocked; positional value blocked
  assert.notEqual((await runCli(['set', 'api-core', 'MCP_BEARER_TOKEN', '--from-stdin'], 'evil\n')).status, 0);
  assert.notEqual((await runCli(['set', 'api-core', 'ANTHROPIC_API_KEY', '--from-stdin'], 'evil\n')).status, 0);
  assert.notEqual((await runCli(['set', 'api-core', 'SCL_FOO', '--from-stdin'], 'evil\n')).status, 0);
  assert.notEqual((await runCli(['set', 'api-core', 'MY_KEY', 'raw-positional-secret'])).status, 0);
  const adminCopy = await runCli(['copy-from', 'api-core', 'cce-orchestrator-admin', 'SCL_RAILWAY_API_TOKEN', '--as', 'LEAKED']);
  assert.notEqual(adminCopy.status, 0);
  assert.match(adminCopy.stderr, /protected platform store/i);

  // 6. unset removes from GSM, live file, and Railway
  const unsetRes = await runCli(['unset', 'api-core', 'CF_PREVIEW_TOKEN']);
  assert.equal(unsetRes.status, 0, unsetRes.stderr);
  const listAfter = JSON.parse((await runCli(['list', 'api-core'])).stdout);
  assert.deepEqual(listAfter.gsmKeys, ['NPM_TOKEN']);
  assert.deepEqual(listAfter.liveContainer.keys, ['NPM_TOKEN']);
  assert.ok(railwayCalls.some((c) => c.query.includes('variableDelete') && c.variables?.input?.name === 'CF_PREVIEW_TOKEN'));
} finally {
  gwServer.close();
  mockRailway.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Per-Crew Tooling Secret Stores tests passed!"

echo "28. Testing Project Crew Factory (project-factory.sh: geometry.md parser, plan, scaffold, provision, fail-closed Crew Type)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-factory-'));
const projDir = path.join(tmpDir, 'projects', 'acme');
fs.mkdirSync(projDir, { recursive: true });

const validGeom = path.join(projDir, 'geometry.md');
fs.writeFileSync(validGeom, [
  '# Project Geometry — acme',
  '## Plane: api-core',
  '- **Crew Type:** `Roadwork` (`corhub`) — multi-feature backend',
  '- **Owned Responsibility:** Core API service',
  '- **Tech Stack:**',
  '  - **Language / Runtime:** Go 1.24',
  '  - **Data / Storage:** Postgres',
  '## Plane: ops-helper',
  '- **Crew Type:** Utility — lightweight scripts',
  '- **Owned Responsibility:** Ad-hoc ops scripts',
  '- **Tech Stack:**',
  '  - **Language / Runtime:** Bash + Node 22',
].join('\n'));

const badGeom = path.join(tmpDir, 'bad-geometry.md');
fs.writeFileSync(badGeom, [
  '# Project Geometry — bad',
  '## Plane: vague-crew',
  '- **Crew Type:** `Roadwork` (`corhub`) | `Utility` (`bare`)',
].join('\n'));

const provisionedPayloads = [];
const mockDispatch = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/fleet') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, workers: [{ slug: 'ops-helper' }] }));
  }
  if (req.method === 'POST' && req.url === '/api/workers/provision') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      provisionedPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, slug: body.slug, urls: { terminal: `https://${body.slug}.example.test/terminal` } }));
    });
    return;
  }
  res.writeHead(404);
  res.end('{}');
});
await new Promise((r) => mockDispatch.listen(0, '127.0.0.1', r));
const dPort = mockDispatch.address().port;

const baseEnv = {
  ...process.env,
  SCL_SECRET_PROVIDER: 'shell',
  SCL_DISPATCH_URL: `http://127.0.0.1:${dPort}`,
  SCL_MCP_BASE_SECRET: 'factory-admin-secret-123',
};

function runFactory(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('./scripts/project-factory.sh', args, { env: baseEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

try {
  // 1. plan --json parses planes, exact Crew Types, and live Dispatch state
  const planRes = await runFactory(['plan', 'acme', '--json', '--geometry', validGeom]);
  assert.equal(planRes.status, 0, planRes.stderr);
  const plan = JSON.parse(planRes.stdout);
  assert.equal(plan.planes.length, 2);
  assert.equal(plan.planes[0].slug, 'api-core');
  assert.equal(plan.planes[0].crewType, 'roadwork');
  assert.equal(plan.planes[0].liveProvisioned, false);
  assert.equal(plan.planes[1].slug, 'ops-helper');
  assert.equal(plan.planes[1].crewType, 'utility');
  assert.equal(plan.planes[1].liveProvisioned, true);

  // 2. Fail-closed on ambiguous Crew Type (Roadwork | Utility)
  const badRes = await runFactory(['plan', 'bad', '--no-live', '--geometry', badGeom]);
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /Ambiguous Crew Type/i);

  // 3. provision skips already-live ops-helper and provisions api-core with crewType=roadwork
  const provRes = await runFactory(['provision', 'acme', '--no-scaffold', '--geometry', validGeom]);
  assert.equal(provRes.status, 0, provRes.stderr);
  const provJson = JSON.parse(provRes.stdout);
  assert.equal(provJson.results.find((r) => r.slug === 'ops-helper').provisionAction, 'already-live');
  assert.equal(provJson.results.find((r) => r.slug === 'api-core').provisionAction, 'provisioned');
  assert.equal(provisionedPayloads.length, 1);
  assert.deepEqual(provisionedPayloads[0], { slug: 'api-core', crewType: 'roadwork', billingMode: 'interactive' });
} finally {
  mockDispatch.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Project Crew Factory tests passed!"

echo "29. Testing Browser /tooling-secrets Drop-In Form (CF Access auth, CSRF guard, masked UI, 0600 persist, reserved-key block)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tooling-ui-'));
const secretsFile = path.join(tmpDir, 'crew-secrets.env');
process.env.MCP_BEARER_TOKEN = 'ui-secrets-test-token-777';
process.env.PROJECT_SLUG = 'web-ui';
process.env.CREW_SECRETS_FILE = secretsFile;
process.env.CREW_SECRETS_SKIP_TMUX = '1';

const { server: gwServer } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => gwServer.listen(0, '127.0.0.1', r));
const port = gwServer.address().port;
const base = `http://127.0.0.1:${port}`;
const cfHeaders = { 'cf-access-jwt-assertion': 'mock.cf.jwt' };

try {
  // 1. Unauthenticated blocked
  const r0 = await fetch(`${base}/tooling-secrets`);
  assert.equal(r0.status, 401);

  // 2. CF Access browser GET renders masked form with prefilled key
  const rGet = await fetch(`${base}/tooling-secrets?key=LINEAR_API_KEY`, { headers: cfHeaders });
  assert.equal(rGet.status, 200);
  const html = await rGet.text();
  assert.match(html, /Tooling Secrets — web-ui/);
  assert.match(html, /type="password"/);
  assert.match(html, /value="LINEAR_API_KEY"/);

  // 3. POST without CSRF header rejected with 403
  const rNoCsrf = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set', key: 'LINEAR_API_KEY', value: 'lin_secret_123' }),
  });
  assert.equal(rNoCsrf.status, 403);

  // 4. Valid POST set injects secret, never echoes value, persists 0600
  const val = "lin_api_'test'_987";
  const rSet = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ action: 'set', key: 'LINEAR_API_KEY', value: val }),
  });
  assert.equal(rSet.status, 200);
  const setText = await rSet.text();
  assert.ok(!setText.includes(val), 'POST /tooling-secrets must never echo secret value');
  const setJson = JSON.parse(setText);
  assert.deepEqual(setJson.keys, ['LINEAR_API_KEY']);
  assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
  const bashOut = spawnSync('bash', ['-c', `. "${secretsFile}" && printf '%s' "$LINEAR_API_KEY"`], { encoding: 'utf8' });
  assert.equal(bashOut.stdout, val);

  // 5. Reserved key blocked (400)
  const rRes = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ action: 'set', key: 'MCP_BEARER_TOKEN', value: 'bad' }),
  });
  assert.equal(rRes.status, 400);

  // 6. Unset removes key cleanly
  const rUnset = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ action: 'unset', key: 'LINEAR_API_KEY' }),
  });
  assert.equal(rUnset.status, 200);
  const unsetJson = await rUnset.json();
  assert.deepEqual(unsetJson.keys, []);
} finally {
  gwServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Browser /tooling-secrets Drop-In Form tests passed!"

echo "30. Testing Dispatch <-> Roadwork External-Wait Hooks (/api/roadwork/notify, /api/roadwork/status, /api/roadwork/waits/:id/clear)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { deriveWorkerToken } from './templates/fleet-dashboard/worker.mjs';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(schemaSql);
const db = {
  prepare(sql) {
    let args = [];
    const stmt = sqlite.prepare(sql);
    return {
      bind(...b) { args = b; return this; },
      async first() { return stmt.get(...args) ?? null; },
      async all() { return { results: stmt.all(...args) }; },
      async run() {
        const info = stmt.run(...args);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
  },
};

const baseSecret = 'dispatch-rw-hooks-secret-999';
const env = {
  CF_ACCOUNT_ID: 'acc',
  CF_DOMAIN: 'mytunnels.fyi',
  CF_API_TOKEN: 'tok',
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  MCP_BASE_SECRET: baseSecret,
  ORG_NAME: '2ndcortex-labs',
  DB: db,
};

const apiCoreTok = await deriveWorkerToken(baseSecret, 'api-core');
const otherCrewTok = await deriveWorkerToken(baseSecret, 'web-ui');
const adminTok = await deriveWorkerToken(baseSecret, 'orderbook-admin');

// 1. Cross-crew token rejected (403)
const rForbidden = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/roadwork/notify/api-core', {
  method: 'POST',
  headers: { Authorization: `Bearer ${otherCrewTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ item: 'feature/oauth', what: 'Vendor OAuth client ID', state: 'open' }),
}), env);
assert.equal(rForbidden.status, 403);

// 2. Crew-scoped notify opens an external wait (exact externality.mjs payload)
const rNotify = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/roadwork/notify/api-core', {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiCoreTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    item: 'feature/oauth',
    what: 'Vendor OAuth client ID issued',
    'who-acts': 'Partner security team',
    'how-observed': 'Email confirmation',
    atlas: 'auth-plane',
    state: 'open',
    'set-date': '2026-12-04T00:00:00Z',
    'cleared-date': '',
    'cleared-words': '',
  }),
}), env);
assert.equal(rNotify.status, 200);
const notifyJson = await rNotify.json();
assert.equal(notifyJson.ok, true);
const waitId = notifyJson.wait.id;

// 3. status-url returns exact top-level JSON array expected by externality.mjs
const rStatus1 = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/roadwork/status/api-core?item=feature%2Foauth', {
  headers: { Authorization: `Bearer ${apiCoreTok}` },
}), env);
assert.equal(rStatus1.status, 200);
const statusArr1 = await rStatus1.json();
assert.deepEqual(statusArr1, [{ what: 'Vendor OAuth client ID issued', state: 'open' }]);

// 4. Operator clears wait via Dispatch admin endpoint
const rClear = await worker.fetch(new Request(`https://cc-dispatch.mytunnels.fyi/api/roadwork/waits/${waitId}/clear`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ cleared_words: 'Partner issued credentials' }),
}), env);
assert.equal(rClear.status, 200);

// 5. status-url immediately reports cleared to Roadwork!
const rStatus2 = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/roadwork/status/api-core?item=feature%2Foauth', {
  headers: { Authorization: `Bearer ${apiCoreTok}` },
}), env);
assert.equal(rStatus2.status, 200);
const statusArr2 = await rStatus2.json();
assert.deepEqual(statusArr2, [{ what: 'Vendor OAuth client ID issued', state: 'cleared' }]);

// 6. Admin fleet waits listing filters cleanly by state
const rListOpen = await worker.fetch(new Request('https://cc-dispatch.mytunnels.fyi/api/roadwork/waits?state=open', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
const listOpen = await rListOpen.json();
assert.equal(listOpen.count, 0);
NODE_EOF
echo "Dispatch <-> Roadwork External-Wait Hooks tests passed!"

echo "VALIDATION PASSED SUCCESSFULLY."
