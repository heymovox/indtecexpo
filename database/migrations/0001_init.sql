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
