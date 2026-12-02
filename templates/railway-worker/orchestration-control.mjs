import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TICKET_TTL_MS = 60_000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const MAX_RECENT_MESSAGES = 6;
const MAX_TURN_HISTORY = 2000;
export const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2', 'P3']);

function getDefaultConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude');
}

export function detectWorkerBilling(env = process.env, configDir = getDefaultConfigDir()) {
  const baseUrl = String(env.ANTHROPIC_BASE_URL || '').trim();
  const authToken = String(env.ANTHROPIC_AUTH_TOKEN || '').trim();
  const apiKey = String(env.ANTHROPIC_API_KEY || '').trim();
  const oauthToken = String(env.CLAUDE_CODE_OAUTH_TOKEN || '').trim();
  const defaultModel = String(
    env.ANTHROPIC_DEFAULT_SONNET_MODEL
    || env.ANTHROPIC_MODEL
    || env.ANTHROPIC_DEFAULT_OPUS_MODEL
    || ''
  ).trim();

  let providerHost = 'claude.ai';
  if (baseUrl) {
    try {
      providerHost = new URL(baseUrl).host || baseUrl;
    } catch {
      providerHost = baseUrl;
    }
  }

  let mode = 'interactive';
  if (baseUrl && authToken) {
    mode = /openrouter/i.test(baseUrl) ? 'openrouter' : 'custom-api';
  } else if (apiKey) {
    mode = 'anthropic-api';
    providerHost = baseUrl ? providerHost : 'api.anthropic.com';
  } else if (oauthToken) {
    mode = 'oauth-token';
    providerHost = 'claude.ai';
  }

  const isApiBilled = mode === 'openrouter' || mode === 'anthropic-api' || mode === 'custom-api';
  const credentialsPresent = fs.existsSync(path.join(configDir, '.credentials.json'));
  const credentialsParked = fs.existsSync(path.join(configDir, '.credentials.json.paused'));

  return {
    mode,
    isApiBilled,
    providerHost,
    defaultModel,
    credentialsPresent,
    credentialsParked,
  };
}

export function getClaudeStateFile() {
  return process.env.CLAUDE_STATE_FILE || '/tmp/claude-state.json';
}

export function getOrchestrationLockFile() {
  return process.env.ORCHESTRATION_LOCK_FILE || path.join(getDefaultConfigDir(), 'orchestration-lock.json');
}

export function getLastSessionFile() {
  return process.env.CLAUDE_LAST_SESSION_FILE || path.join(getDefaultConfigDir(), 'last-session.json');
}

export function getTelemetryFile() {
  return process.env.CLAUDE_TELEMETRY_FILE || path.join(getDefaultConfigDir(), 'telemetry.json');
}

export function getOperatorFeedbackFile() {
  return process.env.OPERATOR_FEEDBACK_FILE || path.join(getDefaultConfigDir(), 'operator-feedback.json');
}

