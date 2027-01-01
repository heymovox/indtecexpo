/**
 * Verified backup loading and D1 SQL statement generation.
 *
 * `loadVerifiedBackup(dir)` refuses to return rows unless:
 *   - `records.jsonl`, `admin_users.jsonl`, `admin_sessions.jsonl` byte sizes and
 *     SHA-256 hashes match `manifest.json` entries, AND
 *   - recomputed canonical SHA-256 summary matches `manifest.canonicalSha256`.
 *
 * `buildImportStatements` builds idempotent SQLite upsert statements without
 * `BEGIN`/`COMMIT` (D1 rejects explicit transaction control) and without NUL
 * bytes, bounded by both row count and SQL byte size per statement.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  parseJsonl,
  sqlLiteral,
  summarizeRows,
} from "./canonical-hash.mjs";

export const VALID_ROLES = new Set(["staff", "admin", "superadmin"]);

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function loadVerifiedBackup(backupDir) {
  const dir = path.resolve(backupDir);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`manifest.json not found in backup directory: ${dir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  const fileEntries = new Map((manifest.files || []).map((f) => [f.file, f]));
  for (const name of ["records.jsonl", "admin_users.jsonl", "admin_sessions.jsonl"]) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) throw new Error(`Missing backup file: ${name}`);
    const buf = fs.readFileSync(p);
    const expected = fileEntries.get(name);
    if (!expected) throw new Error(`${name} missing from manifest.files`);
    if (buf.length !== expected.bytes || sha256Buffer(buf) !== expected.sha256) {
      throw new Error(`Integrity check failed for ${name}: byte size or SHA-256 differs from manifest.json`);
    }
  }

  const recordsRaw = parseJsonl(fs.readFileSync(path.join(dir, "records.jsonl"), "utf8"));
  const usersRaw = parseJsonl(fs.readFileSync(path.join(dir, "admin_users.jsonl"), "utf8"));
  const sessionsRaw = parseJsonl(fs.readFileSync(path.join(dir, "admin_sessions.jsonl"), "utf8"));

  const { recs, usrs, sess, summary } = summarizeRows(recordsRaw, usersRaw, sessionsRaw);
  const expectedCanonical = manifest.canonicalSha256;
  const matchesManifest =
    JSON.stringify(summary) === JSON.stringify(expectedCanonical) &&
    JSON.stringify(summary.collectionCounts) === JSON.stringify(manifest.collectionCounts);

  if (!matchesManifest) {
    throw new Error("Canonical SHA-256 summary of backup files does not match manifest.canonicalSha256 — refusing to proceed");
  }

  let coercedRoles = 0;
  const users = usrs.map((u) => {
    if (VALID_ROLES.has(u.role)) return u;
    coercedRoles++;
    return { ...u, role: "staff" };
  });

  return {
    dir,
    manifest,
    records: recs,
    users,
    sessions: sess,
    summary: { ...summary, collectionCounts: Object.fromEntries(Object.entries(summary.collectionCounts).sort()) },
    coercedRoles,
  };
}

function recordTuple(r) {
  const dataText = typeof r.data === "string" ? r.data : JSON.stringify(r.data);
  return `(${[r.collection, r.id, r.created_at, r.updated_at ?? null, r.stage ?? null, dataText]
    .map(sqlLiteral)
    .join(", ")})`;
}

function userTuple(u) {
  return `(${[
    u.id, u.email, u.name ?? null, VALID_ROLES.has(u.role) ? u.role : "staff",
    u.password_hash, u.created_at, u.updated_at ?? null, u.last_login_at ?? null, u.disabled_at ?? null,
  ].map(sqlLiteral).join(", ")})`;
}

function sessionTuple(s) {
  return `(${[s.id, s.admin_id, s.created_at, s.expires_at, s.revoked_at ?? null, s.user_agent ?? null, s.ip ?? null]
    .map(sqlLiteral)
    .join(", ")})`;
}

const INSERTS = {
  admin_users: {
    prefix: "INSERT INTO admin_users (id, email, name, role, password_hash, created_at, updated_at, last_login_at, disabled_at) VALUES ",
    suffix:
      " ON CONFLICT (id) DO UPDATE SET " +
      "email = excluded.email, name = excluded.name, role = excluded.role, password_hash = excluded.password_hash, " +
      "created_at = excluded.created_at, updated_at = excluded.updated_at, last_login_at = excluded.last_login_at, " +
      "disabled_at = excluded.disabled_at;",
  },
  records: {
    prefix: "INSERT INTO records (collection, id, created_at, updated_at, stage, data) VALUES ",
    suffix:
      " ON CONFLICT (collection, id) DO UPDATE SET " +
      "created_at = excluded.created_at, updated_at = excluded.updated_at, stage = excluded.stage, data = excluded.data;",
  },
  admin_sessions: {
    prefix: "INSERT INTO admin_sessions (id, admin_id, created_at, expires_at, revoked_at, user_agent, ip) VALUES ",
    suffix:
      " ON CONFLICT (id) DO UPDATE SET " +
      "admin_id = excluded.admin_id, created_at = excluded.created_at, expires_at = excluded.expires_at, " +
      "revoked_at = excluded.revoked_at, user_agent = excluded.user_agent, ip = excluded.ip;",
  },
};

/**
 * Returns `{ statements, stats }` where statements is an ordered array of SQL
 * strings (each a single INSERT or DELETE statement, never BEGIN/COMMIT).
 */
