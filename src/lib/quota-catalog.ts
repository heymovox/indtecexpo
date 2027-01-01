/**
 * Shared Cloudflare quota catalog, limits, R2 verb classification, window math
 * and formatting helpers.
 *
 * Pure module: NO `server-only`, NO Node built-ins, NO network calls, NO D1
 * imports — safe to import from server components, client components, route
 * handlers and the Cron `scheduled` handler.
 *
 * Every number here was verified against official Cloudflare docs (Jan 2027)
 * or live GraphQL queries:
 *  - D1 limits/pricing: developers.cloudflare.com/d1/platform/limits & pricing
 *  - Workers pricing/limits: developers.cloudflare.com/workers/platform/pricing
 *    & limits (subrequests count D1/R2/KV binding calls; Free 50/invocation)
 *  - R2 pricing: developers.cloudflare.com/r2/pricing (updated 2026-12-30)
 *    * GB = 10^9 bytes (distinct from GiB = 2^30).
 *    * GB-month = average of DAILY PEAK storage over a 30-day billing period.
 *    * Cloudflare rounds usage UP to the next billing unit BEFORE applying the
 *      free tier (e.g. 1.1 GB-month -> 2 GB-month; 1,000,001 ops -> 2M ops).
 *    * Free tier applies to Standard storage only (Infrequent Access has none).
 */

export const GB_BYTES = 1_000_000_000; // 10^9 bytes (never 2^30)

/** Percentage-point margin below an active threshold before step-down/recovery. */
export const HYSTERESIS_PCT = 5;

/** Re-trigger window after a manual resolution (minutes). */
export const RETRIGGER_WINDOW_MS = 24 * 60 * 60 * 1000;

export const FREE_LIMITS = {
  d1RowsReadPerDay: 5_000_000,
  d1RowsWrittenPerDay: 100_000,
  d1StorageBytes: 5 * GB_BYTES, // 5 GB account storage on Free
  d1MaxDatabaseBytes: 500_000_000, // 500 MB per-database cap on Free
  d1MaxDatabases: 10,
  workersRequestsPerDay: 100_000, // Error 1027 hard block at cap on Free
  workersCpuMsPerInvocation: 10, // per-invocation CPU limit on Free (not a pool)
  workersSubrequestsPerInvocation: 50,
  workersCronsPerAccount: 5,
  r2StorageGbMonth: 10, // 10 GB-month / month (Standard only)
  r2ClassAPerMonth: 1_000_000,
  r2ClassBPerMonth: 10_000_000,
} as const;

export const PAID_LIMITS = {
  label: "Workers Paid (standard) — current account plan",
  d1RowsReadPerMonth: 25_000_000_000, // +$0.001/M beyond (billed, NOT hard-blocked)
  d1RowsWrittenPerMonth: 50_000_000, // +$1.00/M beyond (billed, NOT hard-blocked)
  d1StorageBytes: 5 * GB_BYTES, // 5 GB included; +$0.75/GB-month beyond
  d1MaxDatabaseBytes: 10 * GB_BYTES, // 10 GB max per database on Paid
  d1MaxDatabases: 50_000,
  workersRequestsPerMonth: 10_000_000, // +$0.30/M beyond
  workersCpuMsPerMonth: 30_000_000, // 30M CPU-ms included; +$0.02/M beyond
  workersCpuMsPerInvocationDefault: 30_000, // default Paid CPU limit 30s
  r2StorageGbMonth: 10, // R2 monthly free allowance is identical on all Workers plans
  r2ClassAPerMonth: 1_000_000,
  r2ClassBPerMonth: 10_000_000,
} as const;

/* ------------------------------------------------------------------------ */
/* R2 exact verb classification (r2-pricing.md updated 2026-12-30)            */
/* ------------------------------------------------------------------------ */

export const R2_CLASS_A_ACTIONS: readonly string[] = [
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
] as const;

export const R2_CLASS_B_ACTIONS: readonly string[] = [
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
] as const;

export const R2_FREE_ACTIONS: readonly string[] = [
  "DeleteObject",
  "DeleteBucket",
  "AbortMultipartUpload",
] as const;

