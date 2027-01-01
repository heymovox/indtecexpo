/**
 * Usage snapshot assembly and metric measurement mapping for /admin/system-usage.
 *
 * `getUsageSnapshot` performs ZERO GraphQL / external network calls: it reads
 * `quota_sync_state` (1 row + free `meta.size_after` live database size),
 * `quota_thresholds` (<=10 rows), indexed `quota_daily_metrics` (bounded date
 * range) and bounded `quota_alerts` — well under ~500 D1 rows read per render.
 *
 * Edge-safe: no `server-only`, no `next/*`, no `node:*`.
 */

import { getD1Binding, type D1DatabaseLike } from "./d1";
import type { AnalyticsSnapshot } from "./cloudflare-analytics";
import { resolveAnalyticsConfig } from "./cloudflare-analytics";
import {
  GB_BYTES,
  QUOTA_METRICS,
  defaultThresholdsForMetric,
  getQuotaMetricDef,
  type QuotaWindows,
} from "./quota-catalog";
import {
  QUOTA_ALERT_SELECT_COLUMNS,
  QUOTA_SYNC_STATE_SELECT_COLUMNS,
  rowToAlert,
  rowToThreshold,
  safeJsonObject,
  toNum,
  warningStatusForPct,
  type QuotaAlertRow,
  type QuotaDailyHistoryPoint,
  type QuotaMetricCard,
  type QuotaMetricMeasurement,
  type QuotaSyncStateRow,
  type QuotaSyncStatus,
  type QuotaThresholdRow,
  type UsageSnapshot,
} from "./quota-types";
import {
  bindStmt,
  isMissingTableError,
} from "./quota-sql";
import { resolveNow, type QuotaDbOptions } from "./quota-alerts";

type MeasurementDraft = Omit<ComputedMeasurement, "unit" | "details"> & {
  details?: Record<string, unknown>;
};

function measurement(input: MeasurementDraft): ComputedMeasurement {
  const def = getQuotaMetricDef(input.metricKey)!;
  return {
    ...input,
    unit: def.unit,
    details: input.details ?? {},
  };
}

function withNote(
  m: ComputedMeasurement,
  measurementNote: string,
): ComputedMeasurement {
  return { ...m, measurementNote };
}

/**
 * Maps a parsed GraphQL snapshot (+ exact live D1 `meta.size_after`) into the
 * daily/cycle/gauge measurements persisted in `quota_daily_metrics` and
 * evaluated against `quota_thresholds`.
 *
 * Skips any metric whose source value is `null` (missing samples) — a missing
 * reading is NEVER treated as 0, so a partial GraphQL response can never cause
 * a false recovery or hide real over-quota usage.
 */
export interface ComputedMeasurement extends QuotaMetricMeasurement {
  measurementNote: string;
}

