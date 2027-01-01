/**
 * Cloudflare GraphQL Analytics API client for quota monitoring.
 *
 * Edge-safe by design: uses ONLY `fetch`, `AbortSignal` and standard JS — no
 * `server-only`, no Node built-ins, no D1 bindings — so it runs inside the
 * Worker `scheduled` cron handler and inside Next route handlers.
 *
 * Secrets are read from the passed Worker `env` object FIRST and `process.env`
 * ONLY as fallback (OpenNext populates `process.env` from `env` only on the
 * first fetch of an isolate — cron runs before any fetch).
 *
 * Verified GraphQL rules (live-tested 2027-01-01 against this account):
 *  1. ALWAYS pass BOTH lower and upper filter bounds (`datetime_geq` with
 *     `datetime_lt`/`datetime_leq`, or `date_geq` with `date_leq`).
 *  2. `orderBy` may ONLY reference fields selected in that node's `dimensions`
 *     (e.g. `[date_ASC]` only when `date` is selected; omit on global `limit: 10`
 *     aggregations and on `workersByScript` where `date` is not selected).
 *  3. One invalid field/argument aborts the ENTIRE document with `errors`.
 *  4. `sum` values on Adaptive datasets are ALREADY sampling-weighted estimates
 *     (identical to `confidence(level:).sum.*.estimate` — never multiply by
 *     `sampleInterval` again). Read `avg { sampleInterval }` to detect sampling.
 *  5. D1 analytics windows >=15 days switch to `sampleInterval: 10` where only
 *     a couple of query samples survive on low-volume databases (observed
 *     rowsRead sum = 30 instead of the true 1,148!). D1 windows <=14 days use
 *     `sampleInterval: 1` (exact). We therefore query D1 and R2 ops in three
 *     disjoint <=12-day chunks.
 *  6. Each node in a GraphQL document counts as 1 query toward the GraphQL user
 *     rate limit (300 queries / 5 min). This document has 16 nodes -> one sync
 *     costs 16 of the 300 per-5-min budget (at a 15-min cron: 16 per 15 min).
 */

import {
  GB_BYTES,
  classifyR2Action,
  computeQuotaWindows,
  type R2ActionCategory,
  type QuotaWindows,
} from "./quota-catalog";
import type { RuntimeEnv } from "./d1";

export const CLOUDFLARE_GRAPHQL_ENDPOINT =
  "https://api.cloudflare.com/client/v4/graphql";

/** Default app D1 IDs when QUOTA_APP_D1_IDS is not set (staging D1). */
export const DEFAULT_APP_D1_IDS = [
  "485938c6-e696-4358-8d73-dc7edc8f4b6b", // indtec-expo-staging
];

export const DEFAULT_APP_SCRIPTS = ["indtec-expo", "indtec-expo-staging"];

export const DEFAULT_APP_R2_BUCKETS = [
  "movox-indtecexpo",
  "indtec-expo-opennext-cache",
  "indtec-expo-opennext-cache-staging",
];

const PLACEHOLDER_D1_ID = "00000000-0000-0000-0000-000000000000";

/** Per-node GraphQL `limit` values — checked against returned group counts. */
export const NODE_LIMITS: Record<string, number> = {
  d1P1: 5000,
  d1P2: 5000,
  d1P3: 5000,
  d1Storage: 5000,
  workersToday: 10,
  workersByScript: 5000,
  workersCycle: 10,
  workersCycleApp: 10,
  workersMonth: 10,
  workersMonthApp: 10,
  workersDaily: 100,
  r2P1: 10000,
  r2P2: 10000,
  r2P3: 10000,
  r2StorageLatest: 5000,
  r2StorageDaily: 10000,
};

