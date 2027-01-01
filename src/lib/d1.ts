/**
 * Minimal Cloudflare D1 binding access shared by the server data store, admin
 * auth store and edge maintenance reader.
 *
 * Deliberately free of `server-only`, `neon` and Node-only imports so it can be
 * bundled into OpenNext's edge/proxy middleware as well as Node routes and the
 * Cron `scheduled` handler.
 *
 * The Cloudflare context is read from the global symbol set by OpenNext's
 * runtime (`Symbol.for("__cloudflare-context__")`) — the exact mechanism used
 * by `@opennextjs/cloudflare`'s own `getCloudflareContext()`, without pulling
 * any OpenNext build code into a Next bundle.
 */

export type SqlExecutor = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{
    results?: T[];
    success?: boolean;
    meta?: Record<string, unknown>;
  }>;
  run?<T = Record<string, unknown>>(): Promise<{
    results?: T[] | null;
    success?: boolean;
    meta?: Record<string, unknown>;
  }>;
}

export interface D1ResultLike<T = Record<string, unknown>> {
  results?: T[];
  success?: boolean;
  meta?: Record<string, unknown>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  /**
   * Optional D1 batch API. Executing all monitoring writes in one `batch()`
   * collapses them into ONE D1 round trip (1 subrequest toward the Workers Free
   * 50-subrequest limit and 1 query toward D1's per-invocation query limit).
   * Callers fall back to sequential `.run()` when a test shim omits `batch`.
   */
  batch?(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike>>;
}

export interface RuntimeEnv {
  DB?: D1DatabaseLike;
  DATABASE_DRIVER?: string;
  [key: string]: unknown;
}

const CF_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");

let testEnvOverride: RuntimeEnv | null = null;
let testD1Override: D1DatabaseLike | null = null;

/** Test-only hook: lets Node/PGlite suites exercise the real code with a fake env. */
export function setCloudflareEnvOverrideForTests(env: RuntimeEnv | null): void {
  testEnvOverride = env;
}

/** Test-only hook: injects a D1-compatible binding directly. */
export function setD1BindingOverrideForTests(db: D1DatabaseLike | null): void {
  testD1Override = db;
}

export function getCloudflareEnvSafe(): RuntimeEnv | null {
  if (testEnvOverride) return testEnvOverride;
  const ctx = (globalThis as unknown as Record<symbol, unknown>)[CF_CONTEXT_SYMBOL] as
    | { env?: RuntimeEnv }
    | undefined;
  return ctx?.env ?? null;
}

export function isD1Driver(envOverride?: RuntimeEnv | null): boolean {
  const fromEnv =
    envOverride?.DATABASE_DRIVER ??
    getCloudflareEnvSafe()?.DATABASE_DRIVER ??
    (typeof process !== "undefined" ? process.env.DATABASE_DRIVER : undefined);
  return fromEnv === "d1";
}

export function getD1Binding(envOverride?: RuntimeEnv | null): D1DatabaseLike | null {
  if (testD1Override) return testD1Override;
  const candidate = envOverride?.DB ?? getCloudflareEnvSafe()?.DB;
  if (!candidate || typeof candidate.prepare !== "function") return null;
  return candidate;
}

export function isD1DatabaseConfigured(): boolean {
  return isD1Driver() && getD1Binding() !== null;
}

/**
 * D1 bound parameter rules (verified against official docs):
 * - `undefined` throws D1_TYPE_ERROR -> convert to `null`.
 * - Booleans must be passed as integers 1/0.
 * - BigInt is unsupported -> convert safe integer to Number.
 */
export function toD1Params(params?: unknown[]): unknown[] {
  if (!params) return [];
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "bigint") return Number(value);
    return value;
  });
}

/**
 * Mechanical Postgres -> SQLite translation used as a safety net inside the D1
 * executor and by tests to prove db-queries-d1.ts matches db-queries.ts.
 *
 * Handles `$n` -> `?n` (indexed `?10` never collides because matching starts at
 * `$`), `col ->> 'key'` -> `json_extract(col, '$.key')`, and drops `::jsonb` /
 * `::int` casts.
 */
export function pgToD1Sql(text: string): string {
  return text
    .replace(
      /(\w+)\s*->>\s*'([^']+)'/g,
      (_match, column: string, key: string) =>
        `json_extract(${column}, '$.${key}')`,
    )
    .replace(/::jsonb\b/gi, "")
    .replace(/::int\b/gi, "")
    .replace(/\$(\d+)/g, "?$1");
}

/** Wraps a D1 database binding into the flat `SqlExecutor` shape used by the app. */
export function createD1Executor(db: D1DatabaseLike): SqlExecutor {
  return {
    async query(text: string, params?: unknown[]) {
      const sqlText = pgToD1Sql(text);
      const values = toD1Params(params);
      let stmt = db.prepare(sqlText);
      if (values.length > 0) stmt = stmt.bind(...values);
      const result = await stmt.all<Record<string, unknown>>();
      return (result.results ?? []) as Record<string, unknown>[];
    },
  };
}
