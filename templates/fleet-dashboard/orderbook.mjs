/**
 * D1 (SQLite) Orderbook & Periodic Progress Store for CC Orchestrations.
 *
 * Keyed strictly by worker_slug so each orchestration session queries/claims
 * only its own work orders and posts/reads its own progress updates, while
 * admins and the Mission Control dashboard can inspect across all workers.
 *
 * Retention: 60 days for progress_updates and terminal work_orders
 * (completed / failed / cancelled). Active / queued orders are never pruned.
 */

export const RETENTION_DAYS = 60;
export const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const VALID_ORDER_STATUSES = new Set([
  'queued',
  'claimed',
  'in_progress',
  'waiting_operator',
  'completed',
  'failed',
  'cancelled',
]);
const ACTIVE_ORDER_STATUSES = ['claimed', 'in_progress', 'waiting_operator'];
const TERMINAL_ORDER_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function redactText(text = '', maxChars = 1000) {
  let clean = String(text || '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/\b(github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+|sk-ant-[A-Za-z0-9_-]+|cfast_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return clean;
}

function safeParseJson(raw, fallback = {}) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function serializeJsonField(val, maxBytes = 65536) {
  if (val === undefined || val === null || val === '') return '{}';
  let str;
  if (typeof val === 'string') {
    try {
      str = JSON.stringify(JSON.parse(val));
    } catch {
      str = JSON.stringify({ raw: val });
    }
  } else {
    str = JSON.stringify(val);
  }
  if (str.length > maxBytes) {
    throw new Error(`JSON field exceeds maximum size (${maxBytes} bytes)`);
  }
  return str;
}

function formatOrderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    worker_slug: row.worker_slug,
    title: row.title,
    payload: safeParseJson(row.payload_json, {}),
    priority: Number(row.priority ?? 2),
    status: row.status,
    external_ref: row.external_ref || '',
    claimed_by: row.claimed_by || '',
    claimed_at: row.claimed_at || '',
    started_at: row.started_at || '',
    completed_at: row.completed_at || '',
    result_summary: row.result_summary || '',
    result: safeParseJson(row.result_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function formatProgressRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    worker_slug: row.worker_slug,
    order_id: row.order_id || '',
    phase: row.phase || 'progress',
    percent: row.percent === null || row.percent === undefined ? null : Number(row.percent),
    summary: row.summary || '',
    details: safeParseJson(row.details_json, {}),
    author: row.author || 'orchestrator',
    created_at: row.created_at,
  };
}

function generateOrderId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `ord_${hex}`;
}

export async function createWorkOrder(db, input = {}) {
  const workerSlug = String(input.worker_slug || input.workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(workerSlug)) {
    throw new Error('Invalid worker_slug (must be lowercase alphanumeric with hyphens)');
  }
  const title = redactText(input.title || '', 240);
  if (!title) {
    throw new Error('title is required');
  }
  const rawPrio = input.priority === undefined || input.priority === null || input.priority === ''
    ? 2
    : Number.parseInt(String(input.priority).replace(/^P/i, ''), 10);
  const priority = Number.isFinite(rawPrio) ? Math.max(0, Math.min(3, rawPrio)) : 2;
  const payloadJson = serializeJsonField(input.payload ?? input.payload_json ?? {});
  const externalRef = String(input.external_ref || input.externalRef || '').trim().slice(0, 160);
  const now = new Date().toISOString();

  if (externalRef) {
    const existing = await db.prepare(
      'SELECT * FROM work_orders WHERE worker_slug = ? AND external_ref = ? LIMIT 1'
    ).bind(workerSlug, externalRef).first();
    if (existing) {
      return { created: false, deduplicated: true, order: formatOrderRow(existing) };
    }
  }

  const id = generateOrderId();
  await db.prepare(
    `INSERT INTO work_orders (
      id, worker_slug, title, payload_json, priority, status, external_ref, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`
  ).bind(id, workerSlug, title, payloadJson, priority, externalRef || null, now, now).run();

  const created = await db.prepare('SELECT * FROM work_orders WHERE id = ?').bind(id).first();
  return { created: true, deduplicated: false, order: formatOrderRow(created) };
}