export function computeMetricMeasurements(
  snapshot: AnalyticsSnapshot,
  liveAppDbBytes: number | null,
  windows: QuotaWindows,
  appDbSizeSource: string,
): ComputedMeasurement[] {
  const w = windows;
  const dayWindowLabel = "Today (UTC day, resets 00:00 UTC)";
  const cycleWindowLabel = `Billing-cycle window (day ${w.cycleDay} of month, ${w.cycleStartDate} → now)`;
  const list: ComputedMeasurement[] = [];

  const d1Note =
    snapshot.d1.maxSampleInterval <= 1.0001
      ? "Exact unsampled D1 analytics sum (queried in <=12-day windows where sampleInterval=1)."
      : `D1 analytics reported sampleInterval up to ${snapshot.d1.maxSampleInterval.toFixed(2)} on this sync — sums are sampling-weighted estimates.`;

  list.push(
    withNote(
      measurement({
        metricKey: "d1_rows_read_daily",
        scope: "account",
        used: snapshot.d1.today.rowsRead,
        quota: defQuota("d1_rows_read_daily"),
        windowStart: w.dayStartIso,
        windowEnd: w.nowIso,
        windowLabel: dayWindowLabel,
        measurementNote: d1Note,
        alertable: true,
        details: {
          appRowsRead: snapshot.d1.today.appRowsRead,
          sampleInterval: snapshot.d1.maxSampleInterval,
          readQueries: snapshot.d1.today.readQueries,
        },
      }),
      d1Note,
    ),
    withNote(
      measurement({
        metricKey: "d1_rows_written_daily",
        scope: "account",
        used: snapshot.d1.today.rowsWritten,
        quota: defQuota("d1_rows_written_daily"),
        windowStart: w.dayStartIso,
        windowEnd: w.nowIso,
        windowLabel: dayWindowLabel,
        measurementNote: `${d1Note} Includes monitoring's own metric upserts (~14 rows/sync).`,
        alertable: true,
        details: {
          appRowsWritten: snapshot.d1.today.appRowsWritten,
          sampleInterval: snapshot.d1.maxSampleInterval,
          writeQueries: snapshot.d1.today.writeQueries,
        },
      }),
      d1Note,
    ),
  );

  // App-scope companion rows (persisted for history & charts, not alerted on).
  list.push(
    withNote(
      measurement({
        metricKey: "d1_rows_read_daily",
        scope: "app",
        used: snapshot.d1.today.appRowsRead,
        quota: defQuota("d1_rows_read_daily"),
        windowStart: w.dayStartIso,
        windowEnd: w.nowIso,
        windowLabel: dayWindowLabel,
        measurementNote: "App D1 databases only (subset of account-wide total).",
        alertable: false,
        details: {},
      }),
      "App D1 databases only (subset of account-wide total).",
    ),
    withNote(
      measurement({
        metricKey: "d1_rows_written_daily",
        scope: "app",
        used: snapshot.d1.today.appRowsWritten,
        quota: defQuota("d1_rows_written_daily"),
        windowStart: w.dayStartIso,
        windowEnd: w.nowIso,
        windowLabel: dayWindowLabel,
        measurementNote: "App D1 databases only (subset of account-wide total).",
        alertable: false,
        details: {},
      }),
      "App D1 databases only (subset of account-wide total).",
    ),
  );

  if (snapshot.d1.storage.accountBytes !== null) {
    const note =
      "Sum of latest per-database max(databaseSizeBytes) from d1StorageAdaptiveGroups. Cloudflare's storage analytics LAGS live writes — compare the app database card which uses exact meta.size_after.";
    list.push(
      withNote(
        measurement({
          metricKey: "d1_storage_bytes",
          scope: "account",
          used: snapshot.d1.storage.accountBytes,
          quota: defQuota("d1_storage_bytes"),
          windowStart: w.storageSinceIso,
          windowEnd: snapshot.d1.storage.accountSampledAt ?? w.nowIso,
          windowLabel: "Latest periodic storage snapshot (3h lookback)",
          measurementNote: note,
          alertable: true,
          details: {
            sampledAt: snapshot.d1.storage.accountSampledAt,
            appGraphqlBytes: snapshot.d1.storage.appGraphqlBytes,
            laggingEstimate: true,
          },
        }),
        note,
      ),
    );
  }

  const appDbMeasurement = computeAppDbSizeMeasurement(
    liveAppDbBytes,
    snapshot.d1.storage.appGraphqlBytes,
    w.nowIso,
    appDbSizeSource,
  );
  if (appDbMeasurement) list.push(appDbMeasurement);

  const wt = snapshot.workers.today;
  const wNote =
    wt.sampleInterval > 1.0001
      ? `Workers analytics adaptive sampleInterval=${wt.sampleInterval.toFixed(2)}: sums are sampling-weighted estimates. CPU ms is per-invocation CPU (Free limit 10 ms/invocation, not a daily pool).`
      : "Workers invocation count today (UTC). CPU ms is per-invocation CPU (Free 10 ms limit, not a daily pool).";
  list.push(
    withNote(
      measurement({
        metricKey: "workers_requests_daily",
        scope: "account",
        used: wt.requests,
        quota: defQuota("workers_requests_daily"),
        windowStart: w.dayStartIso,
        windowEnd: w.nowIso,
        windowLabel: dayWindowLabel,
        measurementNote: wNote,
        alertable: true,
        details: {
          sampleInterval: wt.sampleInterval,
          appRequests: wt.app.requests,
          appErrors: wt.app.errors,
          avgCpuMs: wt.avgCpuMs,
          p50CpuMs: wt.p50CpuMs,
          p99CpuMs: wt.p99CpuMs,
          maxCpuMs: wt.maxCpuMs,
          avgSubrequests: wt.avgSubrequests,
          subrequests: wt.subrequests,
          exceededResources: wt.exceededResources,
          cronRequests: wt.cronRequests,
          errors: wt.errors,
        },
      }),
      wNote,
    ),
    withNote(
      measurement({
        metricKey: "workers_requests_daily",
        scope: "app",
        used: wt.app.requests,
        quota: defQuota("workers_requests_daily"),
        windowStart: w.dayStartIso,
        windowEnd: w.nowIso,
        windowLabel: dayWindowLabel,
        measurementNote: "App Worker script(s) requests today (UTC).",
        alertable: false,
        details: { avgCpuMs: wt.app.avgCpuMs, avgSubrequests: wt.app.avgSubrequests },
      }),
      "App Worker script(s) requests today (UTC).",
    ),
  );

  const gm = snapshot.r2.storage.gbMonth;
  if (gm.runRateGbMonth !== null) {
    const note = gm.formulaNote;
    list.push(
      withNote(
        measurement({
          metricKey: "r2_storage_gb_month",
          scope: "account",
          used: gm.runRateGbMonth,
          quota: defQuota("r2_storage_gb_month"),
          windowStart: w.monthStartIso,
          windowEnd: w.nowIso,
          windowLabel: `Calendar month observed daily-peak run-rate (${gm.observedDays} day(s) observed)`,
          measurementNote: note,
          alertable: true,
          details: {
            standardGb: snapshot.r2.storage.standardGb,
            standardBytes: snapshot.r2.storage.standardBytes,
            iaBytes: snapshot.r2.storage.iaBytes,
            accruedGbMonthSoFar: gm.accruedGbMonthSoFar,
            roundedRunRateGbMonth: gm.roundedRunRateGbMonth,
            roundedBillableRunRateGbMonth: gm.roundedBillableRunRateGbMonth,
            observedDays: gm.observedDays,
            latestSampledAt: snapshot.r2.storage.latestSampledAt,
            appStandardBytes: snapshot.r2.storage.appStandardBytes,
          },
        }),
        note,
      ),
    );
  }

  const r2c = snapshot.r2.cycle;
  list.push(
    withNote(
      measurement({
        metricKey: "r2_class_a_month",
        scope: "account",
        used: r2c.classA,
        quota: defQuota("r2_class_a_month"),
        windowStart: w.cycleStartIso,
        windowEnd: w.nowIso,
        windowLabel: cycleWindowLabel,
        measurementNote:
          "Counts only the 15 documented Class A verbs. Free Delete*/Abort verbs and unlisted telemetry verbs are excluded from Class A and reported separately. R2 free tier resets on the monthly billing cycle (set QUOTA_BILLING_CYCLE_DAY).",
        alertable: true,
        details: {
          calendarMonthClassA: snapshot.r2.calendarMonth.classA,
          appCycleClassA: snapshot.r2.appCycle.classA,
          standardClassA: r2c.standardClassA,
          iaClassA: r2c.iaClassA,
          freeOps: r2c.free,
          otherOps: r2c.other,
          unclassifiedVerbs: r2c.unclassifiedVerbs,
        },
      }),
      "Counts only the 15 documented Class A verbs. Monthly cycle window.",
    ),
    withNote(
      measurement({
        metricKey: "r2_class_b_month",
        scope: "account",
        used: r2c.classB,
        quota: defQuota("r2_class_b_month"),
        windowStart: w.cycleStartIso,
        windowEnd: w.nowIso,
        windowLabel: cycleWindowLabel,
        measurementNote:
          "Counts only the 8 documented Class B verbs. Monthly cycle window; round-up to whole millions applies before the 10M free tier.",
        alertable: true,
        details: {
          calendarMonthClassB: snapshot.r2.calendarMonth.classB,
          appCycleClassB: snapshot.r2.appCycle.classB,
          standardClassB: r2c.standardClassB,
          iaClassB: r2c.iaClassB,
        },
      }),
      "Counts only the 8 documented Class B verbs. Monthly cycle window.",
    ),
    withNote(
      measurement({
        metricKey: "r2_class_a_month",
        scope: "app",
        used: snapshot.r2.appCycle.classA,
        quota: defQuota("r2_class_a_month"),
        windowStart: w.cycleStartIso,
        windowEnd: w.nowIso,
        windowLabel: cycleWindowLabel,
        measurementNote: "App R2 buckets only (Class A verbs).",
        alertable: false,
        details: {},
      }),
      "App R2 buckets only (Class A verbs).",
    ),
    withNote(
      measurement({
        metricKey: "r2_class_b_month",
        scope: "app",
        used: snapshot.r2.appCycle.classB,
        quota: defQuota("r2_class_b_month"),
        windowStart: w.cycleStartIso,
        windowEnd: w.nowIso,
        windowLabel: cycleWindowLabel,
        measurementNote: "App R2 buckets only (Class B verbs).",
        alertable: false,
        details: {},
      }),
      "App R2 buckets only (Class B verbs).",
    ),
  );

  if (snapshot.r2.storage.standardBytes !== null) {
    const note =
      "Current Standard payload + metadata bytes across all account buckets (point-in-time, not GB-month average). Reference 10 GB = 10^10 bytes.";
    list.push(
      withNote(
        measurement({
          metricKey: "r2_storage_bytes",
          scope: "account",
          used: snapshot.r2.storage.standardBytes,
          quota: 10 * GB_BYTES,
          windowStart: w.storageSinceIso,
          windowEnd: snapshot.r2.storage.latestSampledAt ?? w.nowIso,
          windowLabel: "Latest R2 storage snapshot (3h lookback)",
          measurementNote: note,
          alertable: false,
          details: { objectCount: snapshot.r2.storage.objectCount },
        }),
        note,
      ),
    );
  }

  // Opt-in Workers errors metric (history always persisted; alerts only when enabled).
  list.push(
    withNote(
      measurement({
        metricKey: "workers_errors_daily",
        scope: "account",
        used: wt.errors,
        quota: defQuota("workers_errors_daily"),
        windowStart: w.dayStartIso,
        windowEnd: w.nowIso,
        windowLabel: dayWindowLabel,
        measurementNote:
          "Operational error count (not a Free-plan quota). Alert threshold is disabled by default; enable it on this page to activate alerts.",
        alertable: true,
        details: {
          exceededResources: wt.exceededResources,
          errorRatePct: wt.requests > 0 ? (wt.errors / wt.requests) * 100 : 0,
          appErrors: wt.app.errors,
        },
      }),
      "Operational error count (not a billable quota); alert opt-in.",
    ),
  );

  return list;
}