const CLASS_A_SET = new Set(R2_CLASS_A_ACTIONS);
const CLASS_B_SET = new Set(R2_CLASS_B_ACTIONS);
const FREE_SET = new Set(R2_FREE_ACTIONS);

export type R2ActionCategory = "class_a" | "class_b" | "free" | "other";

/**
 * Maps an R2 `actionType` from GraphQL to its billing class. Verbs Cloudflare
 * emits that are not on the 15/8/3 lists (e.g. GetBucketNotificationConfiguration,
 * Sippy lifecycle verbs) return "other" and are reported raw — NEVER silently
 * dropped or folded into Class A/B.
 */
export function classifyR2Action(actionType: string): R2ActionCategory {
  const verb = actionType.trim();
  if (CLASS_A_SET.has(verb)) return "class_a";
  if (CLASS_B_SET.has(verb)) return "class_b";
  if (FREE_SET.has(verb)) return "free";
  return "other";
}

/* ------------------------------------------------------------------------ */
/* Monitored metric catalog                                                  */
/* ------------------------------------------------------------------------ */

export type QuotaService = "D1" | "Workers" | "R2";
export type QuotaScope = "account" | "app";
export type QuotaUnit =
  | "rows"
  | "bytes"
  | "requests"
  | "ops"
  | "GB-month"
  | "count";
export type QuotaWindowKind = "daily" | "cycle-monthly" | "gauge";
export type QuotaAlertType = "quota_threshold" | "worker_errors";

