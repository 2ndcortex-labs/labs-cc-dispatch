#!/usr/bin/env node
/**
 * Observational Claude Code lifecycle hook handler for isolated Railway workers.
 * Installed outside /workspace/corhub/ (referenced from ${CLAUDE_CONFIG_DIR}/settings.json,
 * default /workspace/.config/claude/settings.json).
 *
 * Reads hook event JSON from stdin and atomically writes /tmp/claude-state.json so
 * gateway.mjs can serve deterministic GET /claude-state and GET /claude-state/wait.
 *
 * Always exits 0 and prints nothing to stdout so it never blocks or alters Claude Code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_STATE_FILE = process.env.CLAUDE_STATE_FILE || '/tmp/claude-state.json';
const MAX_MESSAGE_CHARS = 16384;

function readExistingState(stateFile) {
  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {
    // Missing or unreadable state file on first boot
  }
  return { state: 'unknown', seq: 0 };
}

function writeAtomicJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

export function extractLastAssistantMessage(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  try {
    const stat = fs.statSync(transcriptPath);
    // Read at most the trailing 256 KB to stay fast on long sessions
    const readBytes = Math.min(stat.size, 262144);
    const fd = fs.openSync(transcriptPath, 'r');
    let chunk = '';
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, Math.max(0, stat.size - readBytes));
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }

    const lines = chunk.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = entry?.message ?? entry;
      const role = msg?.role ?? entry?.type;
      if (role === 'assistant') {
        const text = extractTextFromContent(msg?.content);
        if (text) {
          return text.length > MAX_MESSAGE_CHARS
            ? `${text.slice(0, MAX_MESSAGE_CHARS)}\n...[truncated]`
            : text;
        }
      }
    }
  } catch {
    // Best-effort only
  }
  return '';
}

function summarizeToolInput(toolInput) {
  if (!toolInput) return '';
  try {
    const raw = typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput);
    return raw.length > 500 ? `${raw.slice(0, 500)}...` : raw;
  } catch {
    return '';
  }
}

export function handleHookPayload(payload, stateFile = DEFAULT_STATE_FILE) {
  const prev = readExistingState(stateFile);
  const event = payload?.hook_event_name || '';

  if (event === 'Notification') {
    const ntype = payload?.notification_type || '';
    if (ntype === 'idle_prompt') {
      // Ignore delayed idle reminder so it does not trigger a duplicate wakeup after Stop
      return prev;
    }
  }

  let nextState = prev.state || 'unknown';
  let lastMessage = prev.lastMessage || '';
  let promptMessage = '';
  let toolName = '';
  let toolInputSummary = '';

  switch (event) {
    case 'UserPromptSubmit':
      nextState = 'working';
      break;
    case 'Stop':
      nextState = 'idle';
      if (typeof payload?.last_assistant_message === 'string' && payload.last_assistant_message.trim()) {
        lastMessage = payload.last_assistant_message.slice(0, MAX_MESSAGE_CHARS);
      } else {
        const extracted = extractLastAssistantMessage(payload?.transcript_path);
        if (extracted) lastMessage = extracted;
      }
      break;
    case 'PermissionRequest':
      nextState = 'waiting_permission';
      toolName = String(payload?.tool_name || '');
      toolInputSummary = summarizeToolInput(payload?.tool_input);
      promptMessage = toolName ? `Permission requested for ${toolName}` : 'Permission requested';
      break;
    case 'Notification':
      nextState = 'waiting_input';
      promptMessage = String(payload?.message || 'Claude Code is waiting for input');
      break;
    default:
      return prev;
  }

  const next = {
    state: nextState,
    seq: Number(prev.seq || 0) + 1,
    event,
    sessionId: payload?.session_id || prev.sessionId || '',
    cwd: payload?.cwd || prev.cwd || '',
    updatedAt: new Date().toISOString(),
    lastMessage,
    promptMessage,
    toolName,
    toolInputSummary,
  };

  writeAtomicJson(stateFile, next);
  return next;
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  if (!raw.trim()) return;
  const payload = JSON.parse(raw);
  handleHookPayload(payload, DEFAULT_STATE_FILE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    // Never fail or print to stdout from an observational hook
    process.exit(0);
  });
}
