/**
 * Shared canonical row normalization, hashing and SQLite literal encoding.
 *
 * The hash algorithm MUST match `manifest.json.canonicalSha256` from the verified
 * backup byte-for-byte:
 *   1. Normalize each row to a fixed key set (nullable columns `?? null`;
 *      `records.data` parsed to a JSON value so PG `jsonb` objects and D1 `TEXT`
 *      strings hash identically).
 *   2. Sort rows by primary key (`collection`, then `id` via `localeCompare` for
 *      records; `id` via `localeCompare` for users/sessions).
 *   3. Per row: SHA-256 hex of `JSON.stringify` with recursively sorted keys.
 *   4. Per collection / table: SHA-256 hex of newline-joined per-row hashes.
 *
 * No row contents or PII are ever logged by this module.
 */

import crypto from "node:crypto";

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

export function parseDataValue(raw) {
  if (typeof raw === "string") {
    return JSON.parse(raw);
  }
  return raw ?? {};
}

export function normRecord(row) {
  return {
    collection: String(row.collection),
    id: String(row.id),
    created_at: String(row.created_at),
    updated_at: row.updated_at === undefined || row.updated_at === null ? null : String(row.updated_at),
    stage: row.stage === undefined || row.stage === null ? null : String(row.stage),
    data: parseDataValue(row.data),
  };
}

export function normUser(row) {
  return {
    id: String(row.id),
    email: String(row.email),
    name: row.name === undefined || row.name === null ? null : String(row.name),
    role: String(row.role),
    password_hash: String(row.password_hash),
    created_at: String(row.created_at),
    updated_at: row.updated_at === undefined || row.updated_at === null ? null : String(row.updated_at),
    last_login_at: row.last_login_at === undefined || row.last_login_at === null ? null : String(row.last_login_at),
    disabled_at: row.disabled_at === undefined || row.disabled_at === null ? null : String(row.disabled_at),
  };
}

export function normSession(row) {
  return {
    id: String(row.id),
    admin_id: String(row.admin_id),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    revoked_at: row.revoked_at === undefined || row.revoked_at === null ? null : String(row.revoked_at),
    user_agent: row.user_agent === undefined || row.user_agent === null ? null : String(row.user_agent),
    ip: row.ip === undefined || row.ip === null ? null : String(row.ip),
  };
}

export function summarizeRows(recordsRaw, usersRaw, sessionsRaw) {
  const recs = recordsRaw
    .map(normRecord)
    .sort((a, b) => a.collection.localeCompare(b.collection) || a.id.localeCompare(b.id));
  const usrs = usersRaw.map(normUser).sort((a, b) => a.id.localeCompare(b.id));
  const sess = sessionsRaw.map(normSession).sort((a, b) => a.id.localeCompare(b.id));

  const byCollection = {};
  for (const r of recs) (byCollection[r.collection] ??= []).push(r);

  const collectionSha256 = {};
  const collectionCounts = {};
  for (const [collection, rows] of Object.entries(byCollection)) {
    collectionCounts[collection] = rows.length;
    collectionSha256[collection] = sha256Hex(
      rows.map((row) => sha256Hex(canonicalJson(row))).join("\n"),
    );
  }

  return {
    recs,
    usrs,
    sess,
    summary: {
      totalRecords: recs.length,
      totalAdminUsers: usrs.length,
      totalAdminSessions: sess.length,
      collectionCounts,
      collectionSha256,
      adminUsersSha256: sha256Hex(usrs.map((u) => sha256Hex(canonicalJson(u))).join("\n")),
      adminSessionsSha256: sha256Hex(sess.map((s) => sha256Hex(canonicalJson(s))).join("\n")),
      allRecordsSha256: sha256Hex(recs.map((r) => sha256Hex(canonicalJson(r))).join("\n")),
    },
  };
}

/**
 * Encodes a JS value as a SQLite SQL literal.
 * - null / undefined -> NULL
 * - boolean -> 1 / 0
 * - finite number -> numeric literal
 * - string -> single-quoted SQL string (`'` doubled). SQLite string literals do
 *   NOT treat backslashes as escapes, and allow literal newlines/tabs/unicode,
 *   so JSON round-trips byte-for-byte.
 * - NUL (`\u0000`) is rejected explicitly because C-string based SQL parsers
 *   would truncate the literal.
 */
export function sqlLiteral(value) {
  if (value === undefined || value === null) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Refusing non-finite numeric SQL literal");
    return String(value);
  }
  const text = String(value);
  if (text.includes("\u0000")) {
    throw new Error("Refusing SQL literal containing NUL byte (\\u0000)");
  }
  return `'${text.replace(/'/g, "''")}'`;
}

export function parseJsonl(content) {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
