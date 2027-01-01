/**
 * SQLite / Cloudflare D1 SQL statements mirroring `db-queries.ts` one-for-one.
 *
 * Pure mappers and parameter builders (`rowToRecord`, `insertParams`, etc.) are
 * re-exported from `db-queries.ts` unchanged so Postgres/PGlite and D1 share the
 * exact same record shaping. Only SQL syntax differs:
 * - `$n` positional placeholders -> `?n` (supported by SQLite and D1, and immune
 *   to `?1` prefix collisions that bare `?` replacements can cause).
 * - `data ->> 'slug'` -> `json_extract(data, '$.slug')`.
 * - `data` is `TEXT NOT NULL` storing `JSON.stringify(record)` -> drop `::jsonb`.
 * - `COUNT(*)::int` -> `COUNT(*)` (SQLite returns an integer number already).
 *
 * `db-queries.ts` itself stays untouched for the Neon/PGlite driver and rollback.
 */

import { ADMIN_USER_COLUMNS } from "./db-queries";

export {
  ADMIN_ROLES,
  ADMIN_USER_COLUMNS,
  insertParams,
  isAdminRole,
  rowToAdminUser,
  rowToRecord,
  rowsToRecords,
  roleAtLeast,
  toColumns,
  updateParams,
  type AdminRole,
  type AdminUserRow,
  type RecordColumns,
} from "./db-queries";

export type { SqlExecutor } from "./d1";

/**
 * D1 schema for the `records` table.
 *
 * Note on write amplification: D1 counts index rows written towards the daily
 * rows-written quota, so each secondary index multiplies write cost. We keep
 * `collection + created_at` (powers every `ORDER BY created_at DESC`) and the
 * expression index on slug (powers event/article slug lookups), matching PG's
 * two secondary indexes 1:1.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS records (
  collection   TEXT NOT NULL,
  id           TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT,
  stage        TEXT,
  data         TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (collection, id)
);

CREATE INDEX IF NOT EXISTS records_collection_created_at_idx
  ON records (collection, created_at DESC);

CREATE INDEX IF NOT EXISTS records_collection_slug_idx
  ON records (collection, json_extract(data, '$.slug'));
`;

export const SELECT_ALL = `
  SELECT data FROM records
  WHERE collection = ?1
  ORDER BY created_at DESC
`;

export const SELECT_BY_ID = `
  SELECT data FROM records
  WHERE collection = ?1 AND id = ?2
  LIMIT 1
`;

export const SELECT_BY_SLUG = `
  SELECT data FROM records
  WHERE collection = ?1 AND json_extract(data, '$.slug') = ?2
  LIMIT 1
`;

export const INSERT = `
  INSERT INTO records (collection, id, created_at, updated_at, stage, data)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  ON CONFLICT (collection, id) DO UPDATE
    SET created_at = EXCLUDED.created_at,
        stage      = EXCLUDED.stage,
        data       = EXCLUDED.data
`;

export const UPDATE_BY_ID = `
  UPDATE records
  SET data = ?3, updated_at = ?4, stage = ?5
  WHERE collection = ?1 AND id = ?2
  RETURNING data
`;

export const DELETE_BY_ID = `
  DELETE FROM records
  WHERE collection = ?1 AND id = ?2
  RETURNING id
`;

export const COUNT_ADMIN_USERS = `
  SELECT COUNT(*) AS total FROM admin_users;
`;

export const SELECT_ADMIN_USER_BY_EMAIL = `
  SELECT ${ADMIN_USER_COLUMNS}
  FROM admin_users
  WHERE email = ?1
  LIMIT 1;
`;

export const SELECT_ADMIN_USER_BY_ID = `
  SELECT ${ADMIN_USER_COLUMNS}
  FROM admin_users
  WHERE id = ?1
  LIMIT 1;
`;

export const SELECT_ADMIN_USERS = `
  SELECT ${ADMIN_USER_COLUMNS}
  FROM admin_users
  ORDER BY created_at ASC;
`;

export const INSERT_ADMIN_USER = `
  INSERT INTO admin_users
    (id, email, name, role, password_hash, created_at, updated_at)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
  ON CONFLICT (email) DO NOTHING
  RETURNING ${ADMIN_USER_COLUMNS};
`;

export const UPDATE_ADMIN_USER_PASSWORD = `
  UPDATE admin_users
  SET password_hash = ?1, updated_at = ?2
  WHERE id = ?3
  RETURNING ${ADMIN_USER_COLUMNS};
`;

export const UPDATE_ADMIN_USER_PROFILE = `
  UPDATE admin_users
  SET name = ?1, role = ?2, updated_at = ?3
  WHERE id = ?4
  RETURNING ${ADMIN_USER_COLUMNS};
`;

export const ENABLE_ADMIN_USER = `
  UPDATE admin_users
  SET disabled_at = NULL, updated_at = ?1
  WHERE id = ?2
  RETURNING ${ADMIN_USER_COLUMNS};
`;

export const DISABLE_ADMIN_USER = `
  UPDATE admin_users
  SET disabled_at = ?1, updated_at = ?1
  WHERE id = ?2
  RETURNING ${ADMIN_USER_COLUMNS};
`;

export const DELETE_ADMIN_USER = `
  DELETE FROM admin_users WHERE id = ?1 RETURNING id;
`;

export const TOUCH_ADMIN_LAST_LOGIN = `
  UPDATE admin_users SET last_login_at = ?1 WHERE id = ?2;
`;

export const INSERT_ADMIN_SESSION = `
  INSERT INTO admin_sessions
    (id, admin_id, created_at, expires_at, user_agent, ip)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  RETURNING id, expires_at;
`;

export const SELECT_ACTIVE_SESSION = `
  SELECT s.id            AS session_id,
         s.expires_at    AS session_expires_at,
         u.id            AS admin_id,
         u.email, u.name, u.role,
         u.last_login_at, u.disabled_at
  FROM admin_sessions s
  JOIN admin_users u ON u.id = s.admin_id
  WHERE s.id = ?1
    AND s.revoked_at IS NULL
    AND u.disabled_at IS NULL
  LIMIT 1;
`;

export const REVOKE_SESSION = `
  UPDATE admin_sessions
  SET revoked_at = ?1
  WHERE id = ?2 AND revoked_at IS NULL
  RETURNING id;
`;

export const REVOKE_SESSIONS_FOR_ADMIN = `
  UPDATE admin_sessions
  SET revoked_at = ?1
  WHERE admin_id = ?2 AND revoked_at IS NULL
  RETURNING id;
`;

export const DELETE_EXPIRED_SESSIONS = `
  DELETE FROM admin_sessions WHERE expires_at < ?1 RETURNING id;
`;