export function getRationPolicyFile() {
  return process.env.RATION_POLICY_FILE || path.join(getDefaultConfigDir(), 'ration-policy.json');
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

export function redactSnippet(text = '', maxChars = 96) {
  let clean = normalizePrompt(text)
    .replace(/\b(github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+|sk-ant-[A-Za-z0-9_-]+|cfast_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return clean;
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

function emptyPlanUsage() {
  return {
    fiveHourPct: null,
    fiveHourResetsAt: '',
    sevenDayPct: null,
    sevenDayResetsAt: '',
    fableSevenDayPct: null,
    fableSevenDayResetsAt: '',
    rateLimitKeys: [],
    updatedAt: '',
  };
}

function emptyTelemetry() {
  return {
    orchestrator: {
      name: '',
      model: '',
      effort: '',
      lastSentAt: '',
      lastSender: '',
      turnsThisSession: 0,
      sessionTokens: { input: 0, output: 0, total: 0 },
      contextPct: null,
      planUsage: emptyPlanUsage(),
    },
    claude: {
      model: '',
      effort: '',
      permissionMode: '',
      lastReplyAt: '',
      lastTurnStartedAt: '',
      currentTool: '',
      currentToolTarget: '',
      currentToolAt: '',
      contextLimit: 200000,
      contextUsed: 0,
      contextPct: 0,
      lastTurnTokens: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreation: 0,
        total: 0,
      },
      sessionCostUsd: null,
      planUsage: emptyPlanUsage(),
    },
    turnHistory: [],
    recentMessages: [],
  };
}

export function readTelemetry(telemetryFile = getTelemetryFile()) {
  const base = emptyTelemetry();
  try {
    const raw = fs.readFileSync(telemetryFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        orchestrator: {
          ...base.orchestrator,
          ...(parsed.orchestrator || {}),
          sessionTokens: { ...base.orchestrator.sessionTokens, ...(parsed.orchestrator?.sessionTokens || {}) },
          planUsage: { ...base.orchestrator.planUsage, ...(parsed.orchestrator?.planUsage || {}) },
        },
        claude: {
          ...base.claude,
          ...(parsed.claude || {}),
          lastTurnTokens: { ...base.claude.lastTurnTokens, ...(parsed.claude?.lastTurnTokens || {}) },
          planUsage: { ...base.claude.planUsage, ...(parsed.claude?.planUsage || {}) },
        },
        turnHistory: Array.isArray(parsed.turnHistory) ? parsed.turnHistory : [],
        recentMessages: Array.isArray(parsed.recentMessages) ? parsed.recentMessages : [],
      };
    }
  } catch {
    // Missing or unreadable telemetry file
  }
  return base;
}

export function updateTelemetry(mutator, telemetryFile = getTelemetryFile()) {
  const current = readTelemetry(telemetryFile);
  const updated = mutator(current) || current;
  const cutoff = Date.now() - SEVEN_DAYS_MS;
  updated.turnHistory = (Array.isArray(updated.turnHistory) ? updated.turnHistory : [])
    .filter((t) => t && Number(t.ts) >= cutoff)
    .slice(-MAX_TURN_HISTORY);
  updated.recentMessages = (Array.isArray(updated.recentMessages) ? updated.recentMessages : [])
    .slice(-MAX_RECENT_MESSAGES);
  writeAtomicJson(telemetryFile, updated);
  return updated;
}

export function appendRecentMessage(
  { sender = 'ag', text = '', ts = new Date().toISOString() } = {},
  telemetryFile = getTelemetryFile()
) {
  const snippet = redactSnippet(text, 96);
  if (!snippet) return readTelemetry(telemetryFile);
  return updateTelemetry((t) => {
    t.recentMessages.push({ sender, text: snippet, ts });
    return t;
  }, telemetryFile);
}

export function summarizeTelemetry(telemetry = readTelemetry(), nowMs = Date.now()) {
  const history = Array.isArray(telemetry?.turnHistory) ? telemetry.turnHistory : [];
  let turns1h = 0;
  let tokens1h = 0;
  let turns24h = 0;
  let turns48h = 0;
  let turns7d = 0;
  let tokens24h = 0;
  let tokens48h = 0;
  let tokens7d = 0;

  for (const entry of history) {
    const ts = Number(entry?.ts || 0);
    const age = nowMs - ts;
    if (age < 0 || age > SEVEN_DAYS_MS) continue;
    const tok = Number(entry?.total || 0);
    turns7d += 1;
    tokens7d += tok;
    if (age <= FORTY_EIGHT_HOURS_MS) {
      turns48h += 1;
      tokens48h += tok;
    }
    if (age <= TWENTY_FOUR_HOURS_MS) {
      turns24h += 1;
      tokens24h += tok;
    }
    if (age <= ONE_HOUR_MS) {
      turns1h += 1;
      tokens1h += tok;
    }
  }

  return {
    orchestrator: telemetry.orchestrator,
    claude: telemetry.claude,
    rolling: {
      turns1h,
      tokens1h,
      turns24h,
      turns48h,
      turns7d,
      tokens24h,
      tokens48h,
      tokens7d,
    },
    recentMessages: (telemetry.recentMessages || []).slice(-MAX_RECENT_MESSAGES),
  };
}

export function readRationPolicy(policyFile = getRationPolicyFile()) {
  const defaults = {
    priority: 'P2',
    maxTurnsPerHour: 0,
    maxTokensPerHour: 0,
    boostUntil: '',
    updatedAt: '',
  };
  try {
    const raw = fs.readFileSync(policyFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const prio = VALID_PRIORITIES.has(parsed.priority) ? parsed.priority : 'P2';
      return {
        priority: prio,
        maxTurnsPerHour: Math.max(0, Number.parseInt(parsed.maxTurnsPerHour ?? 0, 10) || 0),
        maxTokensPerHour: Math.max(0, Number.parseInt(parsed.maxTokensPerHour ?? 0, 10) || 0),
        boostUntil: typeof parsed.boostUntil === 'string' ? parsed.boostUntil : '',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
    }
  } catch {
    // Missing or unreadable policy file -> default P2
  }
  return defaults;
}

export function writeRationPolicy(updates = {}, policyFile = getRationPolicyFile()) {
  const prev = readRationPolicy(policyFile);
  const nowMs = Date.now();
  const next = { ...prev, updatedAt: new Date(nowMs).toISOString() };
  if (typeof updates.priority === 'string' && VALID_PRIORITIES.has(updates.priority.toUpperCase())) {
    next.priority = updates.priority.toUpperCase();
  }
  if (updates.maxTurnsPerHour !== undefined) {
    next.maxTurnsPerHour = Math.max(0, Number.parseInt(updates.maxTurnsPerHour, 10) || 0);
  }
  if (updates.maxTokensPerHour !== undefined) {
    next.maxTokensPerHour = Math.max(0, Number.parseInt(updates.maxTokensPerHour, 10) || 0);
  }
  if (updates.clearBoost) {
    next.boostUntil = '';
  } else if (updates.boostMinutes !== undefined) {
    const mins = Math.max(0, Math.min(Number(updates.boostMinutes) || 0, 240));
    next.boostUntil = mins > 0 ? new Date(nowMs + mins * 60_000).toISOString() : '';
  }
  writeAtomicJson(policyFile, next);
  return next;
}

export function evaluateRationing({
  policy = readRationPolicy(),
  telemetry = summarizeTelemetry(),
  billing = detectWorkerBilling(),
  nowMs = Date.now(),
} = {}) {
  const prio = VALID_PRIORITIES.has(policy?.priority) ? policy.priority : 'P2';
  const plan = telemetry?.claude?.planUsage || emptyPlanUsage();
  const roll = telemetry?.rolling || { turns1h: 0, tokens1h: 0 };
  const isApiBilled = Boolean(billing?.isApiBilled);

  const fiveHourPct = Number.isFinite(Number(plan.fiveHourPct)) && plan.fiveHourPct !== null ? Number(plan.fiveHourPct) : null;
  const sevenDayPct = Number.isFinite(Number(plan.sevenDayPct)) && plan.sevenDayPct !== null ? Number(plan.sevenDayPct) : null;
  const fiveResetMs = plan.fiveHourResetsAt ? Date.parse(plan.fiveHourResetsAt) : NaN;
  const sevenResetMs = plan.sevenDayResetsAt ? Date.parse(plan.sevenDayResetsAt) : NaN;

  let weeklyPace = null;
  let hoursUntilSevenDayReset = null;
  if (!isApiBilled && sevenDayPct !== null && Number.isFinite(sevenResetMs) && sevenResetMs > nowMs) {
    hoursUntilSevenDayReset = Math.max(0, (sevenResetMs - nowMs) / 3_600_000);
    const elapsedHours = Math.max(0, Math.min(168, 168 - hoursUntilSevenDayReset));
    const expectedPct = Math.round((elapsedHours / 168) * 1000) / 10;
    const deltaPct = Math.round((sevenDayPct - expectedPct) * 10) / 10;
    weeklyPace = {
      expectedPct,
      actualPct: sevenDayPct,
      deltaPct,
      hoursUntilReset: Math.round(hoursUntilSevenDayReset * 10) / 10,
    };
  }

  let planMode = isApiBilled ? 'api_payg' : 'normal';
  if (!isApiBilled) {
    if ((fiveHourPct !== null && fiveHourPct >= 95) || (sevenDayPct !== null && sevenDayPct >= 97)) {
      planMode = 'hard_cap';
    } else if (
      hoursUntilSevenDayReset !== null
      && hoursUntilSevenDayReset <= 24
      && sevenDayPct !== null
      && sevenDayPct < 85
      && (fiveHourPct === null || fiveHourPct < 88)
    ) {
      planMode = 'sprint';
    } else if (
      (fiveHourPct !== null && fiveHourPct >= 80)
      || (weeklyPace && weeklyPace.deltaPct >= 15)
    ) {
      planMode = 'conserve';
    }
  }

  const defaultTurns = { P0: 0, P1: 40, P2: 20, P3: 8 };
  let effectiveMaxTurnsPerHour = isApiBilled
    ? (policy.maxTurnsPerHour > 0 ? policy.maxTurnsPerHour : 0)
    : (policy.maxTurnsPerHour > 0 ? policy.maxTurnsPerHour : defaultTurns[prio]);
  const effectiveMaxTokensPerHour = policy.maxTokensPerHour > 0 ? policy.maxTokensPerHour : 0;

  let effectiveCooldownSec = 0;
  let deferBackground = false;
  if (planMode === 'sprint') {
    if (prio === 'P2' || prio === 'P3') {
      effectiveMaxTurnsPerHour = effectiveMaxTurnsPerHour > 0 ? effectiveMaxTurnsPerHour * 2 : 0;
    }
    effectiveCooldownSec = 0;
  } else if (planMode === 'conserve') {
    if (prio === 'P1' && ((fiveHourPct !== null && fiveHourPct >= 85) || (weeklyPace && weeklyPace.deltaPct >= 25))) {
      effectiveCooldownSec = 30;
    } else if (prio === 'P2') {
      effectiveCooldownSec = (fiveHourPct !== null && fiveHourPct >= 85) ? 180 : 90;
      if (effectiveMaxTurnsPerHour > 0) effectiveMaxTurnsPerHour = Math.max(4, Math.floor(effectiveMaxTurnsPerHour / 2));
    } else if (prio === 'P3') {
      deferBackground = true;
    }
  } else if (planMode === 'normal') {
    if (prio === 'P3') {
      effectiveCooldownSec = 60;
    }
  }

  const boostMs = policy.boostUntil ? Date.parse(policy.boostUntil) : NaN;
  const boosted = Number.isFinite(boostMs) && boostMs > nowMs;

  let allowed = true;
  let retryAfterSec = 0;
  let reason = '';

  if (planMode === 'hard_cap') {
    allowed = false;
    const secTo5h = Number.isFinite(fiveResetMs) && fiveResetMs > nowMs ? Math.ceil((fiveResetMs - nowMs) / 1000) : 300;
    retryAfterSec = Math.max(30, Math.min(secTo5h, 900));
    reason = `Plan quota near hard cap (5h: ${fiveHourPct ?? '—'}%, 7d: ${sevenDayPct ?? '—'}%). Pausing automated sends until reset.`;
  } else if (!boosted) {
    if (deferBackground) {
      allowed = false;
      retryAfterSec = 300;
      reason = `Conservation mode active (5h: ${fiveHourPct ?? '—'}%, 7d: ${sevenDayPct ?? '—'}%). P3 background worker deferred.`;
    } else if (effectiveMaxTurnsPerHour > 0 && roll.turns1h >= effectiveMaxTurnsPerHour) {
      allowed = false;
      retryAfterSec = 180;
      reason = `${prio} hourly turn cap reached (${roll.turns1h}/${effectiveMaxTurnsPerHour} turns in last hour).`;
    } else if (effectiveMaxTokensPerHour > 0 && roll.tokens1h >= effectiveMaxTokensPerHour) {
      allowed = false;
      retryAfterSec = 180;
      reason = `${prio} hourly token cap reached (${roll.tokens1h}/${effectiveMaxTokensPerHour} tokens in last hour).`;
    } else if (effectiveCooldownSec > 0 && telemetry?.orchestrator?.lastSentAt && telemetry?.orchestrator?.lastSender === 'ag') {
      const lastMs = Date.parse(telemetry.orchestrator.lastSentAt);
      if (Number.isFinite(lastMs)) {
        const elapsedSec = Math.floor((nowMs - lastMs) / 1000);
        if (elapsedSec < effectiveCooldownSec) {
          allowed = false;
          retryAfterSec = Math.max(5, effectiveCooldownSec - elapsedSec);
          reason = `${prio} ${planMode} cooldown (${retryAfterSec}s remaining between automated sends).`;
        }
      }
    }
  }

  return {
    priority: prio,
    planMode,
    allowed,
    throttled: !allowed,
    retryAfterSec,
    reason,
    boosted,
    boostUntil: boosted ? policy.boostUntil : '',
    turns1h: roll.turns1h || 0,
    tokens1h: roll.tokens1h || 0,
    effectiveMaxTurnsPerHour,
    effectiveMaxTokensPerHour,
    effectiveCooldownSec,
    weeklyPace,
  };
}

export function readOperatorFeedback(feedbackFile = getOperatorFeedbackFile()) {
  try {
    const raw = fs.readFileSync(feedbackFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        waiting: Boolean(parsed.waiting),
        id: String(parsed.id || ''),
        question: String(parsed.question || ''),
        requestedAt: String(parsed.requestedAt || ''),
        requestedBy: String(parsed.requestedBy || ''),
        reply: String(parsed.reply || ''),
        repliedAt: String(parsed.repliedAt || ''),
        repliedBy: String(parsed.repliedBy || ''),
      };
    }
  } catch {
    // No feedback request recorded
  }
  return {
    waiting: false,
    id: '',
    question: '',
    requestedAt: '',
    requestedBy: '',
    reply: '',
    repliedAt: '',
    repliedBy: '',
  };
}

export function requestOperatorFeedback(
  {
    question = '',
    requestedBy = 'orchestrator',
    orchestratorName = '',
    orchestratorModel = '',
    orchestratorEffort = '',
    stateFile = getClaudeStateFile(),
    lockFile = getOrchestrationLockFile(),
    feedbackFile = getOperatorFeedbackFile(),
    telemetryFile = getTelemetryFile(),
  } = {}
) {
  const cleanQuestion = redactSnippet(question, 500) || 'Operator input requested';
  const now = new Date().toISOString();
  const id = crypto.randomBytes(6).toString('hex');
  const nextFeedback = {
    waiting: true,
    id,
    question: cleanQuestion,
    requestedAt: now,
    requestedBy: String(requestedBy || 'orchestrator'),
    reply: '',
    repliedAt: '',
    repliedBy: '',
  };
  writeAtomicJson(feedbackFile, nextFeedback);

  updateTelemetry((t) => {
    if (orchestratorName) t.orchestrator.name = orchestratorName;
    if (orchestratorModel) t.orchestrator.model = orchestratorModel;
    if (orchestratorEffort) t.orchestrator.effort = orchestratorEffort;
    t.recentMessages.push({ sender: 'operator_req', text: cleanQuestion, ts: now });
    return t;
  }, telemetryFile);

  const prevState = readRawClaudeState(stateFile);
  const lock = readOrchestrationLock(lockFile);
  const claudeActivity = prevState.claudeActivity || (prevState.state === 'paused_by_human' || prevState.state === 'waiting_operator' ? 'idle' : prevState.state || 'unknown');
  const nextState = {
    ...prevState,
    claudeActivity,
    state: lock.paused ? 'paused_by_human' : 'waiting_operator',
    seq: Number(prevState.seq || 0) + 1,
    event: 'OperatorFeedbackRequested',
    updatedAt: now,
    promptMessage: cleanQuestion,
    operatorFeedback: nextFeedback,
  };
  writeAtomicJson(stateFile, nextState);
  return { feedback: nextFeedback, state: nextState };
}

export function submitOperatorFeedback(
  {
    reply = '',
    approve = false,
    repliedBy = 'operator',
    stateFile = getClaudeStateFile(),
    lockFile = getOrchestrationLockFile(),
    feedbackFile = getOperatorFeedbackFile(),
    telemetryFile = getTelemetryFile(),
  } = {}
) {
  const prev = readOperatorFeedback(feedbackFile);
  const now = new Date().toISOString();
  const cleanReply = String(reply || '').trim() || (approve ? 'Approved — continue.' : 'Continued by operator.');
  const nextFeedback = {
    ...prev,
    waiting: false,
    reply: cleanReply,
    repliedAt: now,
    repliedBy: String(repliedBy || 'operator'),
  };
  writeAtomicJson(feedbackFile, nextFeedback);

  appendRecentMessage({ sender: 'human', text: cleanReply, ts: now }, telemetryFile);

  const prevState = readRawClaudeState(stateFile);
  const lock = readOrchestrationLock(lockFile);
  const claudeActivity = prevState.claudeActivity || (prevState.state === 'paused_by_human' || prevState.state === 'waiting_operator' ? 'idle' : prevState.state || 'unknown');
  const nextState = {
    ...prevState,
    claudeActivity,
    state: lock.paused ? 'paused_by_human' : (claudeActivity === 'unknown' ? 'idle' : claudeActivity),
    seq: Number(prevState.seq || 0) + 1,
    event: 'OperatorFeedbackReceived',
    updatedAt: now,
    promptMessage: `Operator replied: ${redactSnippet(cleanReply, 120)}`,
    operatorFeedback: nextFeedback,
  };
  writeAtomicJson(stateFile, nextState);
  return { feedback: nextFeedback, state: nextState };
}

export function readMergedClaudeState(
  stateFile = getClaudeStateFile(),
  lockFile = getOrchestrationLockFile(),
  lastSessionFile = getLastSessionFile(),
  telemetryFile = getTelemetryFile(),
  feedbackFile = getOperatorFeedbackFile(),
  policyFile = getRationPolicyFile()
) {
  const st = readRawClaudeState(stateFile);
  const lock = readOrchestrationLock(lockFile);
  const lastSession = readLastSession(lastSessionFile);
  const feedback = readOperatorFeedback(feedbackFile);
  const telemetry = summarizeTelemetry(readTelemetry(telemetryFile));
  const policy = readRationPolicy(policyFile);
  const billing = {
    ...detectWorkerBilling(),
    sessionCostUsd: telemetry?.claude?.sessionCostUsd ?? null,
  };
  const rationing = evaluateRationing({ policy, telemetry, billing });

  const claudeActivity = st.claudeActivity
    || (st.state === 'paused_by_human' || st.state === 'waiting_operator' ? 'idle' : st.state || 'unknown');
  const lastSessionId = st.sessionId || lastSession.sessionId || '';

  let effectiveState = st.state || 'unknown';
  if (lock.paused) {
    effectiveState = 'paused_by_human';
  } else if (feedback.waiting) {
    effectiveState = 'waiting_operator';
  } else if (effectiveState === 'paused_by_human' || effectiveState === 'waiting_operator') {
    effectiveState = claudeActivity;
  }

  return {
    ...st,
    claudeActivity,
    state: effectiveState,
    lastSessionId,
    lastSessionUpdatedAt: lastSession.updatedAt || st.updatedAt || '',
    orchestrationPaused: lock.paused,
    pausedAt: lock.pausedAt,
    pausedReason: lock.pausedReason,
    pausedSource: lock.pausedSource,
    resumedAt: lock.resumedAt,
    operatorFeedback: feedback,
    billing,
    policy,
    rationing,
    telemetry,
  };
}

export function setOrchestrationPaused(
  paused,
  {
    reason = '',
    source = '',
    syncState = true,
    stateFile = getClaudeStateFile(),
    lockFile = getOrchestrationLockFile(),
    feedbackFile = getOperatorFeedbackFile(),
  } = {}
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
    const feedback = readOperatorFeedback(feedbackFile);
    const claudeActivity = prevState.claudeActivity
      || (prevState.state === 'paused_by_human' || prevState.state === 'waiting_operator' ? 'idle' : prevState.state || 'unknown');
    nextState = {
      ...prevState,
      claudeActivity,
      state: paused ? 'paused_by_human' : (feedback.waiting ? 'waiting_operator' : (claudeActivity === 'unknown' ? 'idle' : claudeActivity)),
      seq: Number(prevState.seq || 0) + 1,
      event: paused ? 'OrchestrationPaused' : 'OrchestrationResumed',
      updatedAt: now,
      orchestrationPaused: paused,
      pausedAt: nextLock.pausedAt,
      pausedReason: nextLock.pausedReason,
      pausedSource: nextLock.pausedSource,
      resumedAt: nextLock.resumedAt,
      promptMessage: paused
        ? `Super paused (${nextLock.pausedReason || 'human-barge'})`
        : 'Super resumed',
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
    return false;
  }
  active.splice(idx, 1);
  writeAtomicJson(ticketFile, active);
  return true;
}

export function parseOrchestrationSlashCommand(promptText = '') {
  const trimmed = String(promptText || '').trim();
  const bargeMatch = trimmed.match(/^\/(?:cc-super-pause|cc-chauf-barge)(?:\s+([\s\S]*))?$/i);
  if (bargeMatch) {
    return { command: 'barge', remainder: (bargeMatch[1] || '').trim() };
  }
  const resumeMatch = trimmed.match(/^\/(?:cc-super-resume|cc-chauf-resume)(?:\s+([\s\S]*))?$/i);
  if (resumeMatch) {
    return { command: 'resume', remainder: (resumeMatch[1] || '').trim() };
  }
  return null;
}