export const QUOTA_SNAPSHOT_QUERY = `query QuotaMonitorSnapshot(
  $accountTag: string!
  $today: Date!
  $monthStart: Date!
  $trendStartDate: Date!
  $dayStart: Time!
  $cycleStartTime: Time!
  $monthStartTime: Time!
  $p1From: Time!
  $p1To: Time!
  $p2From: Time!
  $p2To: Time!
  $p3From: Time!
  $p3To: Time!
  $now: Time!
  $storageSince: Time!
  $appScripts: [string!]!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1P1: d1AnalyticsAdaptiveGroups(limit: 5000, filter: { datetime_geq: $p1From, datetime_lt: $p1To }, orderBy: [date_ASC]) {
        dimensions { date databaseId }
        sum { rowsRead rowsWritten readQueries writeQueries }
        avg { sampleInterval }
      }
      d1P2: d1AnalyticsAdaptiveGroups(limit: 5000, filter: { datetime_geq: $p2From, datetime_lt: $p2To }, orderBy: [date_ASC]) {
        dimensions { date databaseId }
        sum { rowsRead rowsWritten readQueries writeQueries }
        avg { sampleInterval }
      }
      d1P3: d1AnalyticsAdaptiveGroups(limit: 5000, filter: { datetime_geq: $p3From, datetime_lt: $p3To }, orderBy: [date_ASC]) {
        dimensions { date databaseId }
        sum { rowsRead rowsWritten readQueries writeQueries }
        avg { sampleInterval }
      }
      d1Storage: d1StorageAdaptiveGroups(limit: 5000, filter: { datetime_geq: $storageSince, datetime_leq: $now }, orderBy: [datetime_DESC]) {
        dimensions { databaseId datetime }
        max { databaseSizeBytes }
      }
      workersToday: workersInvocationsAdaptive(limit: 10, filter: { datetime_geq: $dayStart, datetime_leq: $now }) {
        sum { requests errors cpuTimeUs subrequests clientDisconnects }
        max { cpuTime memoryUsageBytes }
        quantiles { cpuTimeP50 cpuTimeP99 }
        avg { sampleInterval }
      }
      workersByScript: workersInvocationsAdaptive(limit: 5000, filter: { datetime_geq: $dayStart, datetime_leq: $now }) {
        dimensions { scriptName status eventType }
        sum { requests errors cpuTimeUs subrequests }
      }
      workersCycle: workersInvocationsAdaptive(limit: 10, filter: { datetime_geq: $cycleStartTime, datetime_leq: $now }) {
        sum { requests errors cpuTimeUs }
        avg { sampleInterval }
      }
      workersCycleApp: workersInvocationsAdaptive(limit: 10, filter: { datetime_geq: $cycleStartTime, datetime_leq: $now, scriptName_in: $appScripts }) {
        sum { requests errors cpuTimeUs }
        avg { sampleInterval }
      }
      workersMonth: workersInvocationsAdaptive(limit: 10, filter: { datetime_geq: $monthStartTime, datetime_leq: $now }) {
        sum { requests errors cpuTimeUs }
        avg { sampleInterval }
      }
      workersMonthApp: workersInvocationsAdaptive(limit: 10, filter: { datetime_geq: $monthStartTime, datetime_leq: $now, scriptName_in: $appScripts }) {
        sum { requests errors cpuTimeUs }
        avg { sampleInterval }
      }
      workersDaily: workersInvocationsAdaptive(limit: 100, filter: { date_geq: $trendStartDate, date_leq: $today }, orderBy: [date_ASC]) {
        dimensions { date }
        sum { requests errors cpuTimeUs }
        avg { sampleInterval }
      }
      r2P1: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $p1From, datetime_lt: $p1To }, orderBy: [date_ASC]) {
        dimensions { date bucketName actionType storageClass }
        sum { requests }
      }
      r2P2: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $p2From, datetime_lt: $p2To }, orderBy: [date_ASC]) {
        dimensions { date bucketName actionType storageClass }
        sum { requests }
      }
      r2P3: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $p3From, datetime_lt: $p3To }, orderBy: [date_ASC]) {
        dimensions { date bucketName actionType storageClass }
        sum { requests }
      }
      r2StorageLatest: r2StorageAdaptiveGroups(limit: 5000, filter: { datetime_geq: $storageSince, datetime_leq: $now }, orderBy: [datetime_DESC]) {
        dimensions { bucketName storageClass datetime }
        max { payloadSize metadataSize objectCount }
      }
      r2StorageDaily: r2StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $monthStart, date_leq: $today }, orderBy: [date_ASC]) {
        dimensions { bucketName storageClass date }
        max { payloadSize metadataSize }
      }
    }
  }
}`;

/* ------------------------------------------------------------------------ */
/* Config resolution (env first, process.env fallback; never logs secrets)    */
/* ------------------------------------------------------------------------ */

function readEnvString(env: RuntimeEnv | null | undefined, key: string): string {
  const fromEnv = env?.[key];
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim();
  if (typeof process !== "undefined" && process.env) {
    const fromProcess = process.env[key];
    if (typeof fromProcess === "string" && fromProcess.trim()) {
      return fromProcess.trim();
    }
  }
  return "";
}

function parseCsvList(raw: string, fallback: string[]): string[] {
  if (!raw) return [...fallback];
  const items = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [...fallback];
}

export interface AnalyticsScopeConfig {
  accountId: string;
  token: string;
  appDatabases: string[];
  appScripts: string[];
  appBuckets: string[];
}

export function resolveAnalyticsConfig(
  env?: RuntimeEnv | null,
): { configured: true; config: AnalyticsScopeConfig } | { configured: false; reason: string } {
  const token = readEnvString(env, "CLOUDFLARE_ANALYTICS_API_TOKEN");
  const accountId = readEnvString(env, "CLOUDFLARE_ACCOUNT_ID");
  if (!token && !accountId) {
    return {
      configured: false,
      reason:
        "CLOUDFLARE_ANALYTICS_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set on this Worker.",
    };
  }
  if (!token) {
    return {
      configured: false,
      reason:
        "CLOUDFLARE_ANALYTICS_API_TOKEN secret is not set on this Worker (needs Account Analytics: Read).",
    };
  }
  if (!accountId) {
    return {
      configured: false,
      reason: "CLOUDFLARE_ACCOUNT_ID variable/secret is not set on this Worker.",
    };
  }

  const rawD1Ids = readEnvString(env, "QUOTA_APP_D1_IDS");
  const appDatabases = parseCsvList(rawD1Ids, DEFAULT_APP_D1_IDS).filter(
    (id) => id !== PLACEHOLDER_D1_ID,
  );

  return {
    configured: true,
    config: {
      accountId,
      token,
      appDatabases,
      appScripts: parseCsvList(readEnvString(env, "QUOTA_APP_SCRIPTS"), DEFAULT_APP_SCRIPTS),
      appBuckets: parseCsvList(readEnvString(env, "QUOTA_APP_BUCKETS"), DEFAULT_APP_R2_BUCKETS),
    },
  };
}

export function buildQuotaSnapshotVariables(
  windows: QuotaWindows,
  config: Pick<AnalyticsScopeConfig, "accountId" | "appScripts">,
): Record<string, unknown> {
  return {
    accountTag: config.accountId,
    today: windows.today,
    monthStart: windows.monthStartDate,
    trendStartDate: windows.trendStartDate,
    dayStart: windows.dayStartIso,
    cycleStartTime: windows.cycleStartIso,
    monthStartTime: windows.monthStartIso,
    p1From: windows.p1From,
    p1To: windows.p1To,
    p2From: windows.p2From,
    p2To: windows.p2To,
    p3From: windows.p3From,
    p3To: windows.p3To,
    now: windows.nowIso,
    storageSince: windows.storageSinceIso,
    appScripts: config.appScripts,
  };
}

/* ------------------------------------------------------------------------ */
/* Output types                                                              */
/* ------------------------------------------------------------------------ */

export interface D1DailyPoint {
  date: string;
  rowsRead: number;
  rowsWritten: number;
  appRowsRead: number;
  appRowsWritten: number;
}

