/**
 * Quota alert state machine (dedupe + 5-point hysteresis + escalation + 24h
 * retrigger) and alert/threshold D1 persistence + read helpers.
 *
 * Edge-safe: no `server-only`, no `next/*`, no `node:*`, no network calls.
 * Pure decision logic is separated from SQL so unit tests can exercise every
 * transition directly and verify SQL behaviour on a real SQLite shim.
 */

import type { D1DatabaseLike, RuntimeEnv } from "./d1";
import { getD1Binding } from "./d1";
import {
  HYSTERESIS_PCT,
  RETRIGGER_WINDOW_MS,
  alertableMetricDefs,
  thresholdLevels,
  type QuotaAlertType,
  type QuotaService,
  type QuotaThresholds,
  type QuotaUnit,
} from "./quota-catalog";
import {
  QUOTA_ALERT_SELECT_COLUMNS,
  QUOTA_THRESHOLD_SELECT_COLUMNS,
  cleanText,
  makeId,
  rowToAlert,
  rowToEvent,
  rowToThreshold,
  safeJsonObject,
  severityForThreshold,
  thresholdsToCatalogShape,
  toNum,
  type AlertMutationResult,
  type AlertsPage,
  type QuotaAlertEventItem,
  type QuotaAlertEventRow,
  type QuotaAlertRow,
  type QuotaAlertStatus,
  type QuotaThresholdRow,
  type QuotaThresholdsView,
} from "./quota-types";
import {
  bindStmt,
  executeStatements,
  isMissingTableError,
} from "./quota-sql";
import type { QuotaNotificationItem } from "./quota-delivery";

export interface QuotaDbOptions {
  env?: RuntimeEnv | null;
  db?: D1DatabaseLike | null;
  now?: Date | string;
}

export function resolveMonitorDb(
  opts?: QuotaDbOptions,
): D1DatabaseLike | null {
  return opts?.db ?? getD1Binding(opts?.env ?? null);
}

export function resolveNow(opts?: { now?: Date | string }): {
  nowIso: string;
  nowMs: number;
} {
  const d = opts?.now
    ? opts.now instanceof Date
      ? new Date(opts.now.getTime())
      : new Date(opts.now)
    : new Date();
  return { nowIso: d.toISOString(), nowMs: d.getTime() };
}

/* ------------------------------------------------------------------------ */
/* Pure state-machine decision                                               */
/* ------------------------------------------------------------------------ */

export interface AlertTransitionInput {
  metricKey: string;
  scope: "account" | "app";
  alertType: QuotaAlertType;
  service: QuotaService;
  shortLabel: string;
  unit: QuotaUnit;
  used: number;
  quota: number;
  windowStart: string;
  windowEnd: string;
  windowLabel: string;
  measurementNote: string;
  thresholds: QuotaThresholds;
  existingUnresolved: QuotaAlertRow | null;
  /** Epoch ms of latest resolved alert for this dedupe_key in last 24h, or null. */
  lastResolvedAtMs: number | null;
  nowIso: string;
}

export type AlertAction =
  | "none"
  | "insert"
  | "escalate"
  | "step_down"
  | "recover"
  | "touch_usage";

export interface AlertTransitionDecision {
  action: AlertAction;
  eventType?:
    | "triggered"
    | "retriggered"
    | "escalated"
    | "note"
    | "recovered";
  notify: boolean;
  notifyKind?: QuotaNotificationItem["kind"];
  newThresholdPct?: number;
  newStatus?: QuotaAlertStatus;
  clearAck?: boolean;
  resolutionNote?: string;
  title?: string;
  message?: string;
  eventMessage?: string;
}

export function formatUsageInUnit(value: number, unit: QuotaUnit | string): string {
  if (unit === "bytes") {
    if (Math.abs(value) >= 1e9) return `${(value / 1e9).toFixed(3)} GB`;
    if (Math.abs(value) >= 1e6) return `${(value / 1e6).toFixed(2)} MB`;
    if (Math.abs(value) >= 1e3) return `${(value / 1e3).toFixed(1)} kB`;
    return `${Math.round(value)} B`;
  }
  if (unit === "GB-month") return `${value.toFixed(2)} GB-month`;
  return Math.round(value).toLocaleString("en-US");
}