function defQuota(key: string): number {
  return getQuotaMetricDef(key)?.freeQuota ?? 1;
}

/**
 * Builds the `d1_app_db_size_bytes` measurement on its own so `runQuotaChecks`
 * can STILL evaluate and alert on exact live DB size even when the Cloudflare
 * Analytics token is not configured or GraphQL fails.
 */
export function computeAppDbSizeMeasurement(
  liveAppDbBytes: number | null,
  graphqlBytes: number | null,
  nowIso: string,
  source: string,
): ComputedMeasurement | null {
  const appDbBytes = liveAppDbBytes !== null ? liveAppDbBytes : graphqlBytes;
  if (appDbBytes === null) return null;
  const exact = liveAppDbBytes !== null;
  const note = exact
    ? "Exact live SQLite database size from D1 response meta.size_after — 0 extra SQL queries, zero analytics lag."
    : "Approximate size from d1StorageAdaptiveGroups (lagging) because meta.size_after was unavailable on this binding.";
  return withNote(
    measurement({
      metricKey: "d1_app_db_size_bytes",
      scope: "app",
      used: appDbBytes,
      quota: defQuota("d1_app_db_size_bytes"),
      windowStart: nowIso,
      windowEnd: nowIso,
      windowLabel: exact ? "Live size at read time" : "Periodic storage estimate",
      measurementNote: note,
      alertable: true,
      details: {
        source,
        exact,
        accountStorageQuotaNote: "500 MB per-database Free cap (Paid: 10 GB).",
      },
    }),
    note,
  );
}

