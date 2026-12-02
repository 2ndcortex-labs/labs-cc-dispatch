#!/usr/bin/env bash
# Single-step send + event-driven wait helper for Claude Code on a Railway worker.
# Cuts orchestration from 3 agent steps (seq -> send -> wait) down to 1 step:
#   1. Reads current seq from GET /claude-state (prevents fast-finish race)
#   2. Resolves the target tmux pane via /tmux MCP (defaults to session 'claude-work')
#      and sends the prompt in rawMode so interactive Claude Code receives clean input
#   3. Long-polls GET /claude-state/wait?afterSeq=<seq> until Claude reaches
#      'idle', 'waiting_permission', or 'waiting_input' (or --max-wait expires)
#
# Usage:
#   scripts/send-and-wait.sh [--org <org>] <project-slug> "<prompt>" [options]
#   printf '%s' "<prompt>" | scripts/send-and-wait.sh [--org <org>] <project-slug> --stdin [options]
#
# Options:
#   --org <org>          Organization profile name (or set SCL_ORG)
#   --session <name>     Target tmux session name (default: claude-work)
#   --pane <paneId>      Explicit tmux pane ID (e.g. %0); skips session/window/pane lookup
#   --max-wait <sec>     Total wait cap in seconds (default: 300)
#   --poll-slice <sec>   Per-request long-poll slice in seconds (default: 45, max: 55)
#   --keep-newlines      Do not collapse embedded newlines into spaces before sending
#   --order <order-id>   Associate this turn with a work order (or set SCL_ACTIVE_ORDER_ID) for auto heartbeat progress
#   --no-ration-wait     Return exit 43 immediately on 429 RATION_COOLDOWN instead of sleeping short cooldowns
#   --stdin              Read prompt text from stdin instead of positional argument
#
# Exit codes:
#   0   - Prompt sent AND Claude reached idle / waiting_permission / waiting_input
#   42  - Human barge-in active (paused_by_human / orchestrationPaused: true) — do NOT send more prompts; wait for resume
#   43  - Quota rationing cooldown active (429 RATION_COOLDOWN exceeded short-wait cap or --no-ration-wait set)
#   124 - Prompt WAS sent, but wait timed out after --max-wait (do NOT re-send; inspect pane or run wait-for-claude.sh)
#   1   - Auth / network / MCP error
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

PROJECT_SLUG="${1:?Usage: send-and-wait.sh [--org <org>] <project-slug> <prompt|--stdin> [options]}"
shift

PROMPT=""
READ_STDIN=0
TMUX_SESSION_NAME="claude-work"
EXPLICIT_PANE=""
MAX_WAIT=300
POLL_SLICE=45
KEEP_NEWLINES=0
NO_RATION_WAIT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --org)
      export SCL_ORG="${2:?Missing value for --org}"
      shift 2
      ;;
    --session)
      TMUX_SESSION_NAME="${2:?Missing value for --session}"
      shift 2
      ;;
    --pane)
      EXPLICIT_PANE="${2:?Missing value for --pane}"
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
    --keep-newlines)
      KEEP_NEWLINES=1
      shift
      ;;
    --order)
      export SCL_ACTIVE_ORDER_ID="${2:?Missing value for --order}"
      shift 2
      ;;
    --no-ration-wait)
      NO_RATION_WAIT=1
      shift
      ;;
    --stdin)
      READ_STDIN=1
      shift
      ;;
    --)
      shift
      if [ $# -gt 0 ] && [ -z "${PROMPT}" ]; then
        PROMPT="$1"
        shift
      fi
      ;;
    -*)
      echo "ERROR: Unknown option: $1" >&2
      exit 2
      ;;
    *)
      if [ -z "${PROMPT}" ]; then
        PROMPT="$1"
        shift
      else
        echo "ERROR: Unexpected extra argument: $1" >&2
        exit 2
      fi
      ;;
  esac
done

if [ "${READ_STDIN}" -eq 1 ]; then
  PROMPT="$(cat)"
fi

if [ -z "${PROMPT}" ]; then
  echo "ERROR: Prompt text is required (pass as argument or via --stdin)." >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