export function evaluateAlertTransition(
  input: AlertTransitionInput,
): AlertTransitionDecision {
  const { usagePctValue, thresholds, existing } = {
    usagePctValue: input.quota > 0 ? (input.used / input.quota) * 100 : 0,
    thresholds: input.thresholds,
    existing: input.existingUnresolved,
  };
  if (!thresholds.enabled) return { action: "none", notify: false };

  const usagePct = Number.isFinite(usagePctValue) ? usagePctValue : 0;
  const levels = thresholdLevels(thresholds);
  const crossedLevels = levels.filter((level) => level <= usagePct);
  const crossed =
    crossedLevels.length > 0 ? crossedLevels[crossedLevels.length - 1] : null;

  const usageText = formatUsageInUnit(input.used, input.unit);
  const quotaText = formatUsageInUnit(input.quota, input.unit);
  const titleFor = (level: number) =>
    `${input.shortLabel} at ${usagePct.toFixed(1)}% of Free budget (${level}% alert level)`;
  const messageFor = (level: number) =>
    `${input.service} ${input.scope === "account" ? "account-wide" : "app"} metric crossed ${level}% of its Free budget. Current: ${usageText} of ${quotaText} (${usagePct.toFixed(2)}%). Window: ${input.windowLabel} (${input.windowStart} to ${input.windowEnd} UTC). ${input.measurementNote}`;

  // Below every configured threshold.
  if (crossed === null) {
    if (existing) {
      const bandFloor = existing.threshold_pct - HYSTERESIS_PCT;
      if (usagePct < bandFloor) {
        return {
          action: "recover",
          eventType: "recovered",
          notify: true,
          notifyKind: "recovered",
          newStatus: "resolved",
          newThresholdPct: existing.threshold_pct,
          resolutionNote: `Auto-recovered: usage fell to ${usagePct.toFixed(2)}%, below the ${existing.threshold_pct}% threshold by more than the ${HYSTERESIS_PCT}-point hysteresis margin.`,
          title: existing.title,
          message: existing.message,
          eventMessage: `Auto-resolved after dropping below ${existing.threshold_pct}% with ${HYSTERESIS_PCT} pt hysteresis (now ${usagePct.toFixed(2)}%).`,
        };
      }
      const changed =
        Math.abs(existing.usage_pct - usagePct) > 0.005 ||
        Math.abs(existing.usage_value - input.used) >= 1;
      return changed
        ? { action: "touch_usage", notify: false }
        : { action: "none", notify: false };
    }
    return { action: "none", notify: false };
  }

  // At or above at least one threshold.
  if (!existing) {
    const lastResolved = input.lastResolvedAtMs;
    const retriggered =
      lastResolved !== null &&
      Number.isFinite(lastResolved) &&
      input.nowIso !== "" &&
      Date.parse(input.nowIso) - lastResolved >= 0 &&
      Date.parse(input.nowIso) - lastResolved < RETRIGGER_WINDOW_MS;
    return {
      action: "insert",
      eventType: retriggered ? "retriggered" : "triggered",
      notify: true,
      notifyKind: retriggered ? "retriggered" : "triggered",
      newThresholdPct: crossed,
      newStatus: "active",
      clearAck: false,
      title: titleFor(crossed),
      message: messageFor(crossed),
      eventMessage: retriggered
        ? `Re-triggered at ${crossed}% threshold (previous incident resolved within 24h). Usage ${usagePct.toFixed(2)}%.`
        : `Triggered at ${crossed}% threshold. Usage ${usagePct.toFixed(2)}% (${usageText} / ${quotaText}).`,
    };
  }

  if (crossed > existing.threshold_pct) {
    return {
      action: "escalate",
      eventType: "escalated",
      notify: true,
      notifyKind: "escalated",
      newThresholdPct: crossed,
      newStatus: "active", // reopens an acknowledged alert on escalation
      clearAck: true,
      title: titleFor(crossed),
      message: messageFor(crossed),
      eventMessage: `Escalated from ${existing.threshold_pct}% to ${crossed}% threshold (usage ${usagePct.toFixed(2)}%).${existing.status === "acknowledged" ? " Reopened from acknowledged." : ""}`,
    };
  }

  if (
    crossed < existing.threshold_pct &&
    usagePct < existing.threshold_pct - HYSTERESIS_PCT
  ) {
    return {
      action: "step_down",
      eventType: "note",
      notify: false, // never spam external channels on downward drift
      newThresholdPct: crossed,
      newStatus: (existing.status as QuotaAlertStatus) || "active",
      clearAck: false,
      title: titleFor(crossed),
      message: messageFor(crossed),
      eventMessage: `Stepped down from ${existing.threshold_pct}% to ${crossed}% threshold (no external notification sent). Usage ${usagePct.toFixed(2)}%.`,
    };
  }

  // Same level or inside hysteresis band -> deduplicated (no new alert/event/email).
  const changed =
    Math.abs(existing.usage_pct - usagePct) > 0.005 ||
    Math.abs(existing.usage_value - input.used) >= 1;
  return changed
    ? { action: "touch_usage", notify: false }
    : { action: "none", notify: false };
}