/** Shared D1 upsert for the singleton `quota_sync_state` row (id = 1). */
export const UPSERT_SYNC_STATE_SQL = `INSERT INTO quota_sync_state
  (id, last_attempt_at, last_success_at, data_as_of, window_start, window_end, source, status, error_message, details_json)
VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
ON CONFLICT(id) DO UPDATE SET
  last_attempt_at = excluded.last_attempt_at,
  last_success_at = excluded.last_success_at,
  data_as_of = excluded.data_as_of,
  window_start = excluded.window_start,
  window_end = excluded.window_end,
  source = excluded.source,
  status = excluded.status,
  error_message = excluded.error_message,
  details_json = excluded.details_json`;

export const UPSERT_DAILY_METRIC_SQL = `INSERT INTO quota_daily_metrics
  (period_key, metric_key, scope, used, peak_used, quota, unit, window_start, window_end, details_json, updated_at)
VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
ON CONFLICT (period_key, metric_key, scope) DO UPDATE SET
  used = excluded.used,
  peak_used = MAX(quota_daily_metrics.peak_used, excluded.peak_used),
  quota = excluded.quota,
  unit = excluded.unit,
  window_start = excluded.window_start,
  window_end = excluded.window_end,
  details_json = excluded.details_json,
  updated_at = excluded.updated_at`;

