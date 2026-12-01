#!/usr/bin/env node
/**
 * Official Claude Code statusLine collector for isolated Railway workers.
 * Configured in ${CLAUDE_CONFIG_DIR}/settings.json:
 *   "statusLine": { "type": "command", "command": "node /app/claude-statusline.mjs" }
 *
 * Reads Claude Code's official statusline JSON from stdin (model, context_window,
 * rate_limits.five_hour, rate_limits.seven_day), persists exact plan usage metrics into
 * ${CLAUDE_CONFIG_DIR}/telemetry.json for the Mission Control dashboard & priority
 * rationing governor, and prints a concise terminal status line.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectWorkerBilling, getTelemetryFile, updateTelemetry } from './orchestration-control.mjs';

function normalizeResetIso(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && String(raw).trim() !== '') {
    const ms = asNum < 1e12 ? asNum * 1000 : asNum;
    return new Date(ms).toISOString();
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function toFinitePct(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function extractFableLimit(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return { pct: null, reset: '' };
  const preferredKeys = [
    'seven_day_fable',
    'fable_seven_day',
    'seven_day_overage_included',
    'fable',
  ];
  let bucket = null;
  for (const k of preferredKeys) {
    if (rateLimits[k] && typeof rateLimits[k] === 'object') {
      bucket = rateLimits[k];
      break;
    }
  }
  if (!bucket) {
    const matchKey = Object.keys(rateLimits).find(
      (k) => /fable/i.test(k) && rateLimits[k] && typeof rateLimits[k] === 'object'
    );
    if (matchKey) bucket = rateLimits[matchKey];
  }
  if (!bucket) return { pct: null, reset: '' };
  const pct = toFinitePct(bucket.used_percentage ?? bucket.utilization ?? bucket.pct);
  const reset = normalizeResetIso(bucket.resets_at ?? bucket.resetsAt);
  return { pct, reset };
}

export function processStatusLinePayload(payload, telemetryFile = getTelemetryFile()) {
  if (!payload || typeof payload !== 'object') return '';

  const modelName = String(payload?.model?.display_name || payload?.model?.id || '').trim();
  const ctxPct = toFinitePct(payload?.context_window?.used_percentage);
  const rawCtxSize = Number(payload?.context_window?.context_window_size || 0);
  const ctxWindowSize = Number.isFinite(rawCtxSize) && rawCtxSize >= 32000 ? Math.round(rawCtxSize) : null;
  const rl = payload?.rate_limits && typeof payload.rate_limits === 'object' ? payload.rate_limits : null;
  const rateLimitKeys = rl ? Object.keys(rl).slice(0, 12) : null;
  const fivePct = toFinitePct(rl?.five_hour?.used_percentage ?? rl?.five_hour?.utilization);
  const fiveReset = normalizeResetIso(rl?.five_hour?.resets_at);
  const sevenPct = toFinitePct(rl?.seven_day?.used_percentage ?? rl?.seven_day?.utilization);
  const sevenReset = normalizeResetIso(rl?.seven_day?.resets_at);
  const fableLimit = extractFableLimit(rl);
  const rawCost = payload?.cost?.total_cost_usd;
  const sessionCostUsd = (rawCost !== null && rawCost !== undefined && rawCost !== '' && Number.isFinite(Number(rawCost)))
    ? Math.max(0, Math.round(Number(rawCost) * 10000) / 10000)
    : null;
  const billing = detectWorkerBilling();
  const nowIso = new Date().toISOString();

  updateTelemetry((t) => {
    if (modelName) {
      t.claude.model = modelName;
    }
    if (ctxPct !== null) {
      t.claude.contextPct = Math.round(ctxPct);
    }
    if (ctxWindowSize !== null) {
      t.claude.contextLimit = ctxWindowSize;
    }
    if (sessionCostUsd !== null) {
      t.claude.sessionCostUsd = sessionCostUsd;
    }
    if (
      fivePct !== null || sevenPct !== null || fableLimit.pct !== null
      || fiveReset || sevenReset || fableLimit.reset || (rateLimitKeys && rateLimitKeys.length)
    ) {
      if (fivePct !== null) t.claude.planUsage.fiveHourPct = fivePct;
      if (fiveReset) t.claude.planUsage.fiveHourResetsAt = fiveReset;
      if (sevenPct !== null) t.claude.planUsage.sevenDayPct = sevenPct;
      if (sevenReset) t.claude.planUsage.sevenDayResetsAt = sevenReset;
      if (fableLimit.pct !== null) t.claude.planUsage.fableSevenDayPct = fableLimit.pct;
      if (fableLimit.reset) t.claude.planUsage.fableSevenDayResetsAt = fableLimit.reset;
      if (rateLimitKeys && rateLimitKeys.length) t.claude.planUsage.rateLimitKeys = rateLimitKeys;
      t.claude.planUsage.updatedAt = nowIso;
    }
    return t;
  }, telemetryFile);

  const parts = [];
  if (process.env.PROJECT_SLUG) parts.push(process.env.PROJECT_SLUG);
  if (billing.mode === 'openrouter') {
    parts.push(sessionCostUsd !== null ? `OR $${sessionCostUsd.toFixed(2)}` : 'OR');
  } else if (billing.mode === 'anthropic-api' || billing.mode === 'custom-api') {
    parts.push(sessionCostUsd !== null ? `API $${sessionCostUsd.toFixed(2)}` : 'API');
  }
  if (modelName) parts.push(modelName);
  if (ctxPct !== null) parts.push(`ctx ${Math.round(ctxPct)}%`);
  if (!billing.isApiBilled) {
    const limits = [];
    if (fivePct !== null) limits.push(`5h ${Math.round(fivePct)}%`);
    if (sevenPct !== null) limits.push(`7d ${Math.round(sevenPct)}%`);
    if (fableLimit.pct !== null) limits.push(`fable ${Math.round(fableLimit.pct)}%`);
    if (limits.length) parts.push(limits.join(' · '));
  }
  return parts.join(' | ');
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  if (!raw.trim()) return;
  const payload = JSON.parse(raw);
  const line = processStatusLinePayload(payload);
  if (line) {
    process.stdout.write(`${line}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    process.exit(0);
  });
}