SESSION_FILE="/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
if [ -f "${SESSION_FILE}" ]; then
  # shellcheck disable=SC1090
  source "${SESSION_FILE}"
elif [ -z "${SCL_ORG:-}" ] && [ -f "/tmp/cc-session-${PROJECT_SLUG}.env" ]; then
  # shellcheck disable=SC1090
  source "/tmp/cc-session-${PROJECT_SLUG}.env"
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

export WORKER_URL WORKER_TOKEN PROJECT_SLUG

node - "${PROMPT}" "${TMUX_SESSION_NAME}" "${EXPLICIT_PANE}" "${MAX_WAIT}" "${POLL_SLICE}" "${KEEP_NEWLINES}" "${NO_RATION_WAIT}" << 'NODE_EOF'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const [rawPrompt, sessionName, explicitPane, maxWaitRaw, pollSliceRaw, keepNewlinesRaw, noRationWaitRaw] = process.argv.slice(2);
const maxWaitSec = Math.max(1, Number.parseInt(maxWaitRaw || '300', 10) || 300);
const pollSliceSec = Math.min(Math.max(1, Number.parseInt(pollSliceRaw || '45', 10) || 45), 55);
const keepNewlines = keepNewlinesRaw === '1';
const noRationWait = noRationWaitRaw === '1';

function readLocalCodexUsage() {
  const isCodex = Boolean(
    process.env.CODEX_CI
    || process.env.CODEX_THREAD_ID
    || process.env.CODEX_HOME
    || String(process.env.SCL_ORCHESTRATOR_NAME || '').toLowerCase().includes('codex')
  );
  if (!isCodex) return null;
  try {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const sessionsRoot = path.join(codexHome, 'sessions');
    if (!fs.existsSync(sessionsRoot)) return null;

    let newestFile = '';
    let newestMtime = 0;
    const stack = [sessionsRoot];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
          try {
            const st = fs.statSync(full);
            if (st.mtimeMs > newestMtime) {
              newestMtime = st.mtimeMs;
              newestFile = full;
            }
          } catch { /* ignore */ }
        }
      }
    }
    if (!newestFile || (Date.now() - newestMtime) > 2 * 60 * 60 * 1000) return null;

    const stat = fs.statSync(newestFile);
    const readBytes = Math.min(stat.size, 131072);
    const fd = fs.openSync(newestFile, 'r');
    let chunk = '';
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, Math.max(0, stat.size - readBytes));
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }

    const lines = chunk.split(/\r?\n/);
    let sessionTokens = null;
    let contextPct = null;
    let planUsage = null;
    const normReset = (v) => {
      if (v === null || v === undefined || v === '') return '';
      const n = Number(v);
      if (Number.isFinite(n)) return new Date(n < 1e12 ? n * 1000 : n).toISOString();
      const p = Date.parse(String(v));
      return Number.isFinite(p) ? new Date(p).toISOString() : '';
    };

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const p = obj?.payload;
      if (obj?.type === 'event_msg' && p?.type === 'token_count') {
        const info = p.info || {};
        const tot = info.total_token_usage || info.last_token_usage;
        if (!sessionTokens && tot) {
          const inp = Number(tot.input_tokens || 0);
          const out = Number(tot.output_tokens || 0);
          const total = Number(tot.total_tokens || (inp + out));
          sessionTokens = { input: inp, output: out, total };
        }
        if (contextPct === null && info.model_context_window && info.last_token_usage) {
          const used = Number(info.last_token_usage.input_tokens || 0) + Number(info.last_token_usage.cached_input_tokens || 0);
          const win = Number(info.model_context_window || 0);
          if (win > 0) contextPct = Math.min(100, Math.round((used / win) * 100));
        }
        const rl = p.rate_limits;
        if (!planUsage && rl && typeof rl === 'object') {
          const prim = rl.primary || rl.five_hour || null;
          const sec = rl.secondary || rl.seven_day || null;
          if (prim || sec) {
            planUsage = {
              fiveHourPct: prim?.used_percent ?? prim?.used_percentage ?? null,
              fiveHourResetsAt: normReset(prim?.resets_at),
              sevenDayPct: sec?.used_percent ?? sec?.used_percentage ?? null,
              sevenDayResetsAt: normReset(sec?.resets_at),
            };
          }
        }
        if (sessionTokens && (planUsage || contextPct !== null)) break;
      }
    }
    if (!sessionTokens && contextPct === null && !planUsage) return null;
    return { sessionTokens, contextPct, planUsage };
  } catch {
    return null;
  }
}

