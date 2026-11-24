import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TICKET_TTL_MS = 60_000;

export function getClaudeStateFile() {
  return process.env.CLAUDE_STATE_FILE || '/tmp/claude-state.json';
}

export function getOrchestrationLockFile() {
  if (process.env.ORCHESTRATION_LOCK_FILE) {
    return process.env.ORCHESTRATION_LOCK_FILE;
  }
  const configDir = process.env.CLAUDE_CONFIG_DIR
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude');
  return path.join(configDir, 'orchestration-lock.json');
}

export function getLastSessionFile() {
  if (process.env.CLAUDE_LAST_SESSION_FILE) {
    return process.env.CLAUDE_LAST_SESSION_FILE;
  }
  const configDir = process.env.CLAUDE_CONFIG_DIR
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude');
  return path.join(configDir, 'last-session.json');
}

export function getAgTicketFile() {
  return process.env.AG_TICKET_FILE || '/tmp/ag-prompt-tickets.json';
}

export function writeAtomicJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function normalizePrompt(text = '') {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

export function digestPrompt(text = '') {
  const normalized = normalizePrompt(text);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function readOrchestrationLock(lockFile = getOrchestrationLockFile()) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        paused: Boolean(parsed.paused),
        pausedAt: parsed.pausedAt || '',
        pausedReason: parsed.pausedReason || '',
        pausedSource: parsed.pausedSource || '',
        resumedAt: parsed.resumedAt || '',
        resumedSource: parsed.resumedSource || '',
      };
    }
  } catch {
    // No lock file yet -> not paused
  }
  return {
    paused: false,
    pausedAt: '',
    pausedReason: '',
    pausedSource: '',
    resumedAt: '',
    resumedSource: '',
  };
}

export function readRawClaudeState(stateFile = getClaudeStateFile()) {
  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return { state: 'unknown', seq: 0, ...parsed };
    }
  } catch {
    // Missing or unreadable state file before first hook event
  }
  return { state: 'unknown', seq: 0 };
}

export function readLastSession(lastSessionFile = getLastSessionFile()) {
  try {
    const raw = fs.readFileSync(lastSessionFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const sid = typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '';
      return {
        sessionId: /^[A-Za-z0-9._-]+$/.test(sid) ? sid : '',
        cwd: typeof parsed.cwd === 'string' ? parsed.cwd : '',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
    }
  } catch {
    // No persistent session recorded yet
  }
  return { sessionId: '', cwd: '', updatedAt: '' };
}

export function writeLastSession(
  { sessionId = '', cwd = '', updatedAt = new Date().toISOString() } = {},
  lastSessionFile = getLastSessionFile()
) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid || !/^[A-Za-z0-9._-]+$/.test(sid)) return null;
  const record = { sessionId: sid, cwd: String(cwd || ''), updatedAt };
  writeAtomicJson(lastSessionFile, record);
  return record;
}

export function readMergedClaudeState(
  stateFile = getClaudeStateFile(),
  lockFile = getOrchestrationLockFile(),
  lastSessionFile = getLastSessionFile()
) {
  const st = readRawClaudeState(stateFile);
  const lock = readOrchestrationLock(lockFile);
  const lastSession = readLastSession(lastSessionFile);
  const claudeActivity = st.claudeActivity || (st.state === 'paused_by_human' ? 'idle' : st.state || 'unknown');
  const lastSessionId = st.sessionId || lastSession.sessionId || '';
  return {
    ...st,
    claudeActivity,
    state: lock.paused ? 'paused_by_human' : (st.state === 'paused_by_human' ? claudeActivity : (st.state || 'unknown')),
    lastSessionId,
    lastSessionUpdatedAt: lastSession.updatedAt || st.updatedAt || '',
    orchestrationPaused: lock.paused,
    pausedAt: lock.pausedAt,
    pausedReason: lock.pausedReason,
    pausedSource: lock.pausedSource,
    resumedAt: lock.resumedAt,
  };
}

