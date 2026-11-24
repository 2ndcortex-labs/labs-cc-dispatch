#!/usr/bin/env node
/**
 * Claude Code lifecycle hook handler for isolated Railway workers.
 * Installed outside /workspace/corhub/ (referenced from ${CLAUDE_CONFIG_DIR}/settings.json,
 * default /workspace/.config/claude/settings.json).
 *
 * Responsibilities:
 *  1. Atomically updates /tmp/claude-state.json so gateway.mjs serves deterministic
 *     GET /claude-state and GET /claude-state/wait.
 *  2. Handles /cc-orchestration-barge, /cc-orchestration-resume, and automatic
 *     human barge-in detection on UserPromptSubmit (via single-use AG prompt tickets)
 *     so human Remote Control / terminal prompts suspend AG orchestration cleanly.
 *
 * Always exits 0. Prints JSON hook output to stdout ONLY when announcing a
 * barge-in / resume transition.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  consumeAgPromptTicket,
  getAgTicketFile,
  getClaudeStateFile,
  getLastSessionFile,
  getOrchestrationLockFile,
  parseOrchestrationSlashCommand,
  readLastSession,
  readOrchestrationLock,
  readRawClaudeState,
  setOrchestrationPaused,
  writeAtomicJson,
  writeLastSession,
} from './orchestration-control.mjs';

export const DEFAULT_STATE_FILE = getClaudeStateFile();
const MAX_MESSAGE_CHARS = 16384;

const BARGE_BANNER = '⏸ AG orchestration suspended — send /cc-orchestration-resume to hand control back.';
const RESUME_BANNER = '▶ AG orchestration resumed — Antigravity can now control this session again.';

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

function buildHookNotice(systemMessage, additionalContext) {
  return {
    systemMessage,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext,
    },
  };
}

export function processHookPayload(payload, options = {}) {
  const stateFile = options.stateFile || getClaudeStateFile();
  const lockFile = options.lockFile || getOrchestrationLockFile();
  const ticketFile = options.ticketFile || getAgTicketFile();
  const lastSessionFile = options.lastSessionFile || getLastSessionFile();
  const autoBargeEnabled = options.autoBarge ?? (process.env.ORCHESTRATION_AUTO_BARGE !== '0');

  const prev = readRawClaudeState(stateFile);
  const event = payload?.hook_event_name || '';

  if (event === 'Notification') {
    const ntype = payload?.notification_type || '';
    if (ntype === 'idle_prompt') {
      // Ignore delayed idle reminder so it does not trigger a duplicate wakeup after Stop
      return { state: prev, hookOutput: null };
    }
  }

  let claudeActivity = prev.claudeActivity || (prev.state === 'paused_by_human' ? 'idle' : prev.state || 'unknown');
  let lastMessage = prev.lastMessage || '';
  let promptMessage = '';
  let toolName = '';
  let toolInputSummary = '';
  let hookOutput = null;

  switch (event) {
    case 'UserPromptSubmit': {
      claudeActivity = 'working';
      const promptText = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
      if (promptText) {
        const slash = parseOrchestrationSlashCommand(promptText);
        if (slash?.command === 'barge') {
          setOrchestrationPaused(true, {
            reason: 'slash-command',
            source: '/cc-orchestration-barge',
            syncState: false,
            lockFile,
          });
          promptMessage = 'AG orchestration suspended (/cc-orchestration-barge)';
          hookOutput = buildHookNotice(
            BARGE_BANNER,
            slash.remainder
              ? `Antigravity orchestration lock is ALREADY active (set by the hook; do not run shell commands to toggle it). Begin your reply with this exact single line before addressing the user's request: "${BARGE_BANNER}"`
              : `Antigravity orchestration lock is ALREADY active (set by the hook; do not run shell commands). Reply concisely with ONLY this line: "${BARGE_BANNER}"`
          );
        } else if (slash?.command === 'resume') {
          setOrchestrationPaused(false, {
            source: '/cc-orchestration-resume',
            syncState: false,
            lockFile,
          });
          promptMessage = 'AG orchestration resumed (/cc-orchestration-resume)';
          hookOutput = buildHookNotice(
            RESUME_BANNER,
            slash.remainder
              ? `Antigravity orchestration lock has ALREADY been cleared (by the hook; do not run shell commands to toggle it). Begin your reply with this exact single line before addressing the user's note: "${RESUME_BANNER}"`
              : `Antigravity orchestration lock has ALREADY been cleared (by the hook; do not run shell commands). Reply concisely with ONLY this line: "${RESUME_BANNER}"`
          );
        } else if (autoBargeEnabled) {
          const matchedTicket = consumeAgPromptTicket(promptText, ticketFile);
          if (!matchedTicket) {
            const res = setOrchestrationPaused(true, {
              reason: 'auto-barge',
              source: 'human-prompt',
              syncState: false,
              lockFile,
            });
            promptMessage = 'AG orchestration suspended (human auto-barge)';
            if (res.changed) {
              hookOutput = buildHookNotice(
                BARGE_BANNER,
                `Notice: Antigravity orchestration was just auto-suspended because the human barged in directly. The lock is ALREADY active (do not run shell commands to pause it). Begin your reply with this exact single line on its own line before answering the user: "${BARGE_BANNER}"`
              );
            }
          }
        }
      }
      break;
    }
    case 'Stop':
      claudeActivity = 'idle';
      if (typeof payload?.last_assistant_message === 'string' && payload.last_assistant_message.trim()) {
        lastMessage = payload.last_assistant_message.slice(0, MAX_MESSAGE_CHARS);
      } else {
        const extracted = extractLastAssistantMessage(payload?.transcript_path);
        if (extracted) lastMessage = extracted;
      }
      break;
    case 'PermissionRequest':
      claudeActivity = 'waiting_permission';
      toolName = String(payload?.tool_name || '');
      toolInputSummary = summarizeToolInput(payload?.tool_input);
      promptMessage = toolName ? `Permission requested for ${toolName}` : 'Permission requested';
      break;
    case 'Notification':
      claudeActivity = 'waiting_input';
      promptMessage = String(payload?.message || 'Claude Code is waiting for input');
      break;
    default:
      return { state: prev, hookOutput: null };
  }

  const lock = readOrchestrationLock(lockFile);
  const effectiveState = lock.paused ? 'paused_by_human' : claudeActivity;
  const nowIso = new Date().toISOString();
  const resolvedSessionId = payload?.session_id || prev.sessionId || '';
  const resolvedCwd = payload?.cwd || prev.cwd || '';
  if (resolvedSessionId) {
    writeLastSession({ sessionId: resolvedSessionId, cwd: resolvedCwd, updatedAt: nowIso }, lastSessionFile);
  }
  const persistedSession = readLastSession(lastSessionFile);

  const next = {
    state: effectiveState,
    claudeActivity,
    seq: Number(prev.seq || 0) + 1,
    event,
    sessionId: resolvedSessionId,
    lastSessionId: resolvedSessionId || persistedSession.sessionId || '',
    cwd: resolvedCwd,
    updatedAt: nowIso,
    lastMessage,
    promptMessage,
    toolName,
    toolInputSummary,
    orchestrationPaused: lock.paused,
    pausedAt: lock.pausedAt,
    pausedReason: lock.pausedReason,
    pausedSource: lock.pausedSource,
    resumedAt: lock.resumedAt,
  };

  writeAtomicJson(stateFile, next);
  return { state: next, hookOutput };
}

export function handleHookPayload(payload, stateFile = getClaudeStateFile()) {
  return processHookPayload(payload, { stateFile }).state;
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  if (!raw.trim()) return;
  const payload = JSON.parse(raw);
  const { hookOutput } = processHookPayload(payload);
  if (hookOutput) {
    process.stdout.write(`${JSON.stringify(hookOutput)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    // Never fail from a Claude Code lifecycle hook
    process.exit(0);
  });
}
