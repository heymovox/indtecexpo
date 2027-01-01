import "server-only";

/**
 * Admin accounts and sessions backed by the active database driver.
 *
 * Driver selection (`DATABASE_DRIVER`, default `"neon"`):
 * - `"neon"` -> Postgres over `@neondatabase/serverless` (Vercel / rollback path,
 *   SQL from `db-queries.ts`).
 * - `"d1"`   -> Cloudflare D1 binding `DB` (OpenNext on Workers, SQL from
 *   `db-queries-d1.ts`). Never silently falls back to Neon when `"d1"` is set:
 *   an unavailable D1 binding is a hard configuration error.
 *
 * Passwords are stored as scrypt hashes (never plaintext) and sessions are
 * rows in `admin_sessions`, which makes a login revocable server-side: signing
 * out, disabling an account or changing a password all take effect on the next
 * request rather than waiting for a cookie to expire.
 */

import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

import * as pgQueries from "@/lib/db-queries";
import * as d1Queries from "@/lib/db-queries-d1";
import {
  createD1Executor,
  getD1Binding,
  isD1Driver,
  type SqlExecutor,
} from "@/lib/d1";
import { isAdminRole, rowToAdminUser, type AdminRole, type AdminUserRow } from "@/lib/db-queries";

export type { AdminRole } from "@/lib/db-queries";

type SqlSet = typeof pgQueries;

function q(): SqlSet {
  return (isD1Driver() ? d1Queries : pgQueries) as SqlSet;
}

let cachedSql: NeonQueryFunction<false, false> | null = null;
let cachedD1: { db: unknown; exec: SqlExecutor } | null = null;

function pgSql(): NeonQueryFunction<false, false> {
  if (!cachedSql) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error(
        "DATABASE_URL is not set. See .env.example. Run: node scripts/migrate.mjs",
      );
    }
    cachedSql = neon(url);
  }
  return cachedSql;
}

function d1Sql(): SqlExecutor {
  const db = getD1Binding();
  if (!db) {
    throw new Error(
      "DATABASE_DRIVER is set to d1 but the Cloudflare D1 binding DB is unavailable.",
    );
  }
  if (!cachedD1 || cachedD1.db !== db) {
    cachedD1 = { db, exec: createD1Executor(db) };
  }
  return cachedD1.exec;
}

async function runSql(
  text: string,
  params: unknown[],
): Promise<Record<string, unknown>[]> {
  if (isD1Driver()) return d1Sql().query(text, params);
  return (await pgSql().query(text, params)) as Record<string, unknown>[];
}

export function isAdminDatabaseConfigured(): boolean {
  if (isD1Driver()) return getD1Binding() !== null;
  return Boolean(process.env.DATABASE_URL);
}

export async function countAdminUsers(): Promise<number> {
  const rows = await runSql(q().COUNT_ADMIN_USERS, []);
  const total = rows[0]?.total;
  return typeof total === "number" ? total : Number(total ?? 0);
}

export async function findAdminByEmail(email: string): Promise<AdminUserRow | null> {
  const rows = await runSql(q().SELECT_ADMIN_USER_BY_EMAIL, [normalizeEmail(email)]);
  return rowToAdminUser(rows[0]);
}

export async function findAdminById(id: string): Promise<AdminUserRow | null> {
  const rows = await runSql(q().SELECT_ADMIN_USER_BY_ID, [id]);
  return rowToAdminUser(rows[0]);
}

export async function listAdmins(): Promise<AdminUserRow[]> {
  const rows = await runSql(q().SELECT_ADMIN_USERS, []);
  return rows
    .map(rowToAdminUser)
    .filter((row): row is AdminUserRow => row !== null);
}

/** Inserts an admin. Returns null when the email is already taken. */
export async function createAdmin(input: {
  id: string;
  email: string;
  name: string | null;
  role: AdminRole;
  passwordHash: string;
  createdAt: string;
}): Promise<AdminUserRow | null> {
  const rows = await runSql(q().INSERT_ADMIN_USER, [
    input.id,
    normalizeEmail(input.email),
    input.name,
    input.role,
    input.passwordHash,
    input.createdAt,
    input.createdAt,
  ]);
  return rowToAdminUser(rows[0]);
}