export function buildDailyMetricStatement(
  db: D1DatabaseLike,
  periodKey: string,
  m: QuotaMetricMeasurement,
  nowIso: string,
) {
  return bindStmt(db, UPSERT_DAILY_METRIC_SQL, [
    periodKey,
    m.metricKey,
    m.scope,
    m.used,
    m.quota,
    m.unit,
    m.windowStart,
    m.windowEnd,
    JSON.stringify(m.details).slice(0, 2000),
    nowIso,
  ]);
}

interface StoredEnvelope {
  snapshot: AnalyticsSnapshot | null;
  trigger: string | null;
  cronExpression: string | null;
  graphqlNodes: number;
  appDbSizeSource: string | null;
  appDbSizeMeasuredAt: string | null;
  warnings: string[];
}

export function parseSyncEnvelope(
  raw: string | null | undefined,
): StoredEnvelope {
  const obj = safeJsonObject(raw);
  const isSnapshot = (v: unknown): v is AnalyticsSnapshot =>
    Boolean(
      v &&
        typeof v === "object" &&
        (v as Record<string, unknown>).ok === true &&
        (v as Record<string, unknown>).d1 &&
        (v as Record<string, unknown>).windows,
    );

  if (isSnapshot(obj)) {
    return {
      snapshot: obj,
      trigger: null,
      cronExpression: null,
      graphqlNodes: 16,
      appDbSizeSource: null,
      appDbSizeMeasuredAt: null,
      warnings: Array.isArray(obj.warnings) ? obj.warnings : [],
    };
  }
  const inner = isSnapshot(obj.snapshot) ? obj.snapshot : null;
  return {
    snapshot: inner,
    trigger: typeof obj.trigger === "string" ? obj.trigger : null,
    cronExpression:
      typeof obj.cronExpression === "string" ? obj.cronExpression : null,
    graphqlNodes: toNum(obj.graphqlNodes, 16),
    appDbSizeSource:
      typeof obj.appDbSizeSource === "string" ? obj.appDbSizeSource : null,
    appDbSizeMeasuredAt:
      typeof obj.appDbSizeMeasuredAt === "string" ? obj.appDbSizeMeasuredAt : null,
    warnings: Array.isArray(obj.warnings)
      ? obj.warnings.filter((w): w is string => typeof w === "string")
      : inner && Array.isArray(inner.warnings)
        ? inner.warnings
        : [],
  };
}