const promptText = keepNewlines
  ? rawPrompt.replace(/\r/g, '')
  : rawPrompt.replace(/\r?\n+/g, ' ').trim();

const workerUrl = process.env.WORKER_URL;
const baseHeaders = {
  'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
  'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
  'Authorization': `Bearer ${process.env.WORKER_TOKEN}`,
};

async function fetchJson(url) {
  const res = await fetch(url, { headers: baseHeaders });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text}`);
  }
  return JSON.parse(text);
}

function extractText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) {
    return result.content
      .map((c) => (typeof c === 'string' ? c : c?.text || ''))
      .join('\n');
  }
  return JSON.stringify(result);
}

function parseFirstJsonOrIds(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

class SseMcpClient {
  constructor(sseUrl) {
    this.sseUrl = sseUrl;
    this.controller = new AbortController();
    this.postUrl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.readyPromise = null;
  }

  async connect(timeoutMs = 30000) {
    const res = await fetch(this.sseUrl, {
      headers: baseHeaders,
      signal: this.controller.signal,
    });
    if (!res.ok) {
      throw new Error(`SSE connect failed (${res.status}): ${await res.text()}`);
    }

    let resolveReady;
    let rejectReady;
    this.readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const connectTimer = setTimeout(() => {
      rejectReady(new Error('Timed out waiting for MCP SSE endpoint event'));
    }, timeoutMs);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (!this.postUrl && (data.startsWith('/') || data.startsWith('http'))) {
              this.postUrl = data.startsWith('http') ? data : new URL(data, workerUrl).toString();
              clearTimeout(connectTimer);
              resolveReady();
            } else if (data.startsWith('{')) {
              const msg = JSON.parse(data);
              if (msg.id !== undefined && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) {
                  reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                } else {
                  resolve(msg.result);
                }
              }
            }
          }
        }
      } catch (err) {
        if (err?.name !== 'AbortError') {
          rejectReady(err);
          for (const { reject } of this.pending.values()) reject(err);
          this.pending.clear();
        }
      }
    })();

    await this.readyPromise;
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'cc-orchestrator-send-and-wait', version: '1.0.0' },
    });
    await this.notify('notifications/initialized');
  }

  async notify(method, params) {
    const body = params !== undefined
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', method };
    const res = await fetch(this.postUrl, {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`MCP notify ${method} failed (${res.status}): ${await res.text()}`);
    }
  }

  async request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
    });

    const res = await fetch(this.postUrl, {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!res.ok) {
      this.pending.delete(id);
      throw new Error(`MCP request ${method} HTTP ${res.status}: ${await res.text()}`);
    }
    return p;
  }

  close() {
    try { this.controller.abort(); } catch { /* ignore */ }
  }
}

async function resolvePaneId(mcp, toolMap) {
  if (explicitPane) return explicitPane;

  let sessionId = '';
  if (toolMap.has('find-session')) {
    const res = await mcp.request('tools/call', { name: 'find-session', arguments: { name: sessionName } });
    const txt = extractText(res);
    const parsed = parseFirstJsonOrIds(txt);
    if (parsed && parsed.id) sessionId = String(parsed.id);
    else {
      const m = txt.match(/\$[0-9]+/);
      if (m) sessionId = m[0];
    }
  } else if (toolMap.has('list-sessions')) {
    const res = await mcp.request('tools/call', { name: 'list-sessions', arguments: {} });
    const txt = extractText(res);
    const parsed = parseFirstJsonOrIds(txt);
    if (Array.isArray(parsed)) {
      const found = parsed.find((s) => s.name === sessionName) || parsed[0];
      if (found?.id) sessionId = String(found.id);
    } else {
      const m = txt.match(/\$[0-9]+/);
      if (m) sessionId = m[0];
    }
  }

  let windowId = '';
  if (sessionId && toolMap.has('list-windows')) {
    const res = await mcp.request('tools/call', { name: 'list-windows', arguments: { sessionId } });
    const txt = extractText(res);
    const parsed = parseFirstJsonOrIds(txt);
    if (Array.isArray(parsed) && parsed[0]?.id) {
      windowId = String(parsed[0].id);
    } else {
      const m = txt.match(/@[0-9]+/);
      if (m) windowId = m[0];
    }
  }

  if (windowId && toolMap.has('list-panes')) {
    const res = await mcp.request('tools/call', { name: 'list-panes', arguments: { windowId } });
    const txt = extractText(res);
    const parsed = parseFirstJsonOrIds(txt);
    if (Array.isArray(parsed)) {
      const active = parsed.find((p) => p.active) || parsed[0];
      if (active?.id) return String(active.id);
    }
    const m = txt.match(/%[0-9]+/);
    if (m) return m[0];
  }

  // Fallback to default first tmux pane
  return '%0';
}

async function sendPromptViaMcp(mcp, toolMap, paneId) {
  if (toolMap.has('execute-command')) {
    const schema = toolMap.get('execute-command')?.inputSchema?.properties || {};
    const args = { paneId, command: promptText };
    if ('rawMode' in schema) {
      args.rawMode = true;
    }
    if ('noEnter' in schema) {
      args.noEnter = false;
    }
    await mcp.request('tools/call', { name: 'execute-command', arguments: args });
    return;
  }

  if (toolMap.has('send-keys')) {
    const schema = toolMap.get('send-keys')?.inputSchema?.properties || {};
    const args = { paneId };
    if ('keys' in schema) args.keys = promptText;
    else if ('text' in schema) args.text = promptText;
    else args.command = promptText;
    if ('enter' in schema) args.enter = true;
    await mcp.request('tools/call', { name: 'send-keys', arguments: args });
    return;
  }

  throw new Error(`No supported send tool found on /tmux MCP (available: ${[...toolMap.keys()].join(', ')})`);
}

async function main() {
  // 1. Capture current sequence number BEFORE sending to avoid fast-finish races
  const beforeState = await fetchJson(`${workerUrl}/claude-state`);
  if (beforeState.state === 'paused_by_human' || beforeState.orchestrationPaused === true) {
    console.log(JSON.stringify({ ...beforeState, promptSent: false }, null, 2));
    process.exit(42);
  }
  const beforeSeq = Number(beforeState.seq || 0);

  // 1b. Register a single-use AG prompt ticket so UserPromptSubmit knows this prompt
  //     came from AG (not a human Remote Control barge-in). Also enforces hard 423 lock,
  //     429 priority/quota rationing, and forwards orchestrator telemetry for the dashboard.
  const orchTool = process.env.SCL_ORCHESTRATOR_NAME
    || (process.env.CODEX_CI || process.env.CODEX_THREAD_ID || process.env.CODEX_HOME ? 'Codex' : 'AG');
  const shortHost = String(process.env.SCL_SUPER_HOST || process.env.SCL_CHAUF_HOST || process.env.SCL_ORCA_HOST || os.hostname() || '').replace(/\.local$/i, '').slice(0, 28);
  const orchName = (shortHost && !orchTool.includes('·') && !orchTool.includes('@'))
    ? `${orchTool} · ${shortHost}`
    : orchTool;
  const orchModel = process.env.SCL_ORCHESTRATOR_MODEL || '';
  const orchEffort = process.env.SCL_ORCHESTRATOR_EFFORT || '';
  const orchUsage = readLocalCodexUsage();

  const requestTicket = () => fetch(`${workerUrl}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: promptText,
      orchestratorName: orchName,
      orchestratorModel: orchModel,
      orchestratorEffort: orchEffort,
      orchestratorUsage: orchUsage,
    }),
  });

  let expectRes = await requestTicket();
  if (expectRes.status === 429) {
    const rationBody = await expectRes.json().catch(() => ({
      ok: false,
      error: 'RATION_COOLDOWN',
      retryAfterSec: 60,
    }));
    const waitSec = Math.max(1, Number(rationBody.retryAfterSec || 60));
    if (!noRationWait && waitSec <= 120 && waitSec < maxWaitSec) {
      console.error(`[send-and-wait] Rationed (${rationBody.priority || 'P2'}, ${rationBody.planMode || 'normal'}): waiting ${waitSec}s — ${rationBody.reason || 'cooldown'}`);
      await new Promise((r) => setTimeout(r, waitSec * 1000));
      expectRes = await requestTicket();
    } else {
      console.log(JSON.stringify({ ...rationBody, promptSent: false }, null, 2));
      process.exit(43);
    }
  }
  if (expectRes.status === 429) {
    const rationBody = await expectRes.json().catch(() => ({ ok: false, error: 'RATION_COOLDOWN' }));
    console.log(JSON.stringify({ ...rationBody, promptSent: false }, null, 2));
    process.exit(43);
  }
  if (expectRes.status === 423) {
    const lockedBody = await expectRes.json().catch(() => ({
      ok: false,
      error: 'ORCHESTRATION_PAUSED',
      state: 'paused_by_human',
      orchestrationPaused: true,
    }));
    console.log(JSON.stringify({ ...lockedBody, promptSent: false }, null, 2));
    process.exit(42);
  }
  if (!expectRes.ok && expectRes.status !== 404) {
    const errText = await expectRes.text().catch(() => '');
    throw new Error(`HTTP ${expectRes.status} from ${workerUrl}/orchestration/expect-prompt: ${errText}`);
  }

  // 2. Connect once to /tmux MCP, resolve paneId, and send prompt in rawMode
  const mcp = new SseMcpClient(`${workerUrl}/tmux/sse`);
  let paneId = explicitPane || '%0';
  try {
    await mcp.connect();
    const listed = await mcp.request('tools/list', {});
    const toolMap = new Map((listed?.tools || []).map((t) => [t.name, t]));
    paneId = await resolvePaneId(mcp, toolMap);
    await sendPromptViaMcp(mcp, toolMap, paneId);
  } finally {
    mcp.close();
  }

  // 3. Long-poll /claude-state/wait until Claude reaches idle / waiting_permission / waiting_input / paused_by_human
  const deadline = Date.now() + maxWaitSec * 1000;
  let lastState = { state: 'working', seq: beforeSeq, paneId, timedOut: true };

  while (true) {
    const remainingSec = Math.ceil((deadline - Date.now()) / 1000);
    if (remainingSec <= 0) {
      console.log(JSON.stringify({ ...lastState, paneId, timedOut: true }, null, 2));
      process.exit(124);
    }

    const slice = Math.min(pollSliceSec, remainingSec);
    const url = `${workerUrl}/claude-state/wait?afterSeq=${encodeURIComponent(beforeSeq)}&timeout=${encodeURIComponent(slice)}`;
    const res = await fetchJson(url);
    lastState = res;
    if (res.timedOut === false) {
      // Best-effort automatic heartbeat progress update when working an active work order
      const activeOrderId = (process.env.SCL_ACTIVE_ORDER_ID || '').trim();
      const cfDomain = (process.env.SCL_CF_DOMAIN || '').trim().replace(/^\*\./, '');
      const hubUrl = process.env.SCL_DISPATCH_URL || process.env.SCL_ORDERBOOK_URL || (cfDomain ? `https://cc-dispatch.${cfDomain}` : '');
      if (activeOrderId && hubUrl && process.env.PROJECT_SLUG && res.state === 'idle') {
        const snippet = String(res.lastMessage || 'Completed Claude turn').replace(/\s+/g, ' ').trim().slice(0, 180);
        await fetch(`${hubUrl}/api/workers/${encodeURIComponent(process.env.PROJECT_SLUG)}/progress`, {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            order_id: activeOrderId,
            phase: 'heartbeat',
            summary: snippet,
            author: orchName,
          }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }

      console.log(JSON.stringify({ ...res, paneId }, null, 2));
      if (res.state === 'paused_by_human' || res.orchestrationPaused === true) {
        process.exit(42);
      }
      return;
    }
  }
}

main().catch((err) => {
  console.error(`[send-and-wait] ERROR: ${err.message || err}`);
  process.exit(1);
});
NODE_EOF