export interface D1DatabaseUsage {
  databaseId: string;
  rowsReadToday: number;
  rowsWrittenToday: number;
  rowsReadWindow: number;
  rowsWrittenWindow: number;
  isApp: boolean;
}

export interface R2OpsSummary {
  classA: number;
  classB: number;
  free: number;
  other: number;
  total: number;
  standardClassA: number;
  standardClassB: number;
  iaClassA: number;
  iaClassB: number;
  otherStorageClassOps: Record<string, number>;
  byVerb: Array<{
    actionType: string;
    category: R2ActionCategory;
    requests: number;
  }>;
  unclassifiedVerbs: string[];
}

export interface R2BucketStorageRow {
  bucketName: string;
  storageClass: string;
  payloadBytes: number;
  metadataBytes: number;
  totalBytes: number;
  objectCount: number;
  sampledAt: string;
  isApp: boolean;
}

export interface WorkersScriptUsage {
  scriptName: string;
  requests: number;
  errors: number;
  cpuTimeMs: number;
  avgCpuMs: number;
  subrequests: number;
  avgSubrequests: number;
  exceededResources: number;
  cronRequests: number;
  isApp: boolean;
}

export interface AnalyticsSnapshot {
  ok: true;
  fetchedAt: string;
  windows: QuotaWindows;
  appDatabases: string[];
  appScripts: string[];
  appBuckets: string[];
  d1: {
    today: {
      rowsRead: number;
      rowsWritten: number;
      readQueries: number;
      writeQueries: number;
      appRowsRead: number;
      appRowsWritten: number;
    };
    cycle: {
      rowsRead: number;
      rowsWritten: number;
      appRowsRead: number;
      appRowsWritten: number;
    };
    calendarMonth: {
      rowsRead: number;
      rowsWritten: number;
      appRowsRead: number;
      appRowsWritten: number;
    };
    byDatabase: D1DatabaseUsage[];
    dailyTrend: D1DailyPoint[];
    maxSampleInterval: number;
    storage: {
      accountBytes: number | null;
      appGraphqlBytes: number | null;
      accountSampledAt: string | null;
      databases: Array<{
        databaseId: string;
        bytes: number;
        sampledAt: string;
        isApp: boolean;
      }>;
      note: string;
    };
  };
  workers: {
    today: {
      requests: number;
      errors: number;
      cpuTimeMsTotal: number;
      avgCpuMs: number;
      p50CpuMs: number | null;
      p99CpuMs: number | null;
      maxCpuMs: number | null;
      subrequests: number;
      avgSubrequests: number;
      clientDisconnects: number;
      maxMemoryBytes: number | null;
      exceededResources: number;
      cronRequests: number;
      fetchRequests: number;
      sampleInterval: number;
      byScriptRequestsSum: number;
      app: {
        requests: number;
        errors: number;
        cpuTimeMsTotal: number;
        avgCpuMs: number;
        subrequests: number;
        avgSubrequests: number;
        exceededResources: number;
        cronRequests: number;
      };
    };
    cycle: {
      requests: number;
      errors: number;
      cpuTimeMs: number;
      sampleInterval: number;
      appRequests: number;
      appErrors: number;
      appCpuTimeMs: number;
      appSampleInterval: number;
    };
    calendarMonth: {
      requests: number;
      errors: number;
      cpuTimeMs: number;
      sampleInterval: number;
      appRequests: number;
      appErrors: number;
      appCpuTimeMs: number;
      appSampleInterval: number;
    };
    dailyTrend: Array<{ date: string; requests: number; errors: number; cpuMs: number }>;
    scripts: WorkersScriptUsage[];
    samplingNote: string;
  };
  r2: {
    cycle: R2OpsSummary;
    calendarMonth: R2OpsSummary;
    appCycle: R2OpsSummary;
    appCalendarMonth: R2OpsSummary;
    dailyTrend: Array<{
      date: string;
      classA: number;
      classB: number;
      free: number;
      other: number;
      appClassA: number;
      appClassB: number;
    }>;
    storage: {
      standardBytes: number | null;
      standardGb: number | null;
      iaBytes: number | null;
      otherStorageClassBytes: Record<string, number>;
      appStandardBytes: number | null;
      objectCount: number | null;
      standardBucketCount: number;
      latestSampledAt: string | null;
      buckets: R2BucketStorageRow[];
      gbMonth: {
        monthStart: string;
        observedDays: number;
        denominatorDays: 30;
        sumDailyPeakBytes: number;
        avgDailyPeakBytes: number | null;
        runRateGbMonth: number | null;
        accruedGbMonthSoFar: number | null;
        roundedRunRateGbMonth: number | null;
        roundedBillableRunRateGbMonth: number | null;
        formulaNote: string;
      };
    };
  };
  warnings: string[];
}

export type AnalyticsFetchResult =
  | { configured: false; ok: false; reason: string }
  | { configured: true; ok: false; error: string }
  | { configured: true; ok: true; snapshot: AnalyticsSnapshot };

/* ------------------------------------------------------------------------ */
/* Narrowing helpers (no `any`)                                              */
/* ------------------------------------------------------------------------ */