/* ------------------------------------------------------------------------ */
/* SQL statement builders for batching into runQuotaChecks                   */
/* ------------------------------------------------------------------------ */

function buildEventInsert(
  db: D1DatabaseLike,
  alertId: string,
  eventType: string,
  actor: string | null,
  message: string,
  metadata: Record<string, unknown>,
  nowIso: string,
) {
  return bindStmt(
    db,
    "INSERT INTO quota_alert_events (id, alert_id, event_type, actor, message, metadata_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    [
      makeId("qev"),
      alertId,
      eventType,
      actor,
      message.slice(0, 1000),
      JSON.stringify(metadata),
      nowIso,
    ],
  );
}

export function buildDecisionStatements(
  db: D1DatabaseLike,
  input: AlertTransitionInput,
  decision: AlertTransitionDecision,
): {
  alertId: string | null;
  statements: ReturnType<typeof bindStmt>[];
  notification: QuotaNotificationItem | null;
} {
  const { nowIso } = input;
  const statements: ReturnType<typeof bindStmt>[] = [];
  let alertId = input.existingUnresolved?.id ?? null;
  const existing = input.existingUnresolved;

  const mkNotification = (
    kind: QuotaNotificationItem["kind"],
    id: string,
    title: string,
    message: string,
    thresholdPct: number,
    severity: string,
  ): QuotaNotificationItem => ({
    alertId: id,
    kind,
    title,
    message,
    metricLabel: input.shortLabel,
    service: input.service,
    severity,
    usagePct: (input.used / input.quota) * 100,
    thresholdPct,
    usageFormatted: formatUsageInUnit(input.used, input.unit),
    quotaFormatted: formatUsageInUnit(input.quota, input.unit),
    windowLabel: input.windowLabel,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    measurementNote: input.measurementNote,
  });

  if (decision.action === "insert") {
    alertId = makeId("qal");
    const thresholdPct = decision.newThresholdPct ?? 50;
    const title = decision.title ?? `${input.shortLabel} threshold alert`;
    const message = decision.message ?? "";
    const severity = severityForThreshold(thresholdPct);
    const status = decision.newStatus ?? "active";
    statements.push(
      bindStmt(
        db,
        `INSERT INTO quota_alerts (${QUOTA_ALERT_SELECT_COLUMNS}) VALUES (${QUOTA_ALERT_SELECT_COLUMNS.split(
          ", ",
        )
          .map((_, i) => `?${i + 1}`)
          .join(", ")})`,
        [
          alertId,
          `${input.metricKey}:${input.scope}`,
          input.alertType,
          input.metricKey,
          input.scope,
          input.service,
          thresholdPct,
          input.used,
          input.quota,
          (input.used / input.quota) * 100,
          severity,
          status,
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
      buildEventInsert(
        db,
        alertId,
        decision.eventType ?? "triggered",
        "system",
        decision.eventMessage ?? title,
        {
          thresholdPct,
          usagePct: (input.used / input.quota) * 100,
          usageValue: input.used,
          quotaValue: input.quota,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
        },
        nowIso,
      ),
    );
    if (decision.notify && decision.notifyKind) {
      return {
        alertId,
        statements,
        notification: mkNotification(
          decision.notifyKind,
          alertId,
          title,
          message,
          thresholdPct,
          severity,
        ),
      };
    }
    return { alertId, statements, notification: null };
  }

  if (!alertId || !existing) return { alertId: null, statements: [], notification: null };

  const usagePct = input.quota > 0 ? (input.used / input.quota) * 100 : 0;

  if (decision.action === "recover") {
    statements.push(
      bindStmt(
        db,
        "UPDATE quota_alerts SET status = 'resolved', resolution_status = 'resolved', usage_value = ?1, usage_pct = ?2, resolved_at = ?3, resolved_by = 'system', resolution_note = ?4, updated_at = ?3 WHERE id = ?5 AND resolution_status = 'unresolved'",
        [
          input.used,
          usagePct,
          nowIso,
          decision.resolutionNote ?? "Auto-recovered",
          alertId,
        ],
      ),
      buildEventInsert(
        db,
        alertId,
        "recovered",
        "system",
        decision.eventMessage ?? "Auto-recovered",
        {
          thresholdPct: existing.threshold_pct,
          usagePct,
          hysteresisPct: HYSTERESIS_PCT,
        },
        nowIso,
      ),
    );
    const notification =
      decision.notify && decision.notifyKind
        ? mkNotification(
            decision.notifyKind,
            alertId,
            `Recovered: ${existing.title}`,
            `${existing.message} — Recovered: ${decision.resolutionNote ?? ""}`,
            existing.threshold_pct,
            existing.severity,
          )
        : null;
    return { alertId, statements, notification };
  }

  if (decision.action === "escalate" || decision.action === "step_down") {
    const thresholdPct = decision.newThresholdPct ?? existing.threshold_pct;
    const severity = severityForThreshold(thresholdPct);
    const title = decision.title ?? existing.title;
    const message = decision.message ?? existing.message;
    const status =
      decision.action === "escalate"
        ? "active"
        : existing.status === "acknowledged"
          ? "acknowledged"
          : "active";
    statements.push(
      bindStmt(
        db,
        decision.clearAck
          ? "UPDATE quota_alerts SET threshold_pct = ?1, usage_value = ?2, usage_pct = ?3, severity = ?4, status = ?5, title = ?6, message = ?7, last_triggered_at = ?8, acknowledged_at = NULL, acknowledged_by = NULL, updated_at = ?8 WHERE id = ?9"
          : "UPDATE quota_alerts SET threshold_pct = ?1, usage_value = ?2, usage_pct = ?3, severity = ?4, status = ?5, title = ?6, message = ?7, updated_at = ?8 WHERE id = ?9",
        [thresholdPct, input.used, usagePct, severity, status, title, message, nowIso, alertId],
      ),
      buildEventInsert(
        db,
        alertId,
        decision.eventType ?? "note",
        "system",
        decision.eventMessage ?? title,
        {
          fromThresholdPct: existing.threshold_pct,
          toThresholdPct: thresholdPct,
          usagePct,
          usageValue: input.used,
        },
        nowIso,
      ),
    );
    const notification =
      decision.notify && decision.notifyKind
        ? mkNotification(
            decision.notifyKind,
            alertId,
            title,
            message,
            thresholdPct,
            severity,
          )
        : null;
    return { alertId, statements, notification };
  }

  if (decision.action === "touch_usage") {
    statements.push(
      bindStmt(
        db,
        "UPDATE quota_alerts SET usage_value = ?1, usage_pct = ?2, updated_at = ?3 WHERE id = ?4 AND resolution_status = 'unresolved'",
        [input.used, usagePct, nowIso, alertId],
      ),
    );
    return { alertId, statements, notification: null };
  }

  return { alertId, statements: [], notification: null };
}

/* ------------------------------------------------------------------------ */
/* Threshold reads & updates                                                 */
/* ------------------------------------------------------------------------ */

export async function readThresholdsMap(
  db: D1DatabaseLike,
): Promise<Map<string, QuotaThresholdsView>> {
  const map = new Map<string, QuotaThresholdsView>();
  const res = await bindStmt(
    db,
    `SELECT ${QUOTA_THRESHOLD_SELECT_COLUMNS} FROM quota_thresholds`,
    [],
  ).all<QuotaThresholdRow>();
  for (const row of res.results ?? []) {
    const view = rowToThreshold(row);
    if (view) map.set(view.metricKey, view);
  }
  return map;
}

export function effectiveThresholdsFor(
  map: Map<string, QuotaThresholdsView>,
  def: { key: string; defaultEnabled: boolean },
): QuotaThresholds {
  const view = map.get(def.key);
  if (view) return thresholdsToCatalogShape(view);
  const [t50, t70, t85, t95, t100] = [50, 70, 85, 95, 100];
  return {
    metricKey: def.key,
    t50,
    t70,
    t85,
    t95,
    t100,
    enabled: def.defaultEnabled,
    updatedBy: null,
    updatedAt: null,
  };
}

export interface ThresholdUpdateEntry {
  metricKey: string;
  t50: number;
  t70: number;
  t85: number;
  t95: number;
  t100: number;
  enabled: boolean;
}

export async function updateThresholds(
  entries: ThresholdUpdateEntry[],
  actor: string,
  opts?: QuotaDbOptions,
): Promise<{
  ok: boolean;
  status?: number;
  message: string;
  thresholds?: QuotaThresholdsView[];
}> {
  const db = resolveMonitorDb(opts);
  if (!db) {
    return {
      ok: false,
      status: 503,
      message: "Monitoring requires a Cloudflare D1 binding.",
    };
  }
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 30) {
    return { ok: false, status: 400, message: "Provide 1–30 threshold rows to update." };
  }

  const allowed = new Map(alertableMetricDefs().map((d) => [d.key, d]));
  const seen = new Set<string>();
  const clean: ThresholdUpdateEntry[] = [];

  for (const raw of entries) {
    const def = raw && typeof raw.metricKey === "string" ? allowed.get(raw.metricKey) : undefined;
    if (!def) {
      return {
        ok: false,
        status: 400,
        message: `Unknown or non-alertable metric: ${cleanText(raw?.metricKey, 60) || "(missing)"}.`,
      };
    }
    if (seen.has(def.key)) {
      return { ok: false, status: 400, message: `Duplicate metric in payload: ${def.key}.` };
    }
    seen.add(def.key);

    const nums = [raw.t50, raw.t70, raw.t85, raw.t95, raw.t100].map(Number);
    if (nums.some((n) => !Number.isFinite(n) || n < 1 || n > 1000)) {
      return {
        ok: false,
        status: 400,
        message: `${def.shortLabel}: thresholds must be numbers between 1 and 1000 (% of Free budget).`,
      };
    }
    const [t50, t70, t85, t95, t100] = nums;
    if (!(t50 <= t70 && t70 <= t85 && t85 <= t95 && t95 <= t100)) {
      return {
        ok: false,
        status: 400,
        message: `${def.shortLabel}: thresholds must be non-decreasing (50% ≤ 70% ≤ 85% ≤ 95% ≤ 100%).`,
      };
    }
    if (typeof raw.enabled !== "boolean") {
      return {
        ok: false,
        status: 400,
        message: `${def.shortLabel}: enabled must be true or false.`,
      };
    }
    clean.push({ metricKey: def.key, t50, t70, t85, t95, t100, enabled: raw.enabled });
  }

  const { nowIso } = resolveNow(opts);
  const actorClean = cleanText(actor, 200) || "superadmin";
  const statements = clean.map((entry) =>
    bindStmt(
      db,
      `INSERT INTO quota_thresholds (metric_key, t50, t70, t85, t95, t100, enabled, updated_by, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(metric_key) DO UPDATE SET
         t50 = excluded.t50, t70 = excluded.t70, t85 = excluded.t85,
         t95 = excluded.t95, t100 = excluded.t100, enabled = excluded.enabled,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      [
        entry.metricKey,
        entry.t50,
        entry.t70,
        entry.t85,
        entry.t95,
        entry.t100,
        entry.enabled ? 1 : 0,
        actorClean,
        nowIso,
      ],
    ),
  );

  const result = await executeStatements(db, statements);
  if (!result.ok) {
    return {
      ok: false,
      status: 500,
      message: isMissingTableError(result.error)
        ? "Monitoring tables are not migrated yet. Apply database/migrations/0002_monitoring_and_cache.sql first."
        : "Could not save thresholds. Please try again.",
    };
  }

  try {
    const map = await readThresholdsMap(db);
    const list = alertableMetricDefs()
      .map((d) => map.get(d.key))
      .filter((x): x is QuotaThresholdsView => Boolean(x));
    return {
      ok: true,
      message: `Updated thresholds for ${clean.length} metric(s). Changes apply from the next quota check.`,
      thresholds: list,
    };
  } catch {
    return {
      ok: true,
      message: `Updated thresholds for ${clean.length} metric(s).`,
    };
  }
}

/* ------------------------------------------------------------------------ */
/* Alert acknowledgement & resolution (idempotent)                          */
/* ------------------------------------------------------------------------ */

async function fetchAlertById(
  db: D1DatabaseLike,
  id: string,
): Promise<QuotaAlertRow | null> {
  const res = await bindStmt(
    db,
    `SELECT ${QUOTA_ALERT_SELECT_COLUMNS} FROM quota_alerts WHERE id = ?1 LIMIT 1`,
    [id],
  ).all<QuotaAlertRow>();
  return res.results?.[0] ?? null;
}

export async function acknowledgeAlert(
  alertIdRaw: string,
  actorRaw: string,
  opts?: QuotaDbOptions,
): Promise<AlertMutationResult> {
  const db = resolveMonitorDb(opts);
  if (!db) {
    return { ok: false, status: 503, message: "Monitoring requires a Cloudflare D1 binding." };
  }
  const id = cleanText(alertIdRaw, 120);
  const actor = cleanText(actorRaw, 200) || "admin";
  if (!id) return { ok: false, status: 400, message: "Missing alert id." };

  let row: QuotaAlertRow | null;
  try {
    row = await fetchAlertById(db, id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    return {
      ok: false,
      status: 500,
      message: isMissingTableError(msg)
        ? "Monitoring tables are not migrated yet (apply 0002_monitoring_and_cache.sql)."
        : "Could not read alert.",
    };
  }
  if (!row) return { ok: false, status: 404, message: "Alert not found." };

  if (row.resolution_status === "resolved" || row.status === "resolved") {
    return {
      ok: false,
      status: 409,
      changed: false,
      message: "This alert is already resolved and cannot be acknowledged.",
      alert: rowToAlert(row),
    };
  }
  if (row.status === "acknowledged") {
    return {
      ok: true,
      changed: false,
      message: "Alert is already acknowledged.",
      alert: rowToAlert(row),
    };
  }

  const { nowIso } = resolveNow(opts);
  const res = await executeStatements(db, [
    bindStmt(
      db,
      "UPDATE quota_alerts SET status = 'acknowledged', acknowledged_at = ?1, acknowledged_by = ?2, updated_at = ?1 WHERE id = ?3 AND resolution_status = 'unresolved'",
      [nowIso, actor, id],
    ),
    buildEventInsert(
      db,
      id,
      "acknowledged",
      actor,
      `Acknowledged by ${actor}.`,
      { previousStatus: row.status },
      nowIso,
    ),
  ]);
  if (!res.ok) return { ok: false, status: 500, message: "Could not acknowledge alert." };

  const updated = await fetchAlertById(db, id);
  return {
    ok: true,
    changed: true,
    message: "Alert acknowledged.",
    alert: updated ? rowToAlert(updated) : undefined,
  };
}

export async function resolveAlert(
  alertIdRaw: string,
  noteRaw: string,
  actorRaw: string,
  opts?: QuotaDbOptions,
): Promise<AlertMutationResult> {
  const db = resolveMonitorDb(opts);
  if (!db) {
    return { ok: false, status: 503, message: "Monitoring requires a Cloudflare D1 binding." };
  }
  const id = cleanText(alertIdRaw, 120);
  const note = cleanText(noteRaw, 1000) || "Resolved manually by administrator.";
  const actor = cleanText(actorRaw, 200) || "admin";
  if (!id) return { ok: false, status: 400, message: "Missing alert id." };

  let row: QuotaAlertRow | null;
  try {
    row = await fetchAlertById(db, id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    return {
      ok: false,
      status: 500,
      message: isMissingTableError(msg)
        ? "Monitoring tables are not migrated yet (apply 0002_monitoring_and_cache.sql)."
        : "Could not read alert.",
    };
  }
  if (!row) return { ok: false, status: 404, message: "Alert not found." };

  if (row.resolution_status === "resolved" || row.status === "resolved") {
    return {
      ok: true,
      changed: false,
      message: "Alert is already resolved.",
      alert: rowToAlert(row),
    };
  }

  const { nowIso } = resolveNow(opts);
  const res = await executeStatements(db, [
    bindStmt(
      db,
      "UPDATE quota_alerts SET status = 'resolved', resolution_status = 'resolved', resolved_at = ?1, resolved_by = ?2, resolution_note = ?3, updated_at = ?1 WHERE id = ?4 AND resolution_status = 'unresolved'",
      [nowIso, actor, note, id],
    ),
    buildEventInsert(
      db,
      id,
      "resolved",
      actor,
      `Resolved by ${actor}: ${note}`,
      { previousStatus: row.status, note },
      nowIso,
    ),
  ]);
  if (!res.ok) return { ok: false, status: 500, message: "Could not resolve alert." };

  const updated = await fetchAlertById(db, id);
  return {
    ok: true,
    changed: true,
    message: "Alert resolved. External channels are not notified on manual resolution.",
    alert: updated ? rowToAlert(updated) : undefined,
  };
}

/* ------------------------------------------------------------------------ */
/* Alert history queries (bounded, paginated, parameterized)                 */
/* ------------------------------------------------------------------------ */

export interface GetAlertsQuery {
  page?: number;
  pageSize?: number;
  status?: string;
  resolutionStatus?: string;
  service?: string;
  alertType?: string;
  metricKey?: string;
  includeEvents?: boolean;
}

export async function getAlerts(
  query: GetAlertsQuery = {},
  opts?: QuotaDbOptions,
): Promise<AlertsPage> {
  const db = resolveMonitorDb(opts);
  const emptyCounts = { unresolved: 0, active: 0, acknowledged: 0, resolved: 0 };
  const page = Math.max(1, Math.floor(toNum(query.page, 1)));
  const pageSize = Math.min(100, Math.max(1, Math.floor(toNum(query.pageSize, 25))));

  if (!db) {
    return {
      ok: false,
      monitoringAvailable: false,
      items: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
      counts: emptyCounts,
      recentEvents: [],
      message: "Monitoring requires a Cloudflare D1 binding.",
    };
  }

  const where: string[] = [];
  const params: unknown[] = [];
  const cond = (sql: string, value?: unknown) => {
    if (value === undefined) where.push(sql);
    else {
      params.push(value);
      where.push(sql.replace("?", `?${params.length}`));
    }
  };

  const validStatuses = ["active", "acknowledged", "resolved"];
  if (query.status && query.status !== "all") {
    if (query.status === "unresolved") cond("resolution_status = 'unresolved'");
    else if (validStatuses.includes(query.status)) cond("status = ?", query.status);
  }
  if (query.resolutionStatus && query.resolutionStatus !== "all") {
    if (query.resolutionStatus === "unresolved" || query.resolutionStatus === "resolved") {
      cond("resolution_status = ?", query.resolutionStatus);
    }
  }
  if (query.service && ["D1", "Workers", "R2"].includes(query.service)) {
    cond("service = ?", query.service);
  }
  if (
    query.alertType &&
    ["quota_threshold", "worker_errors", "test"].includes(query.alertType)
  ) {
    cond("alert_type = ?", query.alertType);
  }
  if (query.metricKey && query.metricKey !== "all") {
    const mk = cleanText(query.metricKey, 100);
    if (mk) cond("metric_key = ?", mk);
  }

  const whereSql = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
  const totalPagesParams = [...params];
  params.push(pageSize, (page - 1) * pageSize);
  const limitPh = `?${params.length - 1}`;
  const offsetPh = `?${params.length}`;

  try {
    const [totalRes, rowsRes, countsRes, eventsRes] = await Promise.all([
      bindStmt(
        db,
        `SELECT COUNT(*) AS c FROM quota_alerts${whereSql}`,
        totalPagesParams,
      ).all<{ c: unknown }>(),
      bindStmt(
        db,
        `SELECT ${QUOTA_ALERT_SELECT_COLUMNS} FROM quota_alerts${whereSql} ORDER BY created_at DESC LIMIT ${limitPh} OFFSET ${offsetPh}`,
        params,
      ).all<QuotaAlertRow>(),
      bindStmt(
        db,
        "SELECT resolution_status, status, COUNT(*) AS c FROM quota_alerts GROUP BY resolution_status, status",
        [],
      ).all<{ resolution_status: string; status: string; c: unknown }>(),
      bindStmt(
        db,
        `SELECT e.id, e.alert_id, e.event_type, e.actor, e.message, e.metadata_json, e.created_at, a.title AS alert_title, a.metric_key, a.service
         FROM quota_alert_events e LEFT JOIN quota_alerts a ON a.id = e.alert_id
         ORDER BY e.created_at DESC LIMIT 40`,
        [],
      ).all<QuotaAlertEventRow>(),
    ]);

    const total = toNum(totalRes.results?.[0]?.c, 0);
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

    const rows = rowsRes.results ?? [];
    const items = rows.map((r) => rowToAlert(r));
    if (query.includeEvents !== false && items.length > 0) {
      const ids = items.map((i) => i.id);
      const inClause = ids.map((_, i) => `?${i + 1}`).join(", ");
      const evRes = await bindStmt(
        db,
        `SELECT id, alert_id, event_type, actor, message, metadata_json, created_at
         FROM quota_alert_events WHERE alert_id IN (${inClause})
         ORDER BY created_at DESC LIMIT 400`,
        ids,
      ).all<QuotaAlertEventRow>();
      const grouped = new Map<string, QuotaAlertEventItem[]>();
      for (const ev of evRes.results ?? []) {
        const key = String(ev.alert_id);
        const list = grouped.get(key) ?? [];
        if (list.length < 12) list.push(rowToEvent(ev));
        grouped.set(key, list);
      }
      for (const item of items) item.events = grouped.get(item.id) ?? [];
    }

    return {
      ok: true,
      monitoringAvailable: true,
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      counts,
      recentEvents: (eventsRes.results ?? []).map((r) => rowToEvent(r)),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    return {
      ok: false,
      monitoringAvailable: !isMissingTableError(msg),
      items: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
      counts: emptyCounts,
      recentEvents: [],
      message: isMissingTableError(msg)
        ? "Monitoring tables are not migrated yet (apply database/migrations/0002_monitoring_and_cache.sql)."
        : "Could not load alerts from D1.",
    };
  }
}

export { safeJsonObject };
