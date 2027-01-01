-- 0002_monitoring_and_cache.sql — OpenNext cache tables + quota monitoring.
--
-- All monitoring state lives in D1 (no Durable Objects, no KV, no extra paid
-- services). Write volume is deliberately tiny:
--   * quota_daily_metrics: at most one upserted row per metric per scope per UTC
--     day (11 metrics x up to 2 scopes = <= 22 rows per sync cycle, and only
--     when new usage data arrives or thresholds are re-evaluated).
--   * quota_alerts / quota_alert_events: written only on state transitions,
--     acknowledgements, resolutions and notification attempts (deduplicated).

-- OpenNext `d1NextModeTagCache` table. Column names/casing and UNIQUE conflict
-- clause match OpenNext's own `populateD1TagCache` DDL verbatim so OpenNext
-- detects it as already provisioned.
CREATE TABLE IF NOT EXISTS revalidations (
  tag TEXT NOT NULL,
  revalidatedAt INTEGER NOT NULL,
  stale INTEGER,
  expire INTEGER default NULL,
  UNIQUE(tag) ON CONFLICT REPLACE
);

CREATE TABLE IF NOT EXISTS quota_daily_metrics (
  period_key   TEXT NOT NULL,              -- YYYY-MM-DD (UTC day)
  metric_key   TEXT NOT NULL,
  scope        TEXT NOT NULL DEFAULT 'account', -- 'account' | 'app'
  used         REAL NOT NULL,
  peak_used    REAL NOT NULL DEFAULT 0,    -- highest observed value this UTC day
  quota        REAL NOT NULL,
  unit         TEXT NOT NULL,              -- rows | bytes | requests | ms | ops | count
  window_start TEXT NOT NULL,
  window_end   TEXT NOT NULL,              -- measurement window end (data as-of)
  details_json TEXT NOT NULL DEFAULT '{}',
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (period_key, metric_key, scope)
);

CREATE INDEX IF NOT EXISTS quota_daily_metrics_metric_period_idx
  ON quota_daily_metrics (metric_key, scope, period_key DESC);

CREATE TABLE IF NOT EXISTS quota_sync_state (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  last_attempt_at TEXT,
  last_success_at TEXT,
  data_as_of      TEXT,                    -- end of GraphQL measurement window
  window_start    TEXT,
  window_end      TEXT,
  source          TEXT NOT NULL DEFAULT 'cloudflare-graphql',
  status          TEXT NOT NULL DEFAULT 'never_run', -- ok | error | never_run | not_configured
  error_message   TEXT,
  details_json    TEXT NOT NULL DEFAULT '{}'
);

INSERT OR IGNORE INTO quota_sync_state (id, status) VALUES (1, 'never_run');

CREATE TABLE IF NOT EXISTS quota_thresholds (
  metric_key TEXT PRIMARY KEY,
  t50        REAL NOT NULL DEFAULT 50,
  t70        REAL NOT NULL DEFAULT 70,
  t85        REAL NOT NULL DEFAULT 85,
  t95        REAL NOT NULL DEFAULT 95,
  t100       REAL NOT NULL DEFAULT 100,
  enabled    INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS quota_alerts (
  id                TEXT PRIMARY KEY,
  dedupe_key        TEXT NOT NULL,         -- active-alert uniqueness key (not DB-enforced so history can repeat across incidents)
  alert_type        TEXT NOT NULL,         -- quota_threshold | worker_errors | test
  metric_key        TEXT NOT NULL,
  scope             TEXT NOT NULL DEFAULT 'account',
  service           TEXT NOT NULL,         -- D1 | Workers | R2
  threshold_pct     REAL NOT NULL,
  usage_value       REAL NOT NULL,
  quota_value       REAL NOT NULL,
  usage_pct         REAL NOT NULL,
  severity          TEXT NOT NULL,         -- info | warning | critical
  status            TEXT NOT NULL,         -- active | acknowledged | resolved
  resolution_status TEXT NOT NULL DEFAULT 'unresolved', -- unresolved | resolved
  title             TEXT NOT NULL,
  message           TEXT NOT NULL,
  first_triggered_at TEXT NOT NULL,
  last_triggered_at  TEXT NOT NULL,
  acknowledged_at   TEXT,
  acknowledged_by   TEXT,
  resolved_at       TEXT,
  resolved_by       TEXT,
  resolution_note   TEXT,
  delivery_json     TEXT NOT NULL DEFAULT '{}',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS quota_alerts_active_dedupe_idx
  ON quota_alerts (dedupe_key, resolution_status);

CREATE INDEX IF NOT EXISTS quota_alerts_created_idx
  ON quota_alerts (created_at DESC);

CREATE TABLE IF NOT EXISTS quota_alert_events (
  id            TEXT PRIMARY KEY,
  alert_id      TEXT NOT NULL,
  event_type    TEXT NOT NULL, -- triggered | escalated | retriggered | acknowledged | resolved | recovered | notification | note
  actor         TEXT,
  message       TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS quota_alert_events_alert_idx
  ON quota_alert_events (alert_id, created_at DESC);

INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (2, '0002_monitoring_and_cache.sql');