function emptyUsageSnapshot(
  nowIso: string,
  overrides: Partial<UsageSnapshot>,
): UsageSnapshot {
  const cards: QuotaMetricCard[] = QUOTA_METRICS.map((def) => {
    const t = defaultThresholdsForMetric(def, undefined);
    const view = rowToThreshold(undefined, {
      ...t,
      enabled: def.defaultEnabled,
    });
    return {
      def,
      scope: def.scope,
      used: null,
      quota: def.freeQuota,
      remaining: null,
      usagePct: null,
      warningStatus: "unknown",
      enabled: def.alertable && def.defaultEnabled,
      thresholds: def.alertable ? view : null,
      windowStart: null,
      windowEnd: null,
      windowLabel: def.freeWindowLabel,
      measurementNote: def.description,
      sourceLabel: "No data yet",
      details: {},
      history: [],
    };
  });
  return {
    ok: true,
    monitoringAvailable: false,
    d1Bound: false,
    schemaMissing: false,
    unavailableReason: null,
    generatedAt: nowIso,
    sync: {
      status: "never_run",
      lastAttemptAt: null,
      lastSuccessAt: null,
      dataAsOf: null,
      windowStart: null,
      windowEnd: null,
      errorMessage: null,
      source: "cloudflare-graphql",
      lastTrigger: null,
      cronExpression: null,
      graphqlNodesPerSync: 16,
      warnings: [],
      appDbSizeSource: null,
      appDbSizeMeasuredAt: null,
    },
    analyticsConfigured: false,
    appDbSizeBytes: null,
    cards,
    d1ExactDailyTrend: [],
    workersDailyTrend: [],
    r2DailyTrend: [],
    details: null,
    unresolvedAlerts: [],
    counts: { unresolved: 0, active: 0, acknowledged: 0, resolved: 0 },
    warningSummary: {
      info: 0,
      warning: 0,
      critical: 0,
      exceededResourcesToday: null,
    },
    ...overrides,
  };
}

export interface UsageSnapshotOptions extends QuotaDbOptions {
  includeAppDbLiveSize?: boolean;
}