export interface QuotaThresholds {
  metricKey: string;
  t50: number;
  t70: number;
  t85: number;
  t95: number;
  t100: number;
  enabled: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface QuotaMetricDef {
  key: string;
  label: string;
  shortLabel: string;
  service: QuotaService;
  scope: QuotaScope;
  unit: QuotaUnit;
  windowKind: QuotaWindowKind;
  freeQuota: number;
  freeWindowLabel: string;
  paidIncluded: number | null;
  paidWindowLabel: string;
  overageBehavior: string;
  description: string;
  alertable: boolean;
  defaultEnabled: boolean;
  alertType: QuotaAlertType;
}

export const DEFAULT_THRESHOLDS_TUPLE = [50, 70, 85, 95, 100] as const;

/**
 * Canonical metrics evaluated for alerts (scope is the scope quotas are billed
 * on — account for account-wide Free budgets, app for the single-database size
 * cap). Additional app-scope rows are also persisted in `quota_daily_metrics`
 * for side-by-side history without duplicating alerts.
 */
export const QUOTA_METRICS: readonly QuotaMetricDef[] = [
  {
    key: "d1_rows_read_daily",
    label: "D1 rows read (today, account-wide)",
    shortLabel: "D1 rows read",
    service: "D1",
    scope: "account",
    unit: "rows",
    windowKind: "daily",
    freeQuota: FREE_LIMITS.d1RowsReadPerDay,
    freeWindowLabel: "5,000,000 rows / UTC day (hard block on Free, resets 00:00 UTC)",
    paidIncluded: PAID_LIMITS.d1RowsReadPerMonth,
    paidWindowLabel: "25B rows / month (+$0.001 per extra 1M — billed overage, not blocked)",
    overageBehavior:
      "Free plan: queries fail with an error once the daily cap is exceeded until 00:00 UTC reset. Paid plan: overage is billed monthly (never hard-blocked at the Free daily cap).",
    description:
      "Sum of D1 rowsRead for today (UTC) across all D1 databases on this Cloudflare account. Queried in <=12-day sampleInterval=1 windows so adaptive sampling never distorts low-volume D1 sums.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "d1_rows_written_daily",
    label: "D1 rows written (today, account-wide)",
    shortLabel: "D1 rows written",
    service: "D1",
    scope: "account",
    unit: "rows",
    windowKind: "daily",
    freeQuota: FREE_LIMITS.d1RowsWrittenPerDay,
    freeWindowLabel: "100,000 rows / UTC day (hard block on Free, resets 00:00 UTC)",
    paidIncluded: PAID_LIMITS.d1RowsWrittenPerMonth,
    paidWindowLabel: "50M rows / month (+$1.00 per extra 1M — billed overage, not blocked)",
    overageBehavior:
      "Free plan: writes fail once 100k rows/day is exceeded until 00:00 UTC. Paid plan: overage billed per million rows.",
    description:
      "Sum of D1 rowsWritten today (UTC) across the whole account (shared with any other D1 apps on the account). Monitoring itself writes <=15 tiny metric rows per sync.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "d1_storage_bytes",
    label: "D1 total storage (account-wide, 5 GB Free budget)",
    shortLabel: "D1 account storage",
    service: "D1",
    scope: "account",
    unit: "bytes",
    windowKind: "gauge",
    freeQuota: FREE_LIMITS.d1StorageBytes,
    freeWindowLabel: "5 GB account storage (GB = 10^9 bytes)",
    paidIncluded: PAID_LIMITS.d1StorageBytes,
    paidWindowLabel: "5 GB / month included (+$0.75 / GB-month beyond, billed)",
    overageBehavior:
      "Storage is billed monthly on Paid above 5 GB included; Free accounts cannot exceed 5 GB total across databases.",
    description:
      "Sum of latest per-database max(databaseSizeBytes) from d1StorageAdaptiveGroups. NOTE: Cloudflare's D1 storage analytics lags behind live size — the app database size card below uses exact live D1 meta.size_after.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "d1_app_db_size_bytes",
    label: "App database size (exact live size vs 500 MB Free per-DB limit)",
    shortLabel: "App DB size (live)",
    service: "D1",
    scope: "app",
    unit: "bytes",
    windowKind: "gauge",
    freeQuota: FREE_LIMITS.d1MaxDatabaseBytes,
    freeWindowLabel: "500 MB max database size on Free (Paid: 10 GB max)",
    paidIncluded: PAID_LIMITS.d1MaxDatabaseBytes,
    paidWindowLabel: "10 GB max database size on Paid",
    overageBehavior:
      "Per-database hard size ceiling (500 MB on Free, 10 GB default on Paid). Independent of the 5 GB account storage pool.",
    description:
      "Exact live SQLite database size read from D1 response meta.size_after on the monitoring state read — zero extra SQL queries and zero GraphQL storage lag.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "workers_requests_daily",
    label: "Workers requests (today, account-wide)",
    shortLabel: "Workers requests",
    service: "Workers",
    scope: "account",
    unit: "requests",
    windowKind: "daily",
    freeQuota: FREE_LIMITS.workersRequestsPerDay,
    freeWindowLabel: "100,000 requests / UTC day (Error 1027 block on Free; static assets free)",
    paidIncluded: PAID_LIMITS.workersRequestsPerMonth,
    paidWindowLabel: "10M requests / month (+$0.30 per extra 1M — billed overage)",
    overageBehavior:
      "Free plan: Error 1027 returned past 100k requests/day (static asset requests are free & unlimited). Paid plan: monthly request overage is billed.",
    description:
      "Account-wide Worker invocation requests today (UTC), shared with all Workers on this account. Also shows this app's own Workers requests alongside.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "r2_storage_gb_month",
    label: "R2 Standard storage (GB-month run-rate vs 10 GB-month free tier)",
    shortLabel: "R2 storage (GB-month)",
    service: "R2",
    scope: "account",
    unit: "GB-month",
    windowKind: "gauge",
    freeQuota: FREE_LIMITS.r2StorageGbMonth,
    freeWindowLabel: "10 GB-month / month (Standard only; IA has NO free tier)",
    paidIncluded: PAID_LIMITS.r2StorageGbMonth,
    paidWindowLabel:
      "Same 10 GB-month free tier on all Workers plans; overage billed ($0.0185/GB-mo new subs from 2027-01-01; $0.015 grandfathered to 2027-03-15)",
    overageBehavior:
      "R2 rounds GB-month UP to the next whole GB before applying the 10 GB-month free tier (1.1 -> 2 -> 0 billable; 10.1 -> 11 -> 1 billable GB-month). Infrequent Access storage is always billed.",
    description:
      "Average of daily peak Standard storage (payload + metadata bytes) across observed days, expressed as 30-day GB-month run-rate (GB = 10^9 bytes). Because it uses current daily peaks it warns BEFORE a full month of overage accrues; exact accrued-to-date and current GB are also shown.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "r2_class_a_month",
    label: "R2 Class A operations (billing-cycle window)",
    shortLabel: "R2 Class A ops",
    service: "R2",
    scope: "account",
    unit: "ops",
    windowKind: "cycle-monthly",
    freeQuota: FREE_LIMITS.r2ClassAPerMonth,
    freeWindowLabel: "1,000,000 Class A ops / month (15 write/list verbs; monthly cycle)",
    paidIncluded: PAID_LIMITS.r2ClassAPerMonth,
    paidWindowLabel:
      "1M Class A ops / month free (same on all plans; $4.50/M Standard beyond after round-up)",
    overageBehavior:
      "Monthly cycle allowance (resets with R2 subscription cycle, not necessarily calendar 1st — set QUOTA_BILLING_CYCLE_DAY if known). Usage is rounded UP to whole millions before free tier: 1,000,001 ops rounds to 2M and exceeds the 1M free tier.",
    description:
      "Exact count of the 15 documented Class A verbs (PutObject, ListObjects, ListBuckets, CopyObject, multipart verbs, bucket CORS/encryption/lifecycle writes, etc.) in the measurement window. Unlisted verbs are reported separately under Other, never folded in.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "r2_class_b_month",
    label: "R2 Class B operations (billing-cycle window)",
    shortLabel: "R2 Class B ops",
    service: "R2",
    scope: "account",
    unit: "ops",
    windowKind: "cycle-monthly",
    freeQuota: FREE_LIMITS.r2ClassBPerMonth,
    freeWindowLabel: "10,000,000 Class B ops / month (8 read/head verbs; monthly cycle)",
    paidIncluded: PAID_LIMITS.r2ClassBPerMonth,
    paidWindowLabel: "10M Class B ops / month free ($0.36/M Standard beyond)",
    overageBehavior:
      "Monthly cycle allowance. Only the 8 documented Class B verbs count toward Class B; unlisted telemetry verbs are shown under Other for manual review.",
    description:
      "Exact count of the 8 documented Class B verbs (GetObject, HeadObject, HeadBucket, UsageSummary, GetBucketLocation, GetBucketCors, GetBucketEncryption, GetBucketLifecycleConfiguration) in the measurement window.",
    alertable: true,
    defaultEnabled: true,
    alertType: "quota_threshold",
  },
  {
    key: "workers_errors_daily",
    label: "Workers errors today (opt-in, vs configurable reference budget)",
    shortLabel: "Workers errors",
    service: "Workers",
    scope: "account",
    unit: "count",
    windowKind: "daily",
    freeQuota: FREE_LIMITS.workersRequestsPerDay,
    freeWindowLabel:
      "No separate Free error quota — reference budget defaults to 100,000 (daily request budget)",
    paidIncluded: null,
    paidWindowLabel: "Not a billable quota — operational health signal only",
    overageBehavior:
      "Informational threshold against an operator-set reference budget (edit quota reference by editing thresholds only; default compares against 100k requests). Disabled by default.",
    description:
      "Opt-in error-count alert. Uses Workers sum.errors today (UTC) compared with the reference budget shown. Exceeded CPU/resource errors (status=exceededResources) are always displayed on the dashboard.",
    alertable: true,
    defaultEnabled: false,
    alertType: "worker_errors",
  },
  {
    // Tracked for history/trends only — NOT a separate alert threshold metric.
    key: "r2_storage_bytes",
    label: "R2 Standard current stored bytes (latest snapshot)",
    shortLabel: "R2 stored bytes",
    service: "R2",
    scope: "account",
    unit: "bytes",
    windowKind: "gauge",
    freeQuota: 10 * GB_BYTES,
    freeWindowLabel: "10 GB reference (GB = 10^9 bytes)",
    paidIncluded: 10 * GB_BYTES,
    paidWindowLabel: "10 GB-month reference",
    overageBehavior: "Tracked for history/trends only (alerts use r2_storage_gb_month).",
    description:
      "Latest observed payload + metadata bytes summed over Standard-class buckets (account-wide, shared across all R2 buckets on the account).",
    alertable: false,
    defaultEnabled: false,
    alertType: "quota_threshold",
  },
] as const;

export const QUOTA_METRIC_MAP: ReadonlyMap<string, QuotaMetricDef> = new Map(
  QUOTA_METRICS.map((m) => [m.key, m]),
);

export function getQuotaMetricDef(key: string): QuotaMetricDef | undefined {
  return QUOTA_METRIC_MAP.get(key);
}

export function alertableMetricDefs(): QuotaMetricDef[] {
  return QUOTA_METRICS.filter((m) => m.alertable);
}

export function defaultThresholdsForMetric(
  def: QuotaMetricDef,
  nowIso?: string,
): QuotaThresholds {
  const [t50, t70, t85, t95, t100] = DEFAULT_THRESHOLDS_TUPLE;
  return {
    metricKey: def.key,
    t50,
    t70,
    t85,
    t95,
    t100,
    enabled: def.defaultEnabled,
    updatedBy: null,
    updatedAt: nowIso ?? null,
  };
}

/** Sorted unique positive threshold levels from a threshold row. */
export function thresholdLevels(t: QuotaThresholds): number[] {
  const levels = [t.t50, t.t70, t.t85, t.t95, t.t100]
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  return Array.from(new Set(levels));
}

/* ------------------------------------------------------------------------ */
/* Billing-cycle & measurement window math                                   */
/* ------------------------------------------------------------------------ */

export interface QuotaWindows {
  nowIso: string;
  nowMs: number;
  today: string; // YYYY-MM-DD (UTC)
  dayStartIso: string; // today 00:00:00.000Z
  monthStartDate: string; // YYYY-MM-01
  monthStartIso: string; // month start 00:00:00.000Z
  cycleDay: number; // 1..31
  cycleStartDate: string; // YYYY-MM-DD of current cycle start
  cycleStartIso: string; // cycle start ISO
  cycleEndIso: string; // next cycle start ISO (exclusive)
  cycleLengthDays: number;
  trendStartDate: string; // today - 29 days (30 days inclusive of today)
  storageSinceIso: string; // now - 3 hours (latest storage snapshots)
  p1From: string;
  p1To: string; // exclusive upper bound (datetime_lt)
  p2From: string;
  p2To: string;
  p3From: string;
  p3To: string;
  windowStartIso: string; // union of cycle start and trend start (min)
  windowEndIso: string; // = nowIso (measurement upper bound)
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

function cycleStartUtcMs(year: number, monthIndex: number, cycleDay: number): number {
  // Normalize monthIndex overflow (e.g. monthIndex = 12 -> next year Jan).
  const normYear = year + Math.floor(monthIndex / 12);
  const normMonth = ((monthIndex % 12) + 12) % 12;
  const day = Math.min(cycleDay, daysInUtcMonth(normYear, normMonth));
  return Date.UTC(normYear, normMonth, day, 0, 0, 0, 0);
}

export function parseBillingCycleDay(raw: unknown): number {
  const n = typeof raw === "string" || typeof raw === "number" ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 31) return 1;
  return n;
}

/**
 * Computes all measurement windows for a sync.
 *
 * Every D1 and R2 ops GraphQL query is split into THREE disjoint half-open
 * windows [from, to) of at most 12 days each. Verified live: windows <=14 days
 * use sampleInterval = 1 (exact, unsampled), whereas >=15-day windows switch
 * D1 to sampleInterval = 10 where only ~2 query samples survive on low-traffic
 * DBs and sums collapse (e.g. 30 rowsRead reported for 1,148 actual rows read).
 *
 * Why 3 x 12 days always covers BOTH the full billing cycle and 30-day trend:
 * a monthly cycle is at most 31 days long, so `now - cycleStart` <= 32 days and
 * `now - trendStart` <= 30 days; hence `now - min(cycleStart, trendStart)` <= 32
 * days < 36 days of chunk capacity. Future/unreached chunk portions are clamped
 * to `now` (`from == to` returns `[]` cleanly — verified live).
 */
export function computeQuotaWindows(
  nowInput: Date | string = new Date(),
  billingCycleDayRaw?: unknown,
): QuotaWindows {
  const nowDate =
    nowInput instanceof Date ? new Date(nowInput.getTime()) : new Date(nowInput);
  if (Number.isNaN(nowDate.getTime())) {
    throw new Error("computeQuotaWindows: invalid date");
  }
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const today = nowIso.slice(0, 10);
  const dayStartMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
    0,
    0,
    0,
    0,
  );
  const monthStartDate = `${today.slice(0, 8)}01`;
  const monthStartMs = Date.parse(`${monthStartDate}T00:00:00.000Z`);