export async function listWorkOrders(db, { workerSlug = '', status = '', limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(Number.parseInt(limit || '50', 10) || 50, 200));
  const where = [];
  const params = [];

  if (workerSlug) {
    where.push('worker_slug = ?');
    params.push(workerSlug);
  }
  if (status && status !== 'all') {
    const parts = String(status).split(',').map((s) => s.trim()).filter((s) => VALID_ORDER_STATUSES.has(s));
    if (parts.length === 1) {
      where.push('status = ?');
      params.push(parts[0]);
    } else if (parts.length > 1) {
      where.push(`status IN (${parts.map(() => '?').join(',')})`);
      params.push(...parts);
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `
    SELECT * FROM work_orders
    ${whereSql}
    ORDER BY
      CASE status
        WHEN 'waiting_operator' THEN 0
        WHEN 'in_progress' THEN 1
        WHEN 'claimed' THEN 2
        WHEN 'queued' THEN 3
        ELSE 4
      END ASC,
      priority ASC,
      created_at DESC
    LIMIT ?
  `;
  params.push(cap);
  const res = await db.prepare(sql).bind(...params).all();
  return (res.results || []).map(formatOrderRow);
}

export async function claimNextWorkOrder(db, workerSlug, claimedBy = 'orchestrator') {
  if (!VALID_SLUG_RE.test(workerSlug)) {
    throw new Error('Invalid worker_slug');
  }
  const now = new Date().toISOString();
  const actor = redactText(claimedBy || 'orchestrator', 120) || 'orchestrator';

  const row = await db.prepare(
    `UPDATE work_orders
     SET status = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?
     WHERE id = (
       SELECT id FROM work_orders
       WHERE worker_slug = ? AND status = 'queued'
       ORDER BY priority ASC, created_at ASC
       LIMIT 1
     )
     RETURNING *`
  ).bind(actor, now, now, workerSlug).first();

  if (!row) return null;

  await recordProgressUpdate(db, workerSlug, {
    order_id: row.id,
    phase: 'claimed',
    percent: 0,
    summary: `Claimed work order: ${row.title}`,
    author: actor,
  });

  return formatOrderRow(row);
}

export async function updateWorkOrder(db, workerSlug, orderId, updates = {}) {
  const existing = await db.prepare(
    'SELECT * FROM work_orders WHERE id = ? AND worker_slug = ? LIMIT 1'
  ).bind(orderId, workerSlug).first();
  if (!existing) return null;

  const now = new Date().toISOString();
  let nextStatus = existing.status;
  if (typeof updates.status === 'string' && updates.status.trim()) {
    const s = updates.status.trim();
    if (!VALID_ORDER_STATUSES.has(s)) {
      throw new Error(`Invalid status '${s}'`);
    }
    nextStatus = s;
  }

  let nextPriority = existing.priority;
  if (updates.priority !== undefined && updates.priority !== null && updates.priority !== '') {
    const p = Number.parseInt(String(updates.priority).replace(/^P/i, ''), 10);
    if (Number.isFinite(p)) nextPriority = Math.max(0, Math.min(3, p));
  }

  const nextSummary = updates.result_summary !== undefined
    ? redactText(updates.result_summary, 2000)
    : existing.result_summary;
  const nextResultJson = updates.result !== undefined || updates.result_json !== undefined
    ? serializeJsonField(updates.result ?? updates.result_json)
    : existing.result_json;

  let startedAt = existing.started_at || '';
  let completedAt = existing.completed_at || '';
  let claimedBy = existing.claimed_by || '';
  let claimedAt = existing.claimed_at || '';

  if (nextStatus === 'in_progress' && !startedAt) startedAt = now;
  if (TERMINAL_ORDER_STATUSES.has(nextStatus)) completedAt = now;
  if (nextStatus === 'queued') {
    claimedBy = '';
    claimedAt = '';
    startedAt = '';
    completedAt = '';
  }

  await db.prepare(
    `UPDATE work_orders
     SET status = ?, priority = ?, claimed_by = ?, claimed_at = ?, started_at = ?, completed_at = ?,
         result_summary = ?, result_json = ?, updated_at = ?
     WHERE id = ? AND worker_slug = ?`
  ).bind(
    nextStatus,
    nextPriority,
    claimedBy,
    claimedAt,
    startedAt,
    completedAt,
    nextSummary,
    nextResultJson,
    now,
    orderId,
    workerSlug
  ).run();

  if (nextStatus !== existing.status || updates.result_summary) {
    const phaseMap = {
      queued: 'requeued',
      claimed: 'claimed',
      in_progress: 'building',
      waiting_operator: 'blocked',
      completed: 'done',
      failed: 'failed',
      cancelled: 'cancelled',
    };
    const pct = nextStatus === 'completed' ? 100 : null;
    const msg = nextSummary || `Order status changed: ${existing.status} → ${nextStatus}`;
    await recordProgressUpdate(db, workerSlug, {
      order_id: orderId,
      phase: phaseMap[nextStatus] || nextStatus,
      percent: pct,
      summary: msg,
      author: updates.author || existing.claimed_by || 'orchestrator',
    });
  }

  const refreshed = await db.prepare('SELECT * FROM work_orders WHERE id = ?').bind(orderId).first();
  return formatOrderRow(refreshed);
}

export async function recordProgressUpdate(db, workerSlug, input = {}) {
  if (!VALID_SLUG_RE.test(workerSlug)) {
    throw new Error('Invalid worker_slug');
  }
  const summary = redactText(input.summary || input.message || '', 1000);
  if (!summary) {
    throw new Error('summary is required');
  }
  const orderId = String(input.order_id || input.orderId || '').trim().slice(0, 64);
  const phase = String(input.phase || 'progress').trim().toLowerCase().slice(0, 40) || 'progress';
  let percent = null;
  if (input.percent !== undefined && input.percent !== null && input.percent !== '') {
    const p = Number(input.percent);
    if (Number.isFinite(p)) percent = Math.max(0, Math.min(100, Math.round(p)));
  }
  const detailsJson = serializeJsonField(input.details ?? input.details_json ?? {}, 32768);
  const author = redactText(input.author || 'orchestrator', 64) || 'orchestrator';
  const now = new Date().toISOString();

  const res = await db.prepare(
    `INSERT INTO progress_updates (worker_slug, order_id, phase, percent, summary, details_json, author, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`
  ).bind(workerSlug, orderId, phase, percent, summary, detailsJson, author, now).first();

  if (orderId) {
    await db.prepare(
      `UPDATE work_orders
       SET status = CASE WHEN status = 'claimed' THEN 'in_progress' ELSE status END,
           started_at = CASE WHEN started_at = '' THEN ? ELSE started_at END,
           updated_at = ?
       WHERE id = ? AND worker_slug = ?`
    ).bind(now, now, orderId, workerSlug).run();
  }

  return formatProgressRow(res);
}

export async function listProgressUpdates(db, { workerSlug = '', orderId = '', phase = '', since = '', limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(Number.parseInt(limit || '50', 10) || 50, 200));
  const where = [];
  const params = [];

  if (workerSlug) {
    where.push('worker_slug = ?');
    params.push(workerSlug);
  }
  if (orderId) {
    where.push('order_id = ?');
    params.push(orderId);
  }
  if (phase) {
    where.push('phase = ?');
    params.push(String(phase).trim().toLowerCase());
  }
  if (since) {
    const parsed = Date.parse(String(since));
    if (Number.isFinite(parsed)) {
      where.push('created_at >= ?');
      params.push(new Date(parsed).toISOString());
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT * FROM progress_updates ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`;
  params.push(cap);
  const res = await db.prepare(sql).bind(...params).all();
  return (res.results || []).map(formatProgressRow);
}

export async function getFleetOrderbookSummary(db) {
  if (!db) return { byWorker: new Map(), totalQueued: 0, totalActive: 0 };

  const [countsRes, openRes, progressRes] = await Promise.all([
    db.prepare(
      `SELECT worker_slug, status, COUNT(*) AS cnt
       FROM work_orders
       WHERE status IN ('queued', 'claimed', 'in_progress', 'waiting_operator')
       GROUP BY worker_slug, status`
    ).all(),
    db.prepare(
      `SELECT * FROM work_orders
       WHERE status IN ('waiting_operator', 'in_progress', 'claimed', 'queued')
       ORDER BY
         CASE status
           WHEN 'waiting_operator' THEN 0
           WHEN 'in_progress' THEN 1
           WHEN 'claimed' THEN 2
           ELSE 3
         END ASC,
         priority ASC,
         created_at ASC
       LIMIT 200`
    ).all(),
    db.prepare(
      `SELECT p.* FROM progress_updates p
       INNER JOIN (
         SELECT worker_slug, MAX(id) AS max_id
         FROM progress_updates
         GROUP BY worker_slug
       ) latest ON p.id = latest.max_id`
    ).all(),
  ]);

  const byWorker = new Map();
  const ensure = (slug) => {
    if (!byWorker.has(slug)) {
      byWorker.set(slug, { queuedCount: 0, activeCount: 0, activeOrder: null, items: [], latestProgress: null });
    }
    return byWorker.get(slug);
  };

  let totalQueued = 0;
  let totalActive = 0;
  for (const row of countsRes.results || []) {
    const entry = ensure(row.worker_slug);
    const cnt = Number(row.cnt || 0);
    if (row.status === 'queued') {
      entry.queuedCount += cnt;
      totalQueued += cnt;
    } else if (ACTIVE_ORDER_STATUSES.includes(row.status)) {
      entry.activeCount += cnt;
      totalActive += cnt;
    }
  }

  for (const row of openRes.results || []) {
    const entry = ensure(row.worker_slug);
    const formatted = formatOrderRow(row);
    if (ACTIVE_ORDER_STATUSES.includes(row.status) && !entry.activeOrder) {
      entry.activeOrder = formatted;
    }
    if (entry.items.length < 5) {
      entry.items.push(formatted);
    }
  }

  for (const row of progressRes.results || []) {
    const entry = ensure(row.worker_slug);
    entry.latestProgress = formatProgressRow(row);
  }

  return { byWorker, totalQueued, totalActive };
}

export async function pruneExpiredRecords(db, retentionDays = RETENTION_DAYS, nowMs = Date.now()) {
  const cutoffIso = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const progDel = await db.prepare(
    'DELETE FROM progress_updates WHERE created_at < ?'
  ).bind(cutoffIso).run();
  const ordDel = await db.prepare(
    `DELETE FROM work_orders
     WHERE status IN ('completed', 'failed', 'cancelled') AND updated_at < ?`
  ).bind(cutoffIso).run();
  let deletedWaits = 0;
  try {
    const waitDel = await db.prepare(
      `DELETE FROM external_waits
       WHERE state = 'cleared' AND updated_at < ?`
    ).bind(cutoffIso).run();
    deletedWaits = Number(waitDel?.meta?.changes ?? waitDel?.changes ?? 0);
  } catch {
    deletedWaits = 0;
  }

  return {
    retentionDays,
    cutoffIso,
    deletedProgress: Number(progDel?.meta?.changes ?? progDel?.changes ?? 0),
    deletedOrders: Number(ordDel?.meta?.changes ?? ordDel?.changes ?? 0),
    deletedWaits,
  };
}

function formatExternalWaitRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    worker_slug: row.worker_slug,
    item: row.item_ref,
    what: row.what,
    who_acts: row.who_acts || '',
    how_observed: row.how_observed || '',
    atlas: row.atlas || '',
    state: row.state === 'cleared' ? 'cleared' : 'open',
    set_date: row.set_date || '',
    cleared_date: row.cleared_date || '',
    cleared_words: row.cleared_words || '',
    third_party_notice_url: row.third_party_notice_url || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function upsertExternalWait(db, workerSlug, input = {}) {
  const cleanSlug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanSlug)) {
    throw new Error('Invalid worker_slug');
  }
  const itemRef = String(input.item || input.item_ref || '').trim().slice(0, 240);
  const what = redactText(String(input.what || '').trim(), 500);
  if (!itemRef) throw new Error('item is required');
  if (!what) throw new Error('what is required');
  const rawState = String(input.state || 'open').trim().toLowerCase();
  if (rawState !== 'open' && rawState !== 'cleared') {
    throw new Error('state must be open or cleared');
  }
  const whoActs = redactText(String(input['who-acts'] ?? input.who_acts ?? '').trim(), 240);
  const howObserved = redactText(String(input['how-observed'] ?? input.how_observed ?? '').trim(), 500);
  const atlas = String(input.atlas || '').trim().slice(0, 120);
  const setDate = String(input['set-date'] ?? input.set_date ?? '').trim().slice(0, 64);
  const clearedDate = String(input['cleared-date'] ?? input.cleared_date ?? '').trim().slice(0, 64);
  const clearedWords = redactText(String(input['cleared-words'] ?? input.cleared_words ?? '').trim(), 500);
  const thirdPartyUrl = String(input['3rdparty-notice-url'] ?? input.third_party_notice_url ?? '').trim().slice(0, 500);
  const now = new Date().toISOString();

  const existing = await db.prepare(
    'SELECT * FROM external_waits WHERE worker_slug = ? AND item_ref = ? AND what = ?'
  ).bind(cleanSlug, itemRef, what).first();

  let waitId;
  if (existing) {
    waitId = existing.id;
    await db.prepare(
      `UPDATE external_waits
       SET who_acts = ?, how_observed = ?, atlas = ?, state = ?, set_date = ?,
           cleared_date = ?, cleared_words = ?, third_party_notice_url = ?, updated_at = ?
       WHERE id = ?`
    ).bind(
      whoActs || existing.who_acts || '',
      howObserved || existing.how_observed || '',
      atlas || existing.atlas || '',
      rawState,
      setDate || existing.set_date || '',
      rawState === 'cleared' ? (clearedDate || now) : '',
      rawState === 'cleared' ? clearedWords : '',
      thirdPartyUrl || existing.third_party_notice_url || '',
      now,
      waitId
    ).run();
  } else {
    waitId = `ext_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await db.prepare(
      `INSERT INTO external_waits
         (id, worker_slug, item_ref, what, who_acts, how_observed, atlas, state,
          set_date, cleared_date, cleared_words, third_party_notice_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      waitId,
      cleanSlug,
      itemRef,
      what,
      whoActs,
      howObserved,
      atlas,
      rawState,
      setDate || now,
      rawState === 'cleared' ? (clearedDate || now) : '',
      rawState === 'cleared' ? clearedWords : '',
      thirdPartyUrl,
      now,
      now
    ).run();
  }

  try {
    await recordProgressUpdate(db, cleanSlug, {
      phase: rawState === 'open' ? 'blocked' : 'progress',
      summary: rawState === 'open'
        ? `External wait opened (${itemRef}): ${what}`
        : `External wait cleared (${itemRef}): ${what}`,
      author: 'roadwork',
    });
  } catch {
    // Non-fatal if progress log fails
  }

  const saved = await db.prepare('SELECT * FROM external_waits WHERE id = ?').bind(waitId).first();
  return formatExternalWaitRow(saved);
}

export async function listExternalWaits(db, { workerSlug = '', itemRef = '', state = '', limit = 50 } = {}) {
  const clauses = [];
  const binds = [];
  if (workerSlug) {
    clauses.push('worker_slug = ?');
    binds.push(String(workerSlug).trim().toLowerCase());
  }
  if (itemRef) {
    clauses.push('item_ref = ?');
    binds.push(String(itemRef).trim());
  }
  if (state === 'open' || state === 'cleared') {
    clauses.push('state = ?');
    binds.push(state);
  }
  const lim = Math.min(Math.max(Number.parseInt(String(limit || '50'), 10) || 50, 1), 200);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await db.prepare(
    `SELECT * FROM external_waits ${where} ORDER BY CASE WHEN state = 'open' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?`
  ).bind(...binds, lim).all();
  return (res.results || []).map(formatExternalWaitRow);
}

export async function clearExternalWaitById(db, waitId, { clearedWords = 'Marked cleared via CC Dispatch', actor = 'operator' } = {}) {
  const existing = await db.prepare('SELECT * FROM external_waits WHERE id = ?').bind(String(waitId || '').trim()).first();
  if (!existing) return null;
  const now = new Date().toISOString();
  const cleanWords = redactText(String(clearedWords || 'Marked cleared via CC Dispatch').trim(), 500);
  await db.prepare(
    `UPDATE external_waits
     SET state = 'cleared', cleared_date = ?, cleared_words = ?, updated_at = ?
     WHERE id = ?`
  ).bind(now, cleanWords, now, existing.id).run();

  try {
    await recordProgressUpdate(db, existing.worker_slug, {
      phase: 'progress',
      summary: `External wait cleared (${existing.item_ref}): ${existing.what} — ${cleanWords}`,
      author: actor || 'operator',
    });
  } catch {
    // Non-fatal
  }
  const refreshed = await db.prepare('SELECT * FROM external_waits WHERE id = ?').bind(existing.id).first();
  return formatExternalWaitRow(refreshed);
}

export async function getFleetExternalWaitsSummary(db) {
  const res = await db.prepare(
    `SELECT * FROM external_waits WHERE state = 'open' ORDER BY updated_at DESC LIMIT 200`
  ).all();
  const byWorker = new Map();
  let totalOpen = 0;
  for (const row of res.results || []) {
    const formatted = formatExternalWaitRow(row);
    if (!byWorker.has(formatted.worker_slug)) byWorker.set(formatted.worker_slug, []);
    byWorker.get(formatted.worker_slug).push(formatted);
    totalOpen += 1;
  }
  return { byWorker, totalOpen };
}
