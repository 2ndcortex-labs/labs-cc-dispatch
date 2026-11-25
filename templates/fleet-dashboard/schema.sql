-- CC Orchestrations D1 (SQLite) Schema: Per-Worker Orderbook & Progress Feed
-- Retention policy: 60 days for progress_updates and terminal work_orders
-- (completed / failed / cancelled), pruned daily via Worker Cron Trigger.

CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  worker_slug TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'in_progress', 'waiting_operator', 'completed', 'failed', 'cancelled')),
  external_ref TEXT,
  claimed_by TEXT NOT NULL DEFAULT '',
  claimed_at TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  completed_at TEXT NOT NULL DEFAULT '',
  result_summary TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_external_ref
  ON work_orders(worker_slug, external_ref)
  WHERE external_ref IS NOT NULL AND external_ref != '';

CREATE INDEX IF NOT EXISTS idx_work_orders_queue
  ON work_orders(worker_slug, status, priority ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_work_orders_updated
  ON work_orders(updated_at DESC);

CREATE TABLE IF NOT EXISTS progress_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  worker_slug TEXT NOT NULL,
  order_id TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL DEFAULT 'progress',
  percent INTEGER,
  summary TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  author TEXT NOT NULL DEFAULT 'orchestrator',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_progress_worker_time
  ON progress_updates(worker_slug, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_progress_order_time
  ON progress_updates(order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_progress_time
  ON progress_updates(created_at DESC);