  const cycleDay = parseBillingCycleDay(billingCycleDayRaw);
  let cy = nowDate.getUTCFullYear();
  let cm = nowDate.getUTCMonth();
  let cycleStartMs = cycleStartUtcMs(cy, cm, cycleDay);
  if (cycleStartMs > dayStartMs) {
    cm -= 1;
    if (cm < 0) {
      cm = 11;
      cy -= 1;
    }
    cycleStartMs = cycleStartUtcMs(cy, cm, cycleDay);
  }
  const nextCycleStartMs = cycleStartUtcMs(cy, cm + 1, cycleDay);

  const trendStartMs = dayStartMs - 29 * 24 * 60 * 60 * 1000;
  const windowStartMs = Math.min(cycleStartMs, trendStartMs);

  const chunkMs = 12 * 24 * 60 * 60 * 1000;
  const bound = (ms: number) => Math.min(Math.max(ms, windowStartMs), nowMs);

  const p1FromMs = bound(windowStartMs);
  const p1ToMs = bound(windowStartMs + chunkMs);
  const p2FromMs = p1ToMs;
  const p2ToMs = bound(windowStartMs + 2 * chunkMs);
  const p3FromMs = p2ToMs;
  const p3ToMs = bound(windowStartMs + 3 * chunkMs);