export async function getUsageSnapshot(
  opts?: UsageSnapshotOptions,
): Promise<UsageSnapshot> {
  const { nowIso } = resolveNow(opts);
  const env = opts?.env ?? null;
  const analyticsConfigured = resolveAnalyticsConfig(env).configured;
  const db = opts?.db ?? getD1Binding(opts?.env ?? null);

  if (!db) {
    return emptyUsageSnapshot(nowIso, {
      monitoringAvailable: false,
      d1Bound: false,
      analyticsConfigured,
      unavailableReason:
        "D1 binding 'DB' is not available in this runtime. Quota monitoring and its D1 tables run on Cloudflare Workers with DATABASE_DRIVER=d1 (not on Vercel/Neon).",
    });
  }

  let stateRow: QuotaSyncStateRow | undefined;
  let liveAppDbBytes: number | null = null;
  try {
    const res = await bindStmt(
      db,
      `SELECT ${QUOTA_SYNC_STATE_SELECT_COLUMNS} FROM quota_sync_state WHERE id = 1`,
      [],
    ).all<QuotaSyncStateRow>();
    stateRow = res.results?.[0];
    const sizeAfter = res.meta?.size_after;
    if (typeof sizeAfter === "number" && Number.isFinite(sizeAfter) && sizeAfter > 0) {
      liveAppDbBytes = sizeAfter;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    const missing = isMissingTableError(msg);
    return emptyUsageSnapshot(nowIso, {
      monitoringAvailable: !missing,
      d1Bound: true,
      schemaMissing: missing,
      analyticsConfigured,
      unavailableReason: missing
        ? "Monitoring tables are not present in this D1 database yet. Apply database/migrations/0002_monitoring_and_cache.sql via wrangler d1 migrations apply."
        : "Could not read monitoring state from D1.",
    });
  }

  const today = nowIso.slice(0, 10);
  const historyStart = new Date(
    Date.parse(`${today}T00:00:00.000Z`) - 30 * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);

  const [thresholdRes, dailyRes, unresolvedRes, countsRes] = await Promise.all([
    bindStmt(
      db,
      "SELECT metric_key, t50, t70, t85, t95, t100, enabled, updated_by, updated_at FROM quota_thresholds",
      [],
    )
      .all<QuotaThresholdRow>()
      .catch(() => ({ results: [] as QuotaThresholdRow[], meta: {} })),
    bindStmt(
      db,
      "SELECT metric_key, scope, period_key, used, peak_used, quota FROM quota_daily_metrics WHERE period_key >= ?1 AND period_key <= ?2 ORDER BY period_key ASC",
      [historyStart, today],
    )
      .all<{
        metric_key: string;
        scope: string;
        period_key: string;
        used: unknown;
        peak_used: unknown;
        quota: unknown;
      }>()
      .catch(() => ({ results: [] as Array<Record<string, never>>, meta: {} })),
    bindStmt(
      db,
      `SELECT ${QUOTA_ALERT_SELECT_COLUMNS} FROM quota_alerts WHERE resolution_status = 'unresolved' ORDER BY created_at DESC LIMIT 10`,
      [],
    )
      .all<QuotaAlertRow>()
      .catch(() => ({ results: [] as QuotaAlertRow[], meta: {} })),
    bindStmt(
      db,
      "SELECT resolution_status, status, COUNT(*) AS c FROM quota_alerts GROUP BY resolution_status, status",
      [],
    )
      .all<{ resolution_status: string; status: string; c: unknown }>()
      .catch(() => ({
        results: [] as Array<{ resolution_status: string; status: string; c: unknown }>,
        meta: {},
      })),
  ]);

  const thresholdRows = new Map<string, QuotaThresholdRow>();
  for (const r of thresholdRes.results ?? []) {
    thresholdRows.set(r.metric_key, r);
  }

  interface DailyRowLite {
    metric_key: string;
    scope: string;
    period_key: string;
    used: unknown;
    peak_used: unknown;
    quota: unknown;
  }
  const historyMap = new Map<string, QuotaDailyHistoryPoint[]>();
  const todayPersisted = new Map<string, { used: number; quota: number }>();
  for (const raw of dailyRes.results as unknown as DailyRowLite[]) {
    const used = toNum(raw.used, 0);
    const quota = toNum(raw.quota, 0);
    const key = `${raw.metric_key}:${raw.scope}`;
    const list = historyMap.get(key) ?? [];
    list.push({
      date: raw.period_key,
      used,
      peakUsed: toNum(raw.peak_used, used),
      quota,
      usagePct: quota > 0 ? (used / quota) * 100 : 0,
    });
    historyMap.set(key, list);
    if (raw.period_key === today) {
      todayPersisted.set(key, { used, quota });
    }
  }

  const envelope = parseSyncEnvelope(stateRow?.details_json);
  const snapshot = envelope.snapshot;
  const computed =
    snapshot && snapshot.windows
      ? computeMetricMeasurements(
          snapshot,
          liveAppDbBytes,
          snapshot.windows,
          liveAppDbBytes !== null
            ? "d1_meta.size_after"
            : (envelope.appDbSizeSource ?? "graphql"),
        )
      : [];

  const computedMap = new Map<string, ComputedMeasurement>();
  for (const c of computed) computedMap.set(`${c.metricKey}:${c.scope}`, c);

  const cards: QuotaMetricCard[] = QUOTA_METRICS.map((def) => {
    const scope = def.scope;
    const key = `${def.key}:${scope}`;
    const comp = computedMap.get(key);
    const persisted = todayPersisted.get(key);
    const isLiveAppDb = def.key === "d1_app_db_size_bytes" && liveAppDbBytes !== null;
    const used = isLiveAppDb
      ? liveAppDbBytes
      : comp
        ? comp.used
        : persisted
          ? persisted.used
          : null;
    const quota = def.freeQuota;
    const usagePct =
      used !== null && quota > 0 ? (used / quota) * 100 : null;

    let windowStart: string | null = null;
    let windowEnd: string | null = null;
    let windowLabel = def.freeWindowLabel;
    let measurementNote = def.description;
    let sourceLabel = "No measurement yet";
    let details: Record<string, unknown> = {};

    if (isLiveAppDb) {
      windowStart = nowIso;
      windowEnd = nowIso;
      windowLabel = "Live size at page load (this exact D1 database)";
      measurementNote =
        "Exact live SQLite database size from D1 response meta.size_after on this page read — 0 extra SQL queries, zero analytics lag. Reflects THIS database (the one serving this Worker).";
      sourceLabel = "Live meta.size_after (this page load)";
      details = { source: "d1_meta.size_after", exact: true };
    } else if (comp) {
      windowStart = comp.windowStart;
      windowEnd = comp.windowEnd;
      windowLabel = comp.windowLabel;
      measurementNote = comp.measurementNote;
      details = comp.details;
      sourceLabel = snapshot
        ? `Last successful sync (${snapshot.fetchedAt})`
        : "Persisted measurement";
    } else if (persisted) {
      sourceLabel = `Persisted UTC day ${today} (last measurement)`;
      measurementNote = `${def.description} Showing latest persisted value for today (no fresh GraphQL reading this sync).`;
    }

    const thresholdView = def.alertable
      ? (thresholdRows.has(def.key)
          ? rowToThreshold(thresholdRows.get(def.key))
          : rowToThreshold(undefined, defaultThresholdsForMetric(def, undefined)))
      : null;

    return {
      def,
      scope,
      used,
      quota,
      remaining: used !== null ? quota - used : null,
      usagePct,
      warningStatus: warningStatusForPct(usagePct),
      enabled: def.alertable ? (thresholdView?.enabled ?? def.defaultEnabled) : false,
      thresholds: def.alertable ? thresholdView : null,
      windowStart,
      windowEnd,
      windowLabel,
      measurementNote,
      sourceLabel,
      details,
      history: historyMap.get(key) ?? [],
    };
  });

  const counts = { unresolved: 0, active: 0, acknowledged: 0, resolved: 0 };
  for (const r of countsRes.results ?? []) {
    const n = toNum(r.c, 0);
    if (r.resolution_status === "unresolved") counts.unresolved += n;
    if (r.status === "active") counts.active += n;
    else if (r.status === "acknowledged") counts.acknowledged += n;
    else if (r.status === "resolved" || r.resolution_status === "resolved") {
      counts.resolved += n;
    }
  }

  let info = 0;
  let warning = 0;
  let critical = 0;
  for (const card of cards) {
    if (card.warningStatus === "critical") critical += 1;
    else if (card.warningStatus === "warning") warning += 1;
    else if (card.warningStatus === "info") info += 1;
  }

  const exceededRaw = detailsNum(snapshot, "exceededResources");
  const status: QuotaSyncStatus =
    stateRow?.status === "ok" ||
    stateRow?.status === "error" ||
    stateRow?.status === "not_configured"
      ? stateRow.status
      : "never_run";

  return {
    ok: true,
    monitoringAvailable: true,
    d1Bound: true,
    schemaMissing: false,
    unavailableReason: null,
    generatedAt: nowIso,
    sync: {
      status,
      lastAttemptAt: stateRow?.last_attempt_at ?? null,
      lastSuccessAt: stateRow?.last_success_at ?? null,
      dataAsOf: stateRow?.data_as_of ?? null,
      windowStart: stateRow?.window_start ?? null,
      windowEnd: stateRow?.window_end ?? null,
      errorMessage: stateRow?.error_message ?? null,
      source: stateRow?.source ?? "cloudflare-graphql",
      lastTrigger: envelope.trigger,
      cronExpression: envelope.cronExpression,
      graphqlNodesPerSync: envelope.graphqlNodes,
      warnings: envelope.warnings,
      appDbSizeSource: liveAppDbBytes !== null ? "d1_meta.size_after" : envelope.appDbSizeSource,
      appDbSizeMeasuredAt: nowIso,
    },
    analyticsConfigured,
    appDbSizeBytes: liveAppDbBytes,
    cards,
    d1ExactDailyTrend: snapshot?.d1?.dailyTrend ?? [],
    workersDailyTrend: snapshot?.workers?.dailyTrend ?? [],
    r2DailyTrend: snapshot?.r2?.dailyTrend ?? [],
    details: snapshot,
    unresolvedAlerts: (unresolvedRes.results ?? []).map((r) => rowToAlert(r)),
    counts,
    warningSummary: {
      info,
      warning,
      critical,
      exceededResourcesToday: exceededRaw,
    },
  };
}

function detailsNum(
  snapshot: AnalyticsSnapshot | null,
  field: "exceededResources",
): number | null {
  if (!snapshot) return null;
  const v = snapshot.workers?.today?.[field];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export { QUOTA_METRICS };