function rec(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function arr(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nullableNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Redacts bearer tokens and email addresses from upstream error messages. */
export function sanitizeUpstreamMessage(message: string, maxLen = 400): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer [redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email redacted]")
    .slice(0, maxLen);
}

/* ------------------------------------------------------------------------ */
/* Pure parser — separated from network so tests can feed fixtures directly   */
/* ------------------------------------------------------------------------ */

export function parseQuotaSnapshotResponse(
  payload: unknown,
  windows: QuotaWindows,
  scope: Pick<AnalyticsScopeConfig, "appDatabases" | "appScripts" | "appBuckets">,
): { ok: true; snapshot: AnalyticsSnapshot } | { ok: false; error: string } {
  const root = rec(payload);
  const gqlErrors = arr(root?.errors);
  if (gqlErrors && gqlErrors.length > 0) {
    const messages = gqlErrors
      .slice(0, 3)
      .map((e) => str(rec(e)?.message) || "unknown GraphQL error")
      .join("; ");
    return {
      ok: false,
      error: sanitizeUpstreamMessage(`GraphQL error: ${messages}`),
    };
  }

  const viewer = rec(rec(root?.data)?.viewer);
  const accounts = arr(viewer?.accounts);
  if (!accounts || accounts.length === 0 || !rec(accounts[0])) {
    return {
      ok: false,
      error:
        "Account not visible to CLOUDFLARE_ANALYTICS_API_TOKEN — verify the token has Account Analytics: Read on this account and CLOUDFLARE_ACCOUNT_ID is correct.",
    };
  }
  const acc = rec(accounts[0])!;

  const node = (name: string): unknown[] | null => arr(acc[name]);

  const missing = Object.keys(NODE_LIMITS).filter((key) => node(key) === null);
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Incomplete GraphQL response — missing node(s): ${missing.join(", ")}. Refusing to store partial data as zero usage.`,
    };
  }

  const warnings: string[] = [];
  const truncatedNodes: string[] = [];
  for (const [name, limit] of Object.entries(NODE_LIMITS)) {
    const list = node(name)!;
    if (list.length >= limit) truncatedNodes.push(`${name} (${list.length}/${limit})`);
  }
  if (truncatedNodes.length > 0) {
    warnings.push(
      `GraphQL group limit reached on ${truncatedNodes.join(", ")} — totals from those nodes may be incomplete.`,
    );
  }

  const appDbs = new Set(scope.appDatabases);
  const appScripts = new Set(scope.appScripts);
  const appBuckets = new Set(scope.appBuckets);

  /* ------------------------------- D1 --------------------------------- */

  interface D1RawRow {
    date: string;
    databaseId: string;
    rowsRead: number;
    rowsWritten: number;
    readQueries: number;
    writeQueries: number;
    sampleInterval: number;
  }

  const mapD1Rows = (key: string): D1RawRow[] =>
    node(key)!.map((raw) => {
      const r = rec(raw) ?? {};
      const dims = rec(r.dimensions) ?? {};
      const sum = rec(r.sum) ?? {};
      const avg = rec(r.avg) ?? {};
      return {
        date: str(dims.date),
        databaseId: str(dims.databaseId),
        rowsRead: num(sum.rowsRead),
        rowsWritten: num(sum.rowsWritten),
        readQueries: num(sum.readQueries),
        writeQueries: num(sum.writeQueries),
        sampleInterval: num(avg.sampleInterval) || 1,
      };
    });

  const d1Rows = [...mapD1Rows("d1P1"), ...mapD1Rows("d1P2"), ...mapD1Rows("d1P3")];
  const maxD1SampleInterval = d1Rows.reduce((m, r) => Math.max(m, r.sampleInterval), 1);
  if (maxD1SampleInterval > 1.0001) {
    warnings.push(
      `D1 analytics returned adaptive sampleInterval up to ${maxD1SampleInterval.toFixed(2)} on a <=12-day window (expected 1). D1 sums are sampling-weighted estimates for this sync.`,
    );
  }

  const sumD1 = (rows: D1RawRow[]) => {
    let rowsRead = 0;
    let rowsWritten = 0;
    let readQueries = 0;
    let writeQueries = 0;
    let appRowsRead = 0;
    let appRowsWritten = 0;
    for (const r of rows) {
      rowsRead += r.rowsRead;
      rowsWritten += r.rowsWritten;
      readQueries += r.readQueries;
      writeQueries += r.writeQueries;
      if (appDbs.has(r.databaseId)) {
        appRowsRead += r.rowsRead;
        appRowsWritten += r.rowsWritten;
      }
    }
    return { rowsRead, rowsWritten, readQueries, writeQueries, appRowsRead, appRowsWritten };
  };

  const d1TodayRows = d1Rows.filter((r) => r.date === windows.today);
  const d1MonthRows = d1Rows.filter(
    (r) => r.date >= windows.monthStartDate && r.date <= windows.today,
  );

  const d1DbMap = new Map<string, D1DatabaseUsage>();
  for (const r of d1Rows) {
    const entry =
      d1DbMap.get(r.databaseId) ??
      {
        databaseId: r.databaseId,
        rowsReadToday: 0,
        rowsWrittenToday: 0,
        rowsReadWindow: 0,
        rowsWrittenWindow: 0,
        isApp: appDbs.has(r.databaseId),
      };
    entry.rowsReadWindow += r.rowsRead;
    entry.rowsWrittenWindow += r.rowsWritten;
    if (r.date === windows.today) {
      entry.rowsReadToday += r.rowsRead;
      entry.rowsWrittenToday += r.rowsWritten;
    }
    d1DbMap.set(r.databaseId, entry);
  }
  // Ensure configured app DBs are listed even when idle (0 usage).
  for (const id of scope.appDatabases) {
    if (!d1DbMap.has(id)) {
      d1DbMap.set(id, {
        databaseId: id,
        rowsReadToday: 0,
        rowsWrittenToday: 0,
        rowsReadWindow: 0,
        rowsWrittenWindow: 0,
        isApp: true,
      });
    }
  }

  const d1DailyMap = new Map<string, D1DailyPoint>();
  for (let i = 29; i >= 0; i--) {
    const date = new Date(
      Date.parse(`${windows.today}T00:00:00.000Z`) - i * 86400_000,
    )
      .toISOString()
      .slice(0, 10);
    d1DailyMap.set(date, {
      date,
      rowsRead: 0,
      rowsWritten: 0,
      appRowsRead: 0,
      appRowsWritten: 0,
    });
  }
  for (const r of d1Rows) {
    const point = d1DailyMap.get(r.date);
    if (!point) continue;
    point.rowsRead += r.rowsRead;
    point.rowsWritten += r.rowsWritten;
    if (appDbs.has(r.databaseId)) {
      point.appRowsRead += r.rowsRead;
      point.appRowsWritten += r.rowsWritten;
    }
  }

  // D1 storage latest-per-database (rows ordered datetime_DESC).
  const d1StorageSeen = new Set<string>();
  const d1StorageRows: AnalyticsSnapshot["d1"]["storage"]["databases"] = [];
  for (const raw of node("d1Storage")!) {
    const r = rec(raw) ?? {};
    const dims = rec(r.dimensions) ?? {};
    const max = rec(r.max) ?? {};
    const databaseId = str(dims.databaseId);
    if (!databaseId || d1StorageSeen.has(databaseId)) continue;
    d1StorageSeen.add(databaseId);
    d1StorageRows.push({
      databaseId,
      bytes: num(max.databaseSizeBytes),
      sampledAt: str(dims.datetime),
      isApp: appDbs.has(databaseId),
    });
  }
  const d1AccountBytes =
    d1StorageRows.length > 0
      ? d1StorageRows.reduce((a, d) => a + d.bytes, 0)
      : null;
  const d1AppStorageRows = d1StorageRows.filter((d) => d.isApp);
  const d1AppGraphqlBytes =
    d1AppStorageRows.length > 0
      ? d1AppStorageRows.reduce((a, d) => a + d.bytes, 0)
      : null;
  const d1StorageSampledAt =
    d1StorageRows.length > 0
      ? d1StorageRows.map((d) => d.sampledAt).sort().slice(-1)[0] ?? null
      : null;

  /* ----------------------------- Workers ------------------------------- */

  const wTodayRow = node("workersToday")![0]
    ? rec(node("workersToday")![0])
    : null;
  const wTodaySum = rec(wTodayRow?.sum) ?? {};
  const wTodayMax = rec(wTodayRow?.max) ?? {};
  const wTodayQ = rec(wTodayRow?.quantiles) ?? {};
  const wTodayAvg = rec(wTodayRow?.avg) ?? {};

  const usToMs = (us: number | null | undefined): number | null =>
    us === null || us === undefined ? null : us / 1000;

  const scriptAgg = new Map<string, WorkersScriptUsage>();
  let exceededResources = 0;
  let cronRequests = 0;
  let fetchRequests = 0;
  let byScriptRequestsSum = 0;

  for (const raw of node("workersByScript")!) {
    const r = rec(raw) ?? {};
    const dims = rec(r.dimensions) ?? {};
    const sum = rec(r.sum) ?? {};
    const scriptName = str(dims.scriptName);
    const status = str(dims.status);
    const eventType = str(dims.eventType);
    const requests = num(sum.requests);
    const errors = num(sum.errors);
    const cpuTimeUs = num(sum.cpuTimeUs);
    const subrequests = num(sum.subrequests);

    byScriptRequestsSum += requests;
    if (status === "exceededResources") exceededResources += requests;
    if (eventType === "cron") cronRequests += requests;
    if (eventType === "fetch") fetchRequests += requests;

    const entry =
      scriptAgg.get(scriptName) ??
      {
        scriptName,
        requests: 0,
        errors: 0,
        cpuTimeMs: 0,
        avgCpuMs: 0,
        subrequests: 0,
        avgSubrequests: 0,
        exceededResources: 0,
        cronRequests: 0,
        isApp: appScripts.has(scriptName),
      };
    entry.requests += requests;
    entry.errors += errors;
    entry.cpuTimeMs += cpuTimeUs / 1000;
    entry.subrequests += subrequests;
    if (status === "exceededResources") entry.exceededResources += requests;
    if (eventType === "cron") entry.cronRequests += requests;
    scriptAgg.set(scriptName, entry);
  }

  const appTodayAgg = {
    requests: 0,
    errors: 0,
    cpuTimeMsTotal: 0,
    avgCpuMs: 0,
    subrequests: 0,
    avgSubrequests: 0,
    exceededResources: 0,
    cronRequests: 0,
  };
  for (const s of scriptAgg.values()) {
    s.avgCpuMs = s.requests > 0 ? s.cpuTimeMs / s.requests : 0;
    s.avgSubrequests = s.requests > 0 ? s.subrequests / s.requests : 0;
    if (s.isApp) {
      appTodayAgg.requests += s.requests;
      appTodayAgg.errors += s.errors;
      appTodayAgg.cpuTimeMsTotal += s.cpuTimeMs;
      appTodayAgg.subrequests += s.subrequests;
      appTodayAgg.exceededResources += s.exceededResources;
      appTodayAgg.cronRequests += s.cronRequests;
    }
  }
  appTodayAgg.avgCpuMs =
    appTodayAgg.requests > 0 ? appTodayAgg.cpuTimeMsTotal / appTodayAgg.requests : 0;
  appTodayAgg.avgSubrequests =
    appTodayAgg.requests > 0 ? appTodayAgg.subrequests / appTodayAgg.requests : 0;

  const mapWorkerWindow = (key: string) => {
    const row = node(key)![0] ? rec(node(key)![0]) : null;
    const sum = rec(row?.sum) ?? {};
    const avg = rec(row?.avg) ?? {};
    return {
      requests: num(sum.requests),
      errors: num(sum.errors),
      cpuTimeMs: num(sum.cpuTimeUs) / 1000,
      sampleInterval: num(avg.sampleInterval) || 1,
    };
  };

  const wCycle = mapWorkerWindow("workersCycle");
  const wCycleApp = mapWorkerWindow("workersCycleApp");
  const wMonth = mapWorkerWindow("workersMonth");
  const wMonthApp = mapWorkerWindow("workersMonthApp");

  const workersDailyMap = new Map<
    string,
    { date: string; requests: number; errors: number; cpuMs: number }
  >();
  for (const raw of node("workersDaily")!) {
    const r = rec(raw) ?? {};
    const dims = rec(r.dimensions) ?? {};
    const sum = rec(r.sum) ?? {};
    const date = str(dims.date);
    if (!date) continue;
    workersDailyMap.set(date, {
      date,
      requests: num(sum.requests),
      errors: num(sum.errors),
      cpuMs: num(sum.cpuTimeUs) / 1000,
    });
  }
  const workersDailyTrend = Array.from(workersDailyMap.values()).sort((a, b) =>
    a.date.localeCompare(b.date),
  );

  const wTodayRequests = num(wTodaySum.requests);
  const wTodayCpuUs = num(wTodaySum.cpuTimeUs);

  /* ------------------------------- R2 ---------------------------------- */

  interface R2OpRow {
    date: string;
    bucketName: string;
    actionType: string;
    storageClass: string;
    requests: number;
  }

  const mapR2Rows = (key: string): R2OpRow[] =>
    node(key)!.map((raw) => {
      const r = rec(raw) ?? {};
      const dims = rec(r.dimensions) ?? {};
      const sum = rec(r.sum) ?? {};
      return {
        date: str(dims.date),
        bucketName: str(dims.bucketName),
        actionType: str(dims.actionType),
        storageClass: str(dims.storageClass),
        requests: num(sum.requests),
      };
    });

  const r2Rows = [...mapR2Rows("r2P1"), ...mapR2Rows("r2P2"), ...mapR2Rows("r2P3")];

  const summarizeR2 = (rows: R2OpRow[]): R2OpsSummary => {
    const summary: R2OpsSummary = {
      classA: 0,
      classB: 0,
      free: 0,
      other: 0,
      total: 0,
      standardClassA: 0,
      standardClassB: 0,
      iaClassA: 0,
      iaClassB: 0,
      otherStorageClassOps: {},
      byVerb: [],
      unclassifiedVerbs: [],
    };
    const verbMap = new Map<string, { actionType: string; category: R2ActionCategory; requests: number }>();
    const otherVerbs = new Set<string>();
    const otherStorage = new Map<string, number>();

    for (const row of rows) {
      const category = classifyR2Action(row.actionType);
      const n = row.requests;
      summary.total += n;
      if (category === "class_a") {
        summary.classA += n;
        if (row.storageClass === "Standard") summary.standardClassA += n;
        else if (row.storageClass === "InfrequentAccess") summary.iaClassA += n;
        else otherStorage.set(row.storageClass, (otherStorage.get(row.storageClass) ?? 0) + n);
      } else if (category === "class_b") {
        summary.classB += n;
        if (row.storageClass === "Standard") summary.standardClassB += n;
        else if (row.storageClass === "InfrequentAccess") summary.iaClassB += n;
        else otherStorage.set(row.storageClass, (otherStorage.get(row.storageClass) ?? 0) + n);
      } else if (category === "free") {
        summary.free += n;
      } else {
        summary.other += n;
        otherVerbs.add(row.actionType);
      }

      const v = verbMap.get(row.actionType);
      if (v) v.requests += n;
      else verbMap.set(row.actionType, { actionType: row.actionType, category, requests: n });
    }

    summary.byVerb = Array.from(verbMap.values()).sort((a, b) => b.requests - a.requests);
    summary.unclassifiedVerbs = Array.from(otherVerbs).sort();
    summary.otherStorageClassOps = Object.fromEntries(
      Array.from(otherStorage.entries()).sort(([a], [b]) => a.localeCompare(b)),
    );
    return summary;
  };

  const r2CycleRows = r2Rows.filter((r) => r.date >= windows.cycleStartDate);
  const r2MonthRows = r2Rows.filter(
    (r) => r.date >= windows.monthStartDate && r.date <= windows.today,
  );
  const r2AppCycleRows = r2CycleRows.filter((r) => appBuckets.has(r.bucketName));
  const r2AppMonthRows = r2MonthRows.filter((r) => appBuckets.has(r.bucketName));

  const r2DailyMap = new Map<
    string,
    { date: string; classA: number; classB: number; free: number; other: number; appClassA: number; appClassB: number }
  >();
  for (let i = 29; i >= 0; i--) {
    const date = new Date(
      Date.parse(`${windows.today}T00:00:00.000Z`) - i * 86400_000,
    )
      .toISOString()
      .slice(0, 10);
    r2DailyMap.set(date, {
      date,
      classA: 0,
      classB: 0,
      free: 0,
      other: 0,
      appClassA: 0,
      appClassB: 0,
    });
  }
  for (const r of r2Rows) {
    const point = r2DailyMap.get(r.date);
    if (!point) continue;
    const cat = classifyR2Action(r.actionType);
    const isApp = appBuckets.has(r.bucketName);
    if (cat === "class_a") {
      point.classA += r.requests;
      if (isApp) point.appClassA += r.requests;
    } else if (cat === "class_b") {
      point.classB += r.requests;
      if (isApp) point.appClassB += r.requests;
    } else if (cat === "free") {
      point.free += r.requests;
    } else {
      point.other += r.requests;
    }
  }

  // R2 latest storage snapshot per bucket + storageClass (datetime_DESC order).
  const r2StorageSeen = new Set<string>();
  const r2Buckets: R2BucketStorageRow[] = [];
  for (const raw of node("r2StorageLatest")!) {
    const r = rec(raw) ?? {};
    const dims = rec(r.dimensions) ?? {};
    const max = rec(r.max) ?? {};
    const bucketName = str(dims.bucketName);
    const storageClass = str(dims.storageClass) || "Unknown";
    const key = `${bucketName}|${storageClass}`;
    if (!bucketName || r2StorageSeen.has(key)) continue;
    r2StorageSeen.add(key);
    const payloadBytes = num(max.payloadSize);
    const metadataBytes = num(max.metadataSize);
    r2Buckets.push({
      bucketName,
      storageClass,
      payloadBytes,
      metadataBytes,
      totalBytes: payloadBytes + metadataBytes,
      objectCount: num(max.objectCount),
      sampledAt: str(dims.datetime),
      isApp: appBuckets.has(bucketName),
    });
  }
  r2Buckets.sort((a, b) => b.totalBytes - a.totalBytes || a.bucketName.localeCompare(b.bucketName));

  const standardBuckets = r2Buckets.filter((b) => b.storageClass === "Standard");
  const iaBuckets = r2Buckets.filter((b) => b.storageClass === "InfrequentAccess");
  const standardBytes =
    standardBuckets.length > 0
      ? standardBuckets.reduce((a, b) => a + b.totalBytes, 0)
      : null;
  const iaBytes =
    iaBuckets.length > 0 ? iaBuckets.reduce((a, b) => a + b.totalBytes, 0) : null;
  const otherStorageClassBytes: Record<string, number> = {};
  for (const b of r2Buckets) {
    if (b.storageClass === "Standard" || b.storageClass === "InfrequentAccess") continue;
    otherStorageClassBytes[b.storageClass] =
      (otherStorageClassBytes[b.storageClass] ?? 0) + b.totalBytes;
  }
  const appStandardRows = standardBuckets.filter((b) => b.isApp);
  const appStandardBytes =
    appStandardRows.length > 0
      ? appStandardRows.reduce((a, b) => a + b.totalBytes, 0)
      : null;

  // Official GB-month formula: average of DAILY PEAK storage over a 30-day
  // billing period. Each r2StorageDaily row is max(payloadSize) over that date
  // per (bucketName, storageClass, date) -> daily peak per bucket.
  const dailyPeakBytesByDate = new Map<string, number>();
  for (const raw of node("r2StorageDaily")!) {
    const r = rec(raw) ?? {};
    const dims = rec(r.dimensions) ?? {};
    const max = rec(r.max) ?? {};
    if (str(dims.storageClass) !== "Standard") continue;
    const date = str(dims.date);
    if (!date || date < windows.monthStartDate || date > windows.today) continue;
    const bytes = num(max.payloadSize) + num(max.metadataSize);
    dailyPeakBytesByDate.set(date, (dailyPeakBytesByDate.get(date) ?? 0) + bytes);
  }
  const sortedPeakDates = Array.from(dailyPeakBytesByDate.keys()).sort();
  const sumDailyPeakBytes = sortedPeakDates.reduce(
    (a, d) => a + (dailyPeakBytesByDate.get(d) ?? 0),
    0,
  );
  const observedDays = sortedPeakDates.length;
  const avgDailyPeakBytes =
    observedDays > 0
      ? sumDailyPeakBytes / observedDays
      : standardBytes !== null
        ? standardBytes
        : null;
  const runRateGbMonth =
    avgDailyPeakBytes !== null ? avgDailyPeakBytes / GB_BYTES : null;
  const accruedGbMonthSoFar =
    observedDays > 0 ? sumDailyPeakBytes / GB_BYTES / 30 : null;
  const roundedRunRateGbMonth =
    runRateGbMonth !== null ? Math.ceil(runRateGbMonth - 1e-12) : null;
  const roundedBillableRunRateGbMonth =
    roundedRunRateGbMonth !== null
      ? Math.max(0, roundedRunRateGbMonth - 10)
      : null;

  const r2LatestSampledAt =
    r2Buckets.length > 0
      ? r2Buckets.map((b) => b.sampledAt).filter(Boolean).sort().slice(-1)[0] || null
      : null;

  if (standardBytes === null) {
    warnings.push(
      "No R2 storage samples returned in the 3-hour storage window — R2 storage metric skipped for this sync (never treated as 0).",
    );
  }

  const snapshot: AnalyticsSnapshot = {
    ok: true,
    fetchedAt: windows.nowIso,
    windows,
    appDatabases: scope.appDatabases,
    appScripts: scope.appScripts,
    appBuckets: scope.appBuckets,
    d1: {
      today: {
        rowsRead: sumD1(d1TodayRows).rowsRead,
        rowsWritten: sumD1(d1TodayRows).rowsWritten,
        readQueries: sumD1(d1TodayRows).readQueries,
        writeQueries: sumD1(d1TodayRows).writeQueries,
        appRowsRead: sumD1(d1TodayRows).appRowsRead,
        appRowsWritten: sumD1(d1TodayRows).appRowsWritten,
      },
      cycle: (() => {
        const s = sumD1(r2DateFilterD1(d1Rows, windows.cycleStartDate, windows.today));
        return {
          rowsRead: s.rowsRead,
          rowsWritten: s.rowsWritten,
          appRowsRead: s.appRowsRead,
          appRowsWritten: s.appRowsWritten,
        };
      })(),
      calendarMonth: (() => {
        const s = sumD1(d1MonthRows);
        return {
          rowsRead: s.rowsRead,
          rowsWritten: s.rowsWritten,
          appRowsRead: s.appRowsRead,
          appRowsWritten: s.appRowsWritten,
        };
      })(),
      byDatabase: Array.from(d1DbMap.values()).sort((a, b) =>
        Number(b.isApp) - Number(a.isApp) || b.rowsReadWindow - a.rowsReadWindow,
      ),
      dailyTrend: Array.from(d1DailyMap.values()),
      maxSampleInterval: maxD1SampleInterval,
      storage: {
        accountBytes: d1AccountBytes,
        appGraphqlBytes: d1AppGraphqlBytes,
        accountSampledAt: d1StorageSampledAt,
        databases: d1StorageRows,
        note:
          "d1StorageAdaptiveGroups databaseSizeBytes uses max over periodic samples and lags behind live writes. Use App DB live size (meta.size_after) for the bound database's exact size.",
      },
    },
    workers: {
      today: {
        requests: wTodayRequests,
        errors: num(wTodaySum.errors),
        cpuTimeMsTotal: wTodayCpuUs / 1000,
        avgCpuMs: wTodayRequests > 0 ? wTodayCpuUs / 1000 / wTodayRequests : 0,
        p50CpuMs: usToMs(nullableNum(wTodayQ.cpuTimeP50)),
        p99CpuMs: usToMs(nullableNum(wTodayQ.cpuTimeP99)),
        maxCpuMs: usToMs(nullableNum(wTodayMax.cpuTime)),
        subrequests: num(wTodaySum.subrequests),
        avgSubrequests: wTodayRequests > 0 ? num(wTodaySum.subrequests) / wTodayRequests : 0,
        clientDisconnects: num(wTodaySum.clientDisconnects),
        maxMemoryBytes: nullableNum(wTodayMax.memoryUsageBytes),
        exceededResources,
        cronRequests,
        fetchRequests,
        sampleInterval: num(wTodayAvg.sampleInterval) || 1,
        byScriptRequestsSum,
        app: appTodayAgg,
      },
      cycle: {
        ...wCycle,
        appRequests: wCycleApp.requests,
        appErrors: wCycleApp.errors,
        appCpuTimeMs: wCycleApp.cpuTimeMs,
        appSampleInterval: wCycleApp.sampleInterval,
      },
      calendarMonth: {
        ...wMonth,
        appRequests: wMonthApp.requests,
        appErrors: wMonthApp.errors,
        appCpuTimeMs: wMonthApp.cpuTimeMs,
        appSampleInterval: wMonthApp.sampleInterval,
      },
      dailyTrend: workersDailyTrend,
      scripts: Array.from(scriptAgg.values()).sort((a, b) => b.requests - a.requests),
      samplingNote:
        "Workers analytics uses adaptive sampling (sampleInterval > 1 even for same-day windows). sum.requests / sum.cpuTimeUs are sampling-weighted estimates; per-script requests sum matches global sum. cpuTime* and quantiles are microseconds in GraphQL and converted to ms here (/1000); duration fields are seconds and are not used.",
    },
    r2: {
      cycle: summarizeR2(r2CycleRows),
      calendarMonth: summarizeR2(r2MonthRows),
      appCycle: summarizeR2(r2AppCycleRows),
      appCalendarMonth: summarizeR2(r2AppMonthRows),
      dailyTrend: Array.from(r2DailyMap.values()),
      storage: {
        standardBytes,
        standardGb: standardBytes !== null ? standardBytes / GB_BYTES : null,
        iaBytes,
        otherStorageClassBytes,
        appStandardBytes,
        objectCount:
          standardBuckets.length > 0
            ? standardBuckets.reduce((a, b) => a + b.objectCount, 0)
            : null,
        standardBucketCount: standardBuckets.length,
        latestSampledAt: r2LatestSampledAt,
        buckets: r2Buckets,
        gbMonth: {
          monthStart: windows.monthStartDate,
          observedDays,
          denominatorDays: 30,
          sumDailyPeakBytes,
          avgDailyPeakBytes,
          runRateGbMonth,
          accruedGbMonthSoFar,
          roundedRunRateGbMonth,
          roundedBillableRunRateGbMonth,
          formulaNote:
            "Official R2 formula: GB-month = average of daily PEAK storage over a 30-day billing period. Cloudflare rounds GB-month UP to the next whole GB BEFORE applying the 10 GB-month free tier. runRateGbMonth = average observed daily peak in GB (early-warning run-rate for a full period); accruedGbMonthSoFar = sum(observed daily peaks)/1e9/30 (only counts days with storage samples).",
        },
      },
    },
    warnings,
  };

  return { ok: true, snapshot };
}

function r2DateFilterD1<T extends { date: string }>(
  rows: T[],
  fromDate: string,
  toDate: string,
): T[] {
  return rows.filter((r) => r.date >= fromDate && r.date <= toDate);
}

/* ------------------------------------------------------------------------ */
/* Network fetch wrapper (never throws; aborts after 15s)                    */
/* ------------------------------------------------------------------------ */

export async function fetchCloudflareQuotaSnapshot(
  env: RuntimeEnv | null | undefined,
  options: { now?: Date | string } = {},
): Promise<AnalyticsFetchResult> {
  const resolved = resolveAnalyticsConfig(env);
  if (!resolved.configured) {
    return { configured: false, ok: false, reason: resolved.reason };
  }

  const billingDayRaw =
    (typeof env?.QUOTA_BILLING_CYCLE_DAY === "string" ||
    typeof env?.QUOTA_BILLING_CYCLE_DAY === "number"
      ? env.QUOTA_BILLING_CYCLE_DAY
      : undefined) ??
    (typeof process !== "undefined" ? process.env.QUOTA_BILLING_CYCLE_DAY : undefined);

  let windows: QuotaWindows;
  try {
    windows = computeQuotaWindows(options.now ?? new Date(), billingDayRaw);
  } catch (err) {
    return {
      configured: true,
      ok: false,
      error: `Failed to compute quota windows: ${err instanceof Error ? err.message : "unknown"}`,
    };
  }

  const { config } = resolved;
  try {
    const response = await fetch(CLOUDFLARE_GRAPHQL_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: QUOTA_SNAPSHOT_QUERY,
        variables: buildQuotaSnapshotVariables(windows, config),
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      return {
        configured: true,
        ok: false,
        error: `Cloudflare GraphQL HTTP ${response.status} (${response.statusText || "non-2xx"}). Check token validity, Account Analytics: Read permission and GraphQL rate limit (300 queries / 5 min).`,
      };
    }

    const payload: unknown = await response.json();
    const parsed = parseQuotaSnapshotResponse(payload, windows, config);
    if (!parsed.ok) {
      return { configured: true, ok: false, error: parsed.error };
    }
    return { configured: true, ok: true, snapshot: parsed.snapshot };
  } catch (err) {
    const message = err instanceof Error ? err.message : "network error";
    return {
      configured: true,
      ok: false,
      error: sanitizeUpstreamMessage(`GraphQL request failed: ${message}`),
    };
  }
}