  const toIso = (ms: number) => new Date(ms).toISOString();

  return {
    nowIso,
    nowMs,
    today,
    dayStartIso: toIso(dayStartMs),
    monthStartDate,
    monthStartIso: toIso(monthStartMs),
    cycleDay,
    cycleStartDate: toIso(cycleStartMs).slice(0, 10),
    cycleStartIso: toIso(cycleStartMs),
    cycleEndIso: toIso(nextCycleStartMs),
    cycleLengthDays: Math.round(
      (nextCycleStartMs - cycleStartMs) / (24 * 60 * 60 * 1000),
    ),
    trendStartDate: toIso(trendStartMs).slice(0, 10),
    storageSinceIso: toIso(nowMs - 3 * 60 * 60 * 1000),
    p1From: toIso(p1FromMs),
    p1To: toIso(p1ToMs),
    p2From: toIso(p2FromMs),
    p2To: toIso(p2ToMs),
    p3From: toIso(p3FromMs),
    p3To: toIso(p3ToMs),
    windowStartIso: toIso(windowStartMs),
    windowEndIso: nowIso,
  };
}

/* ------------------------------------------------------------------------ */
/* Formatting helpers (client + server safe)                                 */
/* ------------------------------------------------------------------------ */

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

export function formatCompactNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e12) return `${(value / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
  return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/** Base-10 byte formatting (GB = 10^9 bytes, MB = 10^6 bytes). */
export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(3)} GB`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)} MB`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)} kB`;
  return `${Math.round(value)} B`;
}

export function formatMetricValue(
  value: number | null | undefined,
  unit: QuotaUnit | string,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  switch (unit) {
    case "bytes":
      return formatBytes(value);
    case "GB-month":
      return `${value.toFixed(2)} GB-mo`;
    default:
      return formatCompactNumber(value);
  }
}

export function formatPct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(digits)}%`;
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(value >= 100 ? 1 : 2)} ms`;
}

export function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export function severityForPct(pct: number): "info" | "warning" | "critical" {
  if (pct >= 95) return "critical";
  if (pct >= 70) return "warning";
  return "info";
}
