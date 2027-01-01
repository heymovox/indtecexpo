/**
 * Cloudflare quota monitoring entry point — used by BOTH:
 *   - `worker.ts` `scheduled` cron handler (`runQuotaChecks(env, ...)`), and
 *   - `/admin/system-usage`, `/admin/system-alerts` pages and `/api/admin/*` routes.
 *
 * Hard rules:
 *  - NEVER imports `server-only`, `next/*`, `node:*`, `./db`, `./email` or the
 *    Resend SDK — safe inside OpenNext Cron `scheduled` where AsyncLocalStorage
 *    and initial `process.env` are absent.
 *  - Reads secrets `env.X` first, `process.env.X` only as fallback.
 *  - Never throws out of `runQuotaChecks` — errors are recorded in
 *    `quota_sync_state` (`status='error'`) and returned as `{ ok: false, ... }`.
 *  - Never treats missing telemetry as zero (metrics with missing samples are
 *    skipped, never auto-recovered).
 *  - Writes all daily metrics, threshold seeds, sync state and alert/event
 *    transitions in ONE `db.batch()` per sync (falls back to sequential `.run()`
 *    on shims without `batch`).
 */

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  RuntimeEnv,
} from "./d1";
import { getD1Binding } from "./d1";
import {
  NODE_LIMITS,
  fetchCloudflareQuotaSnapshot,
  sanitizeUpstreamMessage,
  type AnalyticsSnapshot,
} from "./cloudflare-analytics";
import {
  RETRIGGER_WINDOW_MS,
  alertableMetricDefs,
  defaultThresholdsForMetric,
} from "./quota-catalog";
import {
  QUOTA_ALERT_SELECT_COLUMNS,
  QUOTA_SYNC_STATE_SELECT_COLUMNS,
  cleanText,
  makeId,
  type QuotaAlertRow,
  type QuotaSyncStateRow,
  type RunQuotaChecksResult,
} from "./quota-types";
import { bindStmt, executeStatements } from "./quota-sql";
import {
  buildDecisionStatements,
  effectiveThresholdsFor,
  evaluateAlertTransition,
  readThresholdsMap,
  resolveMonitorDb,
  resolveNow,
  type AlertTransitionInput,
  type QuotaDbOptions,
} from "./quota-alerts";
import {
  UPSERT_SYNC_STATE_SQL,
  buildDailyMetricStatement,
  computeAppDbSizeMeasurement,
  computeMetricMeasurements,
  type ComputedMeasurement,
} from "./quota-snapshot";
import {
  deliverQuotaNotifications,
  recordDeliveryOutcomes,
  type QuotaNotificationItem,
} from "./quota-delivery";

/** Minimum interval between non-forced checks (protects D1/GraphQL from bursts). */
export const MIN_CHECK_INTERVAL_MS = 60_000;

export interface RunQuotaChecksOptions {
  force?: boolean;
  trigger?: "cron" | "manual" | "test";
  cronExpression?: string;
  db?: D1DatabaseLike | null;
  now?: Date | string;
}

function zeroResult(
  checkedAt: string,
  partial: Partial<RunQuotaChecksResult>,
): RunQuotaChecksResult {
  return {
    ok: false,
    checkedAt,
    alertsTriggered: 0,
    alertsEscalated: 0,
    alertsRecovered: 0,
    alertsUpdated: 0,
    notificationsSent: 0,
    ...partial,
  };
}

function syncStateErrorMessage(raw: string | null | undefined): string {
  return sanitizeUpstreamMessage(raw ?? "Unknown sync error", 400);
}

function buildThresholdSeedStatements(
  db: D1DatabaseLike,
  existingKeys: Set<string>,
  nowIso: string,
) {
  const stmts = [];
  for (const def of alertableMetricDefs()) {
    if (existingKeys.has(def.key)) continue;
    const t = defaultThresholdsForMetric(def, nowIso);
    stmts.push(
      bindStmt(
        db,
        `INSERT OR IGNORE INTO quota_thresholds (metric_key, t50, t70, t85, t95, t100, enabled, updated_by, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8)`,
        [
          def.key,
          t.t50,
          t.t70,
          t.t85,
          t.t95,
          t.t100,
          t.enabled ? 1 : 0,
          nowIso,
        ],
      ),
    );
  }
  return stmts;
}