export function buildImportStatements(backup, options = {}) {
  const maxRows = Math.min(15, Math.max(1, options.maxRowsPerStatement || 10));
  const maxStmtBytes = Math.max(4_096, options.maxStatementBytes || 40_000);
  const HARD_MAX_STMT_BYTES = 95_000; // D1 max SQL size is 100 KB

  const statements = [];
  if (options.replace) {
    // FK-safe delete order: child table first.
    statements.push("DELETE FROM admin_sessions;");
    statements.push("DELETE FROM records;");
    statements.push("DELETE FROM admin_users;");
  }

  const groups = [
    { key: "admin_users", rows: backup.users.map((u) => ({ ...u, role: VALID_ROLES.has(u.role) ? u.role : "staff" })), tuple: userTuple },
    { key: "records", rows: backup.records, tuple: recordTuple },
    { key: "admin_sessions", rows: backup.sessions, tuple: sessionTuple },
  ];

  let longestStmtBytes = 0;

  for (const group of groups) {
    const { prefix, suffix } = INSERTS[group.key];
    const overhead = Buffer.byteLength(prefix + suffix, "utf8");
    let batch = [];
    let batchBytes = 0;

    const flush = () => {
      if (!batch.length) return;
      const stmt = prefix + batch.join(", ") + suffix;
      const bytes = Buffer.byteLength(stmt, "utf8");
      if (bytes > HARD_MAX_STMT_BYTES) {
        throw new Error(`Statement for ${group.key} exceeds safe size budget (${bytes} bytes > ${HARD_MAX_STMT_BYTES})`);
      }
      longestStmtBytes = Math.max(longestStmtBytes, bytes);
      statements.push(stmt);
      batch = [];
      batchBytes = 0;
    };

    for (const row of group.rows) {
      const lit = group.tuple(row);
      const litBytes = Buffer.byteLength(lit, "utf8");
      if (overhead + litBytes > HARD_MAX_STMT_BYTES) {
        throw new Error(`Single row in ${group.key} produces SQL larger than ${HARD_MAX_STMT_BYTES} bytes — refusing to truncate data`);
      }
      if (batch.length >= maxRows || (batch.length > 0 && overhead + batchBytes + litBytes + 2 > maxStmtBytes)) {
        flush();
      }
      batch.push(lit);
      batchBytes += litBytes + 2;
    }
    flush();
  }

  return {
    statements,
    stats: {
      rows: {
        admin_users: backup.users.length,
        records: backup.records.length,
        admin_sessions: backup.sessions.length,
      },
      totalStatements: statements.length,
      longestStatementBytes: longestStmtBytes,
      coercedRoles: backup.coercedRoles || 0,
    },
  };
}

/** Packs SQL statements into chunk files <= maxFileBytes, each starting with PRAGMA defer_foreign_keys = on. */
export function packSqlFiles(statements, maxFileBytes = 3_500_000) {
  const header = "PRAGMA defer_foreign_keys = on;\n";
  const files = [];
  let current = [header];

  const currentBytes = () => current.reduce((acc, s) => acc + Buffer.byteLength(s, "utf8") + 1, 0);

  for (const stmt of statements) {
    if (current.length > 1 && currentBytes() + Buffer.byteLength(stmt, "utf8") + 1 > maxFileBytes) {
      files.push(current.join("\n") + "\n");
      current = [header];
    }
    current.push(stmt);
  }
  if (current.length > 1) files.push(current.join("\n") + "\n");
  return files;
}