export function setOrchestrationPaused(
  paused,
  { reason = '', source = '', syncState = true, stateFile = getClaudeStateFile(), lockFile = getOrchestrationLockFile() } = {}
) {
  const prevLock = readOrchestrationLock(lockFile);
  const now = new Date().toISOString();
  const nextLock = paused
    ? {
        paused: true,
        pausedAt: prevLock.paused && prevLock.pausedAt ? prevLock.pausedAt : now,
        pausedReason: reason || prevLock.pausedReason || 'human-barge',
        pausedSource: source || prevLock.pausedSource || 'manual',
        resumedAt: prevLock.resumedAt || '',
        resumedSource: prevLock.resumedSource || '',
      }
    : {
        paused: false,
        pausedAt: '',
        pausedReason: '',
        pausedSource: '',
        resumedAt: now,
        resumedSource: source || 'manual',
      };

  writeAtomicJson(lockFile, nextLock);

  let nextState = null;
  if (syncState) {
    const prevState = readRawClaudeState(stateFile);
    const claudeActivity = prevState.claudeActivity || (prevState.state === 'paused_by_human' ? 'idle' : prevState.state || 'unknown');
    nextState = {
      ...prevState,
      claudeActivity,
      state: paused ? 'paused_by_human' : (claudeActivity === 'unknown' ? 'idle' : claudeActivity),
      seq: Number(prevState.seq || 0) + 1,
      event: paused ? 'OrchestrationPaused' : 'OrchestrationResumed',
      updatedAt: now,
      orchestrationPaused: paused,
      pausedAt: nextLock.pausedAt,
      pausedReason: nextLock.pausedReason,
      pausedSource: nextLock.pausedSource,
      resumedAt: nextLock.resumedAt,
      promptMessage: paused
        ? `AG orchestration suspended (${nextLock.pausedReason || 'human-barge'})`
        : 'AG orchestration resumed',
    };
    writeAtomicJson(stateFile, nextState);
  }

  return {
    changed: prevLock.paused !== paused,
    lock: nextLock,
    state: nextState,
  };
}

function readActiveTickets(ticketFile = getAgTicketFile(), nowMs = Date.now()) {
  try {
    const raw = fs.readFileSync(ticketFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((t) => t && typeof t.digest === 'string' && Number(t.expiresAt) > nowMs);
    }
  } catch {
    // Missing or unreadable ticket file
  }
  return [];
}

export function registerAgPromptTicket(
  promptText,
  { ttlMs = DEFAULT_TICKET_TTL_MS, dedupeWindowMs = 15_000, ticketFile = getAgTicketFile() } = {}
) {
  const nowMs = Date.now();
  const active = readActiveTickets(ticketFile, nowMs);
  const digest = digestPrompt(promptText);
  const expiresAt = nowMs + Math.max(5000, Math.min(ttlMs, 300_000));
  const recentIdx = active.findIndex(
    (t) => t.digest === digest && (nowMs - Number(t.createdAt || 0)) <= dedupeWindowMs
  );
  if (recentIdx !== -1) {
    active[recentIdx].expiresAt = Math.max(Number(active[recentIdx].expiresAt || 0), expiresAt);
  } else {
    active.push({ digest, createdAt: nowMs, expiresAt });
  }
  // Keep list bounded
  const trimmed = active.slice(-32);
  writeAtomicJson(ticketFile, trimmed);
  return { digest, expiresAt };
}

export function consumeAgPromptTicket(promptText, ticketFile = getAgTicketFile()) {
  const nowMs = Date.now();
  const active = readActiveTickets(ticketFile, nowMs);
  if (active.length === 0) return false;
  const digest = digestPrompt(promptText);
  const idx = active.findIndex((t) => t.digest === digest);
  if (idx === -1) {
    // Persist pruned expired tickets if needed
    return false;
  }
  active.splice(idx, 1);
  writeAtomicJson(ticketFile, active);
  return true;
}

export function parseOrchestrationSlashCommand(promptText = '') {
  const trimmed = String(promptText || '').trim();
  const bargeMatch = trimmed.match(/^\/cc-orchestration-barge(?:\s+([\s\S]*))?$/i);
  if (bargeMatch) {
    return { command: 'barge', remainder: (bargeMatch[1] || '').trim() };
  }
  const resumeMatch = trimmed.match(/^\/cc-orchestration-resume(?:\s+([\s\S]*))?$/i);
  if (resumeMatch) {
    return { command: 'resume', remainder: (resumeMatch[1] || '').trim() };
  }
  return null;
}