/** Shallow bounds on embedded lists so `details_json` stays tiny (< ~40 KB). */
function boundedSnapshotForStorage(s: AnalyticsSnapshot): AnalyticsSnapshot {
  const capVerb = (r: AnalyticsSnapshot["r2"]["cycle"]) => ({
    ...r,
    byVerb: r.byVerb.slice(0, 40),
  });
  return {
    ...s,
    d1: { ...s.d1, byDatabase: s.d1.byDatabase.slice(0, 20) },
    workers: { ...s.workers, scripts: s.workers.scripts.slice(0, 30) },
    r2: {
      ...s.r2,
      cycle: capVerb(s.r2.cycle),
      calendarMonth: capVerb(s.r2.calendarMonth),
      appCycle: capVerb(s.r2.appCycle),
      appCalendarMonth: capVerb(s.r2.appCalendarMonth),
      storage: {
        ...s.r2.storage,
        buckets: s.r2.storage.buckets.slice(0, 50),
      },
    },
  };
}

export async function runQuotaChecks(
  envOrNull?: RuntimeEnv | Record<string, unknown> | null,
  options: RunQuotaChecksOptions = {},
): Promise<RunQuotaChecksResult> {
  const { nowIso, nowMs } = resolveNow({ now: options.now });
  const env = (envOrNull ?? null) as RuntimeEnv | null;
  const db = options.db ?? getD1Binding(env);

  if (!db) {
    return zeroResult(nowIso, {
      reason: "d1_not_bound",
      message: "D1 binding 'DB' is not available in this runtime.",
    });
  }

  try {
    // (1) Read sync state (1 row) — meta.size_after gives exact live DB size.
    let stateRow: QuotaSyncStateRow | undefined;
    let liveSizeAfter: number | null = null;
    try {
      const res = await bindStmt(
        db,
        `SELECT ${QUOTA_SYNC_STATE_SELECT_COLUMNS} FROM quota_sync_state WHERE id = 1`,
        [],
      ).all<QuotaSyncStateRow>();
      stateRow = res.results?.[0];
      const s = res.meta?.size_after;
      if (typeof s === "number" && Number.isFinite(s) && s > 0) {
        liveSizeAfter = s;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      return zeroResult(nowIso, {
        reason: "d1_write_failed",
        status: "never_run",
        message: /no such table/i.test(msg)
          ? "Monitoring tables are missing in D1. Apply migrations 0001_init.sql and 0002_monitoring_and_cache.sql."
          : `Failed to read monitoring state: ${msg.slice(0, 200)}`,
      });
    }

    // TTL guard for non-forced runs (cron always passes force:false; 15-min cron >> 60s TTL).
    if (!options.force && stateRow?.last_attempt_at) {
      const lastMs = Date.parse(stateRow.last_attempt_at);
      if (Number.isFinite(lastMs) && nowMs - lastMs < MIN_CHECK_INTERVAL_MS) {
        return zeroResult(nowIso, {
          ok: true,
          skipped: true,
          reason: "ttl_not_elapsed",
          status: (stateRow.status as RunQuotaChecksResult["status"]) ?? "ok",
          message: "Skipped — previous quota check ran less than 60 seconds ago.",
        });
      }
    }

    // (2) Read thresholds; prepare INSERT OR IGNORE seeds for missing defaults.
    const thresholdsMap = await readThresholdsMap(db).catch(() => new Map());
    const seedStatements = buildThresholdSeedStatements(
      db,
      new Set(thresholdsMap.keys()),
      nowIso,
    );

    const defByKey = new Map(alertableMetricDefs().map((d) => [d.key, d]));
    const todayKey = nowIso.slice(0, 10);
    const sinceIso = new Date(nowMs - RETRIGGER_WINDOW_MS).toISOString();

    const readRelevantAlerts = async (
      onlyMetricKey?: string,
    ): Promise<QuotaAlertRow[]> => {
      const where = onlyMetricKey
        ? `metric_key = ?1 AND (resolution_status = 'unresolved' OR (resolution_status = 'resolved' AND resolved_at >= ?2))`
        : `(resolution_status = 'unresolved' OR (resolution_status = 'resolved' AND resolved_at >= ?1))`;
      const params = onlyMetricKey ? [onlyMetricKey, sinceIso] : [sinceIso];
      const alertRes = await bindStmt(
        db,
        `SELECT ${QUOTA_ALERT_SELECT_COLUMNS} FROM quota_alerts
         WHERE ${where} ORDER BY created_at DESC LIMIT 500`,
        params,
      ).all<QuotaAlertRow>();
      return alertRes.results ?? [];
    };

    const buildAlertPlan = (
      measurements: ComputedMeasurement[],
      alertRows: QuotaAlertRow[],
      baseStatements: D1PreparedStatementLike[],
    ) => {
      const statements = [...baseStatements];
      for (const m of measurements) {
        statements.push(buildDailyMetricStatement(db, todayKey, m, nowIso));
      }

      const unresolvedByDedupe = new Map<string, QuotaAlertRow>();
      const lastResolvedByDedupe = new Map<string, number>();
      for (const row of alertRows) {
        if (row.resolution_status === "unresolved") {
          if (!unresolvedByDedupe.has(row.dedupe_key)) {
            unresolvedByDedupe.set(row.dedupe_key, row);
          }
        } else if (row.resolved_at) {
          const t = Date.parse(row.resolved_at);
          if (Number.isFinite(t)) {
            const prev = lastResolvedByDedupe.get(row.dedupe_key) ?? 0;
            if (t > prev) lastResolvedByDedupe.set(row.dedupe_key, t);
          }
        }
      }

      let alertsTriggered = 0;
      let alertsEscalated = 0;
      let alertsRecovered = 0;
      let alertsUpdated = 0;
      const pendingNotifications: QuotaNotificationItem[] = [];
      const notificationAlertIds: string[] = [];

      for (const m of measurements) {
        if (!m.alertable) continue;
        const def = defByKey.get(m.metricKey);
        if (!def) continue;
        const thresholds = effectiveThresholdsFor(thresholdsMap, def);
        const input: AlertTransitionInput = {
          metricKey: m.metricKey,
          scope: m.scope,
          alertType: def.alertType,
          service: def.service,
          shortLabel: def.shortLabel,
          unit: m.unit,
          used: m.used,
          quota: m.quota,
          windowStart: m.windowStart,
          windowEnd: m.windowEnd,
          windowLabel: m.windowLabel,
          measurementNote: m.measurementNote,
          thresholds,
          existingUnresolved:
            unresolvedByDedupe.get(`${m.metricKey}:${m.scope}`) ?? null,
          lastResolvedAtMs:
            lastResolvedByDedupe.get(`${m.metricKey}:${m.scope}`) ?? null,
          nowIso,
        };
        const decision = evaluateAlertTransition(input);
        if (decision.action === "none") continue;

        const built = buildDecisionStatements(db, input, decision);
        statements.push(...built.statements);

        if (decision.action === "insert") alertsTriggered += 1;
        else if (decision.action === "escalate") alertsEscalated += 1;
        else if (decision.action === "recover") alertsRecovered += 1;
        else alertsUpdated += 1;

        if (built.notification && decision.notify) {
          pendingNotifications.push(built.notification);
          if (built.alertId) notificationAlertIds.push(built.alertId);
        }
      }

      return {
        statements,
        alertsTriggered,
        alertsEscalated,
        alertsRecovered,
        alertsUpdated,
        pendingNotifications,
        notificationAlertIds,
      };
    };

    const commitPlan = async (
      plan: ReturnType<typeof buildAlertPlan>,
      statusLabel: string,
    ): Promise<RunQuotaChecksResult> => {
      // ONE atomic db.batch() for everything. Nothing notified until commit succeeds.
      const written = await executeStatements(db, plan.statements);
      if (!written.ok) {
        const cleanError = syncStateErrorMessage(written.error);
        try {
          await bindStmt(
            db,
            "UPDATE quota_sync_state SET last_attempt_at = ?1, status = 'error', error_message = ?2 WHERE id = 1",
            [nowIso, cleanError],
          ).run?.();
        } catch {
          /* best-effort status update */
        }
        return zeroResult(nowIso, {
          reason: "d1_write_failed",
          status: "error",
          message: written.usedBatch
            ? `D1 batch write failed (atomic batch rolled back, no partial commits): ${cleanError}`
            : `D1 sequential write failed (binding has no batch()): ${cleanError}`,
        });
      }

      let notificationsSent = 0;
      if (plan.pendingNotifications.length > 0) {
        const summary = await deliverQuotaNotifications({
          env,
          db,
          items: plan.pendingNotifications,
          nowIso,
        });
        await recordDeliveryOutcomes(
          db,
          summary,
          Array.from(new Set(plan.notificationAlertIds)),
          `sync transitions (${plan.pendingNotifications.map((n) => n.kind).join(", ")})`,
        );
        notificationsSent =
          (summary.email.ok ? 1 : 0) + (summary.webhook.ok ? 1 : 0);
      }

      return {
        ok: true,
        checkedAt: nowIso,
        status: statusLabel === "ok" ? "ok" : "not_configured",
        alertsTriggered: plan.alertsTriggered,
        alertsEscalated: plan.alertsEscalated,
        alertsRecovered: plan.alertsRecovered,
        alertsUpdated: plan.alertsUpdated,
        notificationsSent,
        message:
          plan.pendingNotifications.length > 0
            ? `Quota check (${statusLabel}) complete. ${plan.pendingNotifications.length} alert transition(s); ${notificationsSent} external channel(s) delivered.`
            : `Quota check (${statusLabel}) complete. No new threshold transitions.`,
      };
    };

    // (3) Fetch Cloudflare GraphQL snapshot (1 fetch subrequest when configured).
    const fetched = await fetchCloudflareQuotaSnapshot(env, { now: nowIso });

    if (!fetched.configured) {
      // Analytics token missing -> still evaluate exact live app DB size alerts
      // from meta.size_after so 500 MB per-DB cap protection never goes blind.
      const cleanReason = sanitizeUpstreamMessage(fetched.reason, 300);
      const appDbOnly = computeAppDbSizeMeasurement(
        liveSizeAfter,
        null,
        nowIso,
        "d1_meta.size_after",
      );
      const measurements = appDbOnly ? [appDbOnly] : [];
      const rows = appDbOnly ? await readRelevantAlerts("d1_app_db_size_bytes") : [];
      const syncStmt = bindStmt(db, UPSERT_SYNC_STATE_SQL, [
        nowIso,
        stateRow?.last_success_at ?? null,
        stateRow?.data_as_of ?? null,
        stateRow?.window_start ?? null,
        stateRow?.window_end ?? null,
        "cloudflare-graphql+d1-meta",
        "not_configured",
        cleanReason,
        stateRow?.details_json ?? "{}",
      ]);
      const plan = buildAlertPlan(measurements, rows, [
        syncStmt,
        ...seedStatements,
      ]);
      const res = await commitPlan(plan, "not_configured");
      if (!res.ok) return res;
      return {
        ...res,
        ok: false,
        reason: "not_configured",
        status: "not_configured",
        message: `${fetched.reason} App DB size alert checks still ran from live meta.size_after.`,
      };
    }

    if (!fetched.ok) {
      const cleanError = syncStateErrorMessage(fetched.error);
      await executeStatements(db, [
        bindStmt(db, UPSERT_SYNC_STATE_SQL, [
          nowIso,
          stateRow?.last_success_at ?? null,
          stateRow?.data_as_of ?? null,
          stateRow?.window_start ?? null,
          stateRow?.window_end ?? null,
          "cloudflare-graphql",
          "error",
          cleanError,
          // Keep last-known-good snapshot so the UI shows last data + stale error
          // banner instead of blank zeros; alerts are NEVER auto-recovered on error.
          stateRow?.details_json ?? "{}",
        ]),
        ...seedStatements,
      ]);
      return zeroResult(nowIso, {
        reason: "graphql_error",
        status: "error",
        message: cleanError,
      });
    }

    const snapshot = fetched.snapshot;
    const windows = snapshot.windows;
    const appDbSizeSource =
      liveSizeAfter !== null
        ? "d1_meta.size_after"
        : snapshot.d1.storage.appGraphqlBytes !== null
          ? "graphql_d1_storage_estimate_lagging"
          : "unavailable";

    const measurements = computeMetricMeasurements(
      snapshot,
      liveSizeAfter,
      windows,
      appDbSizeSource,
    );

    // Persist compact snapshot + metadata on the singleton sync row.
    const envelope = {
      version: 1,
      trigger: options.trigger ?? "manual",
      cronExpression: options.cronExpression ?? null,
      graphqlNodes: Object.keys(NODE_LIMITS).length,
      verbListCap: 40,
      appDbSizeSource,
      appDbSizeMeasuredAt: nowIso,
      warnings: snapshot.warnings,
      snapshot: boundedSnapshotForStorage(snapshot),
    };
    const envelopeJson = JSON.stringify(envelope);

    const alertRows = await readRelevantAlerts();
    const syncStmt = bindStmt(db, UPSERT_SYNC_STATE_SQL, [
      nowIso,
      nowIso,
      windows.windowEndIso,
      windows.windowStartIso,
      windows.windowEndIso,
      "cloudflare-graphql",
      "ok",
      null,
      envelopeJson,
    ]);
    const plan = buildAlertPlan(measurements, alertRows, [
      syncStmt,
      ...seedStatements,
    ]);
    return commitPlan(plan, "ok");
  } catch (err) {
    const message = sanitizeUpstreamMessage(
      err instanceof Error ? err.message : "Unexpected quota check error",
    );
    // Best-effort error state write; never throw into Cron.
    try {
      if (db) {
        await bindStmt(
          db,
          "UPDATE quota_sync_state SET last_attempt_at = ?1, status = 'error', error_message = ?2 WHERE id = 1",
          [nowIso, message],
        ).run?.();
      }
    } catch {
      /* swallow */
    }
    return zeroResult(nowIso, {
      reason: "exception",
      status: "error",
      message,
    });
  }
}

/* ------------------------------------------------------------------------ */
/* Test alert (superadmin only) — tests real delivery channels                */
/* ------------------------------------------------------------------------ */

export interface TestAlertResult {
  ok: boolean;
  status?: number;
  alertId?: string;
  message: string;
  deliveryOk?: boolean;
  delivery?: {
    email: { attempted: boolean; ok: boolean; status?: number; reason?: string };
    webhook: { attempted: boolean; ok: boolean; status?: number; reason?: string };
  };
}

export async function createTestAlert(
  actorRaw: string,
  opts?: QuotaDbOptions,
): Promise<TestAlertResult> {
  const db = resolveMonitorDb(opts);
  if (!db) {
    return {
      ok: false,
      status: 503,
      message: "Test alerts require a Cloudflare D1 binding.",
    };
  }
  const actor = cleanText(actorRaw, 200) || "superadmin";
  const { nowIso } = resolveNow(opts);
  const alertId = makeId("qal_test");
  const title = "Test quota alert — manual delivery check";
  const message = `Manually triggered by ${actor} from System Alerts to verify dashboard, email and webhook alert channels. Acknowledge or resolve it once verified.`;

  try {
    const inserted = await executeStatements(db, [
      bindStmt(
        db,
        `INSERT INTO quota_alerts (${QUOTA_ALERT_SELECT_COLUMNS}) VALUES (${QUOTA_ALERT_SELECT_COLUMNS.split(
          ", ",
        )
          .map((_, i) => `?${i + 1}`)
          .join(", ")})`,
        [
          alertId,
          "test_alert:account",
          "test",
          "test_alert",
          "account",
          "Workers",
          50,
          50,
          100,
          50,
          "info",
          "active",
          "unresolved",
          title,
          message,
          nowIso,
          nowIso,
          null,
          null,
          null,
          null,
          null,
          "{}",
          nowIso,
          nowIso,
        ],
      ),
      bindStmt(
        db,
        "INSERT INTO quota_alert_events (id, alert_id, event_type, actor, message, metadata_json, created_at) VALUES (?1, ?2, 'triggered', ?3, ?4, ?5, ?6)",
        [
          makeId("qev"),
          alertId,
          actor,
          `Test alert created by ${actor}.`,
          JSON.stringify({ test: true }),
          nowIso,
        ],
      ),
    ]);

    if (!inserted.ok) {
      return {
        ok: false,
        status: 500,
        message: "Could not write test alert to D1. Check migration 0002.",
      };
    }

    const env = opts?.env ?? null;
    const summary = await deliverQuotaNotifications({
      env,
      db,
      nowIso,
      items: [
        {
          alertId,
          kind: "test",
          title,
          message,
          metricLabel: "Test notification channel",
          service: "Workers",
          severity: "info",
          usagePct: 50,
          thresholdPct: 50,
          usageFormatted: "50 (test units)",
          quotaFormatted: "100 (reference)",
          windowLabel: "Manual test at request time",
          windowStart: nowIso,
          windowEnd: nowIso,
          measurementNote:
            "This is a synthetic test alert. Threshold monitors were not triggered by real quota usage.",
        },
      ],
    });
    await recordDeliveryOutcomes(
      db,
      summary,
      [alertId],
      "manual test alert",
    );

    const deliveryOk = summary.email.ok || summary.webhook.ok;
    return {
      ok: true,
      status: 200,
      alertId,
      deliveryOk,
      delivery: {
        email: summary.email,
        webhook: summary.webhook,
      },
      message: deliveryOk
        ? "Test alert created and delivered to at least one external channel."
        : "Test alert saved to the dashboard. No external channel delivered — check email/webhook reason codes below and set RESEND_API_KEY + NOTIFICATION_FROM (+ ALERT_EMAIL_TO) or NOTIFICATION_WEBHOOK_URL.",
    };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      message: `Test alert failed: ${err instanceof Error ? err.message.slice(0, 200) : "unknown error"}`,
    };
  }
}

/* Re-export shared API so pages, routes and tests have one import surface. */
export * from "./quota-types";
export {
  getUsageSnapshot,
  computeMetricMeasurements,
  parseSyncEnvelope,
} from "./quota-snapshot";
export {
  acknowledgeAlert,
  resolveAlert,
  updateThresholds,
  getAlerts,
  evaluateAlertTransition,
  readThresholdsMap,
} from "./quota-alerts";
export {
  FREE_LIMITS,
  PAID_LIMITS,
  QUOTA_METRICS,
  QUOTA_METRIC_MAP,
  R2_CLASS_A_ACTIONS,
  R2_CLASS_B_ACTIONS,
  R2_FREE_ACTIONS,
  GB_BYTES,
  HYSTERESIS_PCT,
  classifyR2Action,
  getQuotaMetricDef,
  alertableMetricDefs,
  computeQuotaWindows,
  formatBytes,
  formatCompactNumber,
  formatMetricValue,
  formatMs,
  formatNumber,
  formatPct,
  formatUtcTimestamp,
} from "./quota-catalog";
export { parseQuotaSnapshotResponse } from "./cloudflare-analytics";