export async function setAdminPassword(
  id: string,
  passwordHash: string,
  updatedAt: string,
): Promise<AdminUserRow | null> {
  const rows = await runSql(q().UPDATE_ADMIN_USER_PASSWORD, [
    passwordHash,
    updatedAt,
    id,
  ]);
  return rowToAdminUser(rows[0]);
}

export async function setAdminProfile(
  id: string,
  name: string | null,
  role: AdminRole,
  updatedAt: string,
): Promise<AdminUserRow | null> {
  const rows = await runSql(q().UPDATE_ADMIN_USER_PROFILE, [
    name,
    role,
    updatedAt,
    id,
  ]);
  return rowToAdminUser(rows[0]);
}

export async function enableAdmin(
  id: string,
  updatedAt: string,
): Promise<AdminUserRow | null> {
  const rows = await runSql(q().ENABLE_ADMIN_USER, [updatedAt, id]);
  return rowToAdminUser(rows[0]);
}

export async function disableAdmin(
  id: string,
  updatedAt: string,
): Promise<AdminUserRow | null> {
  const rows = await runSql(q().DISABLE_ADMIN_USER, [updatedAt, id]);
  return rowToAdminUser(rows[0]);
}

export async function deleteAdmin(id: string): Promise<boolean> {
  const rows = await runSql(q().DELETE_ADMIN_USER, [id]);
  return rows.length > 0;
}

export async function recordLogin(adminId: string, at: string): Promise<void> {
  await runSql(q().TOUCH_ADMIN_LAST_LOGIN, [at, adminId]);
}

export async function createSession(input: {
  id: string;
  adminId: string;
  createdAt: string;
  expiresAt: string;
  userAgent: string | null;
  ip: string | null;
}): Promise<{ id: string; expiresAt: string } | null> {
  const rows = await runSql(q().INSERT_ADMIN_SESSION, [
    input.id,
    input.adminId,
    input.createdAt,
    input.expiresAt,
    input.userAgent,
    input.ip,
  ]);
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    expiresAt: String(row.expires_at ?? input.expiresAt),
  };
}

/**
 * Resolves a session id to its admin, or null when the session is unknown,
 * revoked, expired, or belongs to a disabled account.
 */
export async function findActiveSession(sessionId: string): Promise<{
  sessionId: string;
  expiresAt: string;
  admin: {
    id: string;
    email: string;
    name: string | null;
    role: AdminRole;
    lastLoginAt: string | null;
  };
} | null> {
  const rows = await runSql(q().SELECT_ACTIVE_SESSION, [sessionId]);
  const row = rows[0];
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    expiresAt: String(row.session_expires_at ?? ""),
    admin: {
      id: String(row.admin_id),
      email: String(row.email),
      name:
        row.name === null || row.name === undefined ? null : String(row.name),
      role: isAdminRole(row.role) ? row.role : "staff",
      lastLoginAt:
        row.last_login_at === null || row.last_login_at === undefined
          ? null
          : String(row.last_login_at),
    },
  };
}

export async function revokeSession(sessionId: string, at: string): Promise<boolean> {
  const rows = await runSql(q().REVOKE_SESSION, [at, sessionId]);
  return rows.length > 0;
}

/** Signs an admin out everywhere. Used on password change and disable. */
export async function revokeSessionsForAdmin(
  adminId: string,
  at: string,
): Promise<number> {
  const rows = await runSql(q().REVOKE_SESSIONS_FOR_ADMIN, [at, adminId]);
  return rows.length;
}

export async function purgeExpiredSessions(before: string): Promise<number> {
  const rows = await runSql(q().DELETE_EXPIRED_SESSIONS, [before]);
  return rows.length;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
