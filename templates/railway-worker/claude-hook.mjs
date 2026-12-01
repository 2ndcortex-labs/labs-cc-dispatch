#!/usr/bin/env node
/**
 * Claude Code lifecycle hook handler for isolated Railway workers.
 * Installed outside /workspace/corhub/ (referenced from ${CLAUDE_CONFIG_DIR}/settings.json,
 * default /workspace/.config/claude/settings.json).
 *
 * Responsibilities:
 *  1. Atomically updates /tmp/claude-state.json so gateway.mjs serves deterministic
 *     GET /claude-state and GET /claude-state/wait.
 *  2. Handles /cc-chauf-barge, /cc-chauf-resume, and automatic
 *     human barge-in detection on UserPromptSubmit (via single-use AG prompt tickets).
 *  3. Records lightweight live telemetry in ${CLAUDE_CONFIG_DIR}/telemetry.json:
 *     live PreToolUse activity, model/effort, per-turn token usage, context fill %,
 *     24h/48h/7d rolling turn counts, and a redacted mini back-and-forth ticker.
 *
 * Always exits 0. Prints JSON hook output to stdout ONLY when announcing a
 * barge-in / resume transition.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  consumeAgPromptTicket,
  getAgTicketFile,
  getClaudeStateFile,
  getLastSessionFile,
  getOperatorFeedbackFile,
  getOrchestrationLockFile,
  getTelemetryFile,
  parseOrchestrationSlashCommand,
  readLastSession,
  readOperatorFeedback,
  readOrchestrationLock,
  readRawClaudeState,
  redactSnippet,
  setOrchestrationPaused,
  updateTelemetry,
  writeAtomicJson,
  writeLastSession,
} from './orchestration-control.mjs';

export const DEFAULT_STATE_FILE = getClaudeStateFile();
const MAX_MESSAGE_CHARS = 16384;

const BARGE_BANNER = '⏸ Chauffeur suspended — send /cc-chauf-resume to hand control back.';
const RESUME_BANNER = '▶ Chauffeur resumed — Chauffeur can now drive this session again.';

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

export function extractTranscriptSummary(transcriptPath) {
  const empty = { text: '', model: '', usage: null };
  if (!transcriptPath || typeof transcriptPath !== 'string') return empty;
  try {
    const stat = fs.statSync(transcriptPath);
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
    let foundText = '';
    let foundModel = '';
    let foundUsage = null;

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
      if (role !== 'assistant') continue;

      if (!foundModel && typeof msg?.model === 'string' && msg.model.trim()) {
        foundModel = msg.model.trim();
      }
      if (!foundUsage && msg?.usage && typeof msg.usage === 'object') {
        const u = msg.usage;
        const input = Number(u.input_tokens || 0);
        const output = Number(u.output_tokens || 0);
        const cacheRead = Number(u.cache_read_input_tokens || 0);
        const cacheCreation = Number(u.cache_creation_input_tokens || 0);
        foundUsage = {
          input,
          output,
          cacheRead,
          cacheCreation,
          total: input + output + cacheRead + cacheCreation,
        };
      }
      if (!foundText) {
        const text = extractTextFromContent(msg?.content);
        if (text) {
          foundText = text.length > MAX_MESSAGE_CHARS
            ? `${text.slice(0, MAX_MESSAGE_CHARS)}\n...[truncated]`
            : text;
        }
      }
      if (foundText && foundModel && foundUsage) break;
    }

    return { text: foundText, model: foundModel, usage: foundUsage };
  } catch {
    return empty;
  }
}

export function extractLastAssistantMessage(transcriptPath) {
  return extractTranscriptSummary(transcriptPath).text;
}

function readConfiguredClaudeEffort() {
  if (typeof process.env.CLAUDE_CODE_EFFORT_LEVEL === 'string' && process.env.CLAUDE_CODE_EFFORT_LEVEL.trim()) {
    return process.env.CLAUDE_CODE_EFFORT_LEVEL.trim();
  }
  try {
    const configDir = process.env.CLAUDE_CONFIG_DIR
      || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude');
    const raw = fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.effortLevel === 'string' && parsed.effortLevel.trim()) {
      return parsed.effortLevel.trim();
    }
    if (typeof parsed?.thinkingEffort === 'string' && parsed.thinkingEffort.trim()) {
      return parsed.thinkingEffort.trim();
    }
  } catch {
    // Ignore missing settings
  }
  return 'default';
}

function estimateContextLimit(modelName = '') {
  const m = String(modelName || '').toLowerCase();
  if (m.includes('1m') || m.includes('1000k')) return 1_000_000;
  return 200_000;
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

function summarizeToolTarget(toolName = '', toolInput = null) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  const cand = toolInput.file_path
    || toolInput.path
    || toolInput.command
    || toolInput.pattern
    || toolInput.query
    || toolInput.description
    || '';
  if (!cand) return '';
  const str = String(cand).trim();
  if ((toolInput.file_path || toolInput.path) && str.includes('/')) {
    return redactSnippet(path.basename(str), 48);
  }
  return redactSnippet(str, 48);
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
  const telemetryFile = options.telemetryFile || getTelemetryFile();
  const feedbackFile = options.feedbackFile || getOperatorFeedbackFile();
  const autoBargeEnabled = options.autoBarge ?? (process.env.ORCHESTRATION_AUTO_BARGE !== '0');

  const prev = readRawClaudeState(stateFile);
  const event = payload?.hook_event_name || '';
  const nowIso = new Date().toISOString();
  const hookPermissionMode = typeof payload?.permission_mode === 'string' ? payload.permission_mode.trim() : '';

  // Lightweight PreToolUse: record active tool for dashboard liveness WITHOUT bumping seq
  if (event === 'PreToolUse') {
    const tName = String(payload?.tool_name || '').trim();
    if (tName || hookPermissionMode) {
      const target = tName ? summarizeToolTarget(tName, payload?.tool_input) : '';
      updateTelemetry((t) => {
        if (tName) {
          t.claude.currentTool = tName;
          t.claude.currentToolTarget = target;
          t.claude.currentToolAt = nowIso;
        }
        if (hookPermissionMode) {
          t.claude.permissionMode = hookPermissionMode;
        }
        return t;
      }, telemetryFile);
    }
    return { state: prev, hookOutput: null };
  }

  if (event === 'Notification') {
    const ntype = payload?.notification_type || '';
    if (ntype === 'idle_prompt') {
      // Ignore delayed idle reminder so it does not trigger a duplicate wakeup after Stop
      return { state: prev, hookOutput: null };
    }
  }

  let claudeActivity = prev.claudeActivity
    || (prev.state === 'paused_by_human' || prev.state === 'waiting_operator' ? 'idle' : prev.state || 'unknown');
  let lastMessage = prev.lastMessage || '';
  let promptMessage = '';
  let toolName = '';
  let toolInputSummary = '';
  let hookOutput = null;

  switch (event) {
    case 'UserPromptSubmit': {
      claudeActivity = 'working';
      const promptText = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
      let promptSender = 'ag';

      if (promptText) {
        const slash = parseOrchestrationSlashCommand(promptText);
        if (slash?.command === 'barge') {
          promptSender = 'human';
          setOrchestrationPaused(true, {
            reason: 'slash-command',
            source: '/cc-chauf-barge',
            syncState: false,
            lockFile,
            feedbackFile,
          });
          promptMessage = 'Chauffeur suspended (/cc-chauf-barge)';
          hookOutput = buildHookNotice(
            BARGE_BANNER,
            slash.remainder
              ? `Chauffeur suspension lock is ALREADY active (set by the hook; do not run shell commands to toggle it). Begin your reply with this exact single line before addressing the user's request: "${BARGE_BANNER}"`
              : `Chauffeur suspension lock is ALREADY active (set by the hook; do not run shell commands). Reply concisely with ONLY this line: "${BARGE_BANNER}"`
          );
        } else if (slash?.command === 'resume') {
          promptSender = 'human';
          setOrchestrationPaused(false, {
            source: '/cc-chauf-resume',
            syncState: false,
            lockFile,
            feedbackFile,
          });
          promptMessage = 'Chauffeur resumed (/cc-chauf-resume)';
          hookOutput = buildHookNotice(
            RESUME_BANNER,
            slash.remainder
              ? `Chauffeur suspension lock has ALREADY been cleared (by the hook; do not run shell commands to toggle it). Begin your reply with this exact single line before addressing the user's note: "${RESUME_BANNER}"`
              : `Chauffeur suspension lock has ALREADY been cleared (by the hook; do not run shell commands). Reply concisely with ONLY this line: "${RESUME_BANNER}"`
          );
        } else if (autoBargeEnabled) {
          const matchedTicket = consumeAgPromptTicket(promptText, ticketFile);
          if (!matchedTicket) {
            promptSender = 'human';
            const res = setOrchestrationPaused(true, {
              reason: 'auto-barge',
              source: 'human-prompt',
              syncState: false,
              lockFile,
              feedbackFile,
            });
            promptMessage = 'Chauffeur suspended (human auto-barge)';
            if (res.changed) {
              hookOutput = buildHookNotice(
                BARGE_BANNER,
                `Notice: Chauffeur was just auto-suspended because the human barged in directly. The lock is ALREADY active (do not run shell commands to pause it). Begin your reply with this exact single line on its own line before answering the user: "${BARGE_BANNER}"`
              );
            }
          }
        }
      }

      updateTelemetry((t) => {
        t.orchestrator.lastSentAt = nowIso;
        t.orchestrator.lastSender = promptSender;
        if (!t.orchestrator.name) t.orchestrator.name = 'AG';
        t.claude.lastTurnStartedAt = nowIso;
        t.claude.currentTool = '';
        t.claude.currentToolTarget = '';
        t.claude.currentToolAt = '';
        if (hookPermissionMode) {
          t.claude.permissionMode = hookPermissionMode;
        }
        const snippet = redactSnippet(promptText, 96);
        if (snippet) {
          t.recentMessages.push({ sender: promptSender, text: snippet, ts: nowIso });
        }
        return t;
      }, telemetryFile);
      break;
    }
    case 'Stop': {
      claudeActivity = 'idle';
      const transcriptInfo = extractTranscriptSummary(payload?.transcript_path);
      if (typeof payload?.last_assistant_message === 'string' && payload.last_assistant_message.trim()) {
        lastMessage = payload.last_assistant_message.slice(0, MAX_MESSAGE_CHARS);
      } else if (transcriptInfo.text) {
        lastMessage = transcriptInfo.text;
      }

      const effort = readConfiguredClaudeEffort();
      updateTelemetry((t) => {
        t.claude.lastReplyAt = nowIso;
        t.claude.currentTool = '';
        t.claude.currentToolTarget = '';
        t.claude.currentToolAt = '';
        t.claude.effort = effort;
        if (hookPermissionMode) {
          t.claude.permissionMode = hookPermissionMode;
        }
        if (transcriptInfo.model) {
          t.claude.model = transcriptInfo.model;
        }
        const estLimit = estimateContextLimit(t.claude.model);
        if (!Number.isFinite(Number(t.claude.contextLimit)) || Number(t.claude.contextLimit) < estLimit) {
          t.claude.contextLimit = estLimit;
        }
        const ctxLimit = Number(t.claude.contextLimit) || estLimit;
        let turnTotal = 0;
        if (transcriptInfo.usage) {
          t.claude.lastTurnTokens = transcriptInfo.usage;
          turnTotal = transcriptInfo.usage.total;
          const ctxUsed = transcriptInfo.usage.input
            + transcriptInfo.usage.cacheRead
            + transcriptInfo.usage.cacheCreation;
          t.claude.contextUsed = ctxUsed;
          t.claude.contextPct = ctxLimit > 0 ? Math.min(100, Math.round((ctxUsed / ctxLimit) * 100)) : 0;
        }
        t.turnHistory.push({
          ts: Date.now(),
          input: transcriptInfo.usage?.input || 0,
          output: transcriptInfo.usage?.output || 0,
          cacheRead: transcriptInfo.usage?.cacheRead || 0,
          cacheCreation: transcriptInfo.usage?.cacheCreation || 0,
          total: turnTotal,
          sender: t.orchestrator.lastSender || 'ag',
        });
        const snippet = redactSnippet(lastMessage, 96);
        if (snippet) {
          t.recentMessages.push({ sender: 'claude', text: snippet, ts: nowIso });
        }
        return t;
      }, telemetryFile);
      break;
    }
    case 'PermissionRequest':
      claudeActivity = 'waiting_permission';
      toolName = String(payload?.tool_name || '');
      toolInputSummary = summarizeToolInput(payload?.tool_input);
      promptMessage = toolName ? `Permission requested for ${toolName}` : 'Permission requested';
      updateTelemetry((t) => {
        t.claude.currentTool = toolName;
        t.claude.currentToolTarget = summarizeToolTarget(toolName, payload?.tool_input);
        t.claude.currentToolAt = nowIso;
        return t;
      }, telemetryFile);
      break;
    case 'Notification':
      claudeActivity = 'waiting_input';
      promptMessage = String(payload?.message || 'Claude Code is waiting for input');
      break;
    default:
      return { state: prev, hookOutput: null };
  }

  const lock = readOrchestrationLock(lockFile);
  const feedback = readOperatorFeedback(feedbackFile);
  const effectiveState = lock.paused
    ? 'paused_by_human'
    : (feedback.waiting ? 'waiting_operator' : claudeActivity);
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
    operatorFeedback: feedback,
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
