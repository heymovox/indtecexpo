-- database/schema.sql — Canonical complete SQLite / Cloudflare D1 schema for INDTEC EXPO.
--
-- Concatenates database/migrations/0001_init.sql and
-- database/migrations/0002_monitoring_and_cache.sql in order.
-- Every statement is idempotent (IF NOT EXISTS / OR IGNORE), so applying this
-- single file to a fresh OR existing database is safe:
--   wrangler d1 execute indtec-expo-staging --remote --env staging --file=database/schema.sql
-- Or apply tracked migrations individually with:
--   node scripts/migrate-d1.mjs --remote --env staging

-- 0001_init.sql — Core INDTEC EXPO application tables for Cloudflare D1 (SQLite).
--
-- Mirrors the Neon PostgreSQL `public` schema (records, admin_users,
-- admin_sessions) with identical primary keys, column names and foreign key
-- behaviour. Only SQLite-specific types/casts differ:
--   * `data` is TEXT holding JSON.stringify(record) (was `jsonb DEFAULT '{}'`).
--   * Timestamps stay ISO-8601 TEXT strings exactly as stored in Postgres, so
--     string comparison / ORDER BY created_at DESC behaves identically.
--   * `admin_users.role` default is `'staff'` (valid app role), not PG's legacy
--     `'editor'` default. Existing rows always carry an explicit role.
--   * RLS has no D1 equivalent (D1 enforces access via Worker bindings only,
--     never exposed directly to browsers). On Neon, `records` had RLS enabled
--     with ZERO policies, meaning non-owner roles saw 0 rows — do not recreate
--     a silent zero-row trap.
--   * `revalidations` is owned by @opennextjs/cloudflare's D1 tag cache and its
--     exact 4-column DDL is kept verbatim so OpenNext `populateCache` works.

CREATE TABLE IF NOT EXISTS records (
  collection   TEXT NOT NULL,
  id           TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT,
  stage        TEXT,
  data         TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (collection, id)
);

-- Powers every `WHERE collection = ?1 ORDER BY created_at DESC` list query.
CREATE INDEX IF NOT EXISTS records_collection_created_at_idx
  ON records (collection, created_at DESC);

-- Powers `WHERE collection = ?1 AND json_extract(data, '$.slug') = ?2` lookups.
CREATE INDEX IF NOT EXISTS records_collection_slug_idx
  ON records (collection, json_extract(data, '$.slug'));

CREATE TABLE IF NOT EXISTS admin_users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT,
  role          TEXT NOT NULL DEFAULT 'staff',
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT,
  last_login_at TEXT,
  disabled_at   TEXT
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id         TEXT PRIMARY KEY,
  admin_id   TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  user_agent TEXT,
  ip         TEXT,
  FOREIGN KEY (admin_id) REFERENCES admin_users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS admin_sessions_admin_id_idx
  ON admin_sessions (admin_id);

CREATE INDEX IF NOT EXISTS admin_sessions_expires_at_idx
  ON admin_sessions (expires_at);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (1, '0001_init.sql');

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
