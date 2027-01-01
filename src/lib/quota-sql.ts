/**
 * Minimal D1 helpers shared by the quota monitoring modules.
 * Edge-safe: imports only types + `toD1Params` from `./d1`.
 */

import {
  toD1Params,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "./d1";

export function bindStmt(
  db: D1DatabaseLike,
  sql: string,
  params: unknown[] = [],
): D1PreparedStatementLike {
  const prepared = db.prepare(sql);
  const values = toD1Params(params);
  return values.length > 0 ? prepared.bind(...values) : prepared;
}

/**
 * Executes prepared statements in ONE `db.batch()` when the binding supports
 * it (1 subrequest, atomic transaction on real D1). Falls back to sequential
 * `.run()` / `.all()` when a test shim or mock omits `batch`.
 */
export async function executeStatements(
  db: D1DatabaseLike,
  statements: D1PreparedStatementLike[],
): Promise<
  | { ok: true; usedBatch: boolean; count: number }
  | { ok: false; usedBatch: boolean; error: string }
> {
  const canBatch = typeof db.batch === "function";
  if (statements.length === 0) {
    return { ok: true, usedBatch: canBatch, count: 0 };
  }
  try {
    if (typeof db.batch === "function") {
      await db.batch(statements);
      return { ok: true, usedBatch: true, count: statements.length };
    }
    for (const statement of statements) {
      if (typeof statement.run === "function") {
        await statement.run();
      } else {
        await statement.all();
      }
    }
    return { ok: true, usedBatch: false, count: statements.length };
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown D1 error";
    return { ok: false, usedBatch: canBatch, error: message.slice(0, 300) };
  }
}

export function isMissingTableError(message: string | null | undefined): boolean {
  if (!message) return false;
  return /no such table/i.test(message);
}
