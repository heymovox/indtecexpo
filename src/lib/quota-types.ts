/**
 * Shared TypeScript types, row mappers and pure helpers for Cloudflare quota
 * monitoring. Pure/edge-safe (no server-only, no Node, no network, no D1 calls).
 */

import type { AnalyticsSnapshot } from "./cloudflare-analytics";
import { getQuotaMetricDef, type QuotaMetricDef, type QuotaThresholds, type QuotaUnit } from "./quota-catalog";

export type QuotaSyncStatus = "ok" | "error" | "never_run" | "not_configured";
export type QuotaAlertStatus = "active" | "acknowledged" | "resolved";
export type QuotaResolutionStatus = "unresolved" | "resolved";
export type QuotaSeverity = "info" | "warning" | "critical";
export type WarningStatus = "normal" | "info" | "warning" | "critical" | "unknown";

export type QuotaAlertEventType =
  | "triggered"
  | "escalated"
  | "retriggered"
  | "acknowledged"
  | "resolved"
  | "recovered"
  | "notification"
  | "note";

export interface QuotaThresholdRow {
  metric_key: string;
  t50: number;
  t70: number;
  t85: number;
  t95: number;
  t100: number;
  enabled: number;
  updated_by: string | null;
  updated_at: string | null;
}

export interface QuotaSyncStateRow {
  id: number;
  last_attempt_at: string | null;
  last_success_at: string | null;
  data_as_of: string | null;
  window_start: string | null;
  window_end: string | null;
  source: string;
  status: string;
  error_message: string | null;
  details_json: string;
}

export interface QuotaAlertRow {
  id: string;
  dedupe_key: string;
  alert_type: string;
  metric_key: string;
  scope: string;
  service: string;
  threshold_pct: number;
  usage_value: number;
  quota_value: number;
  usage_pct: number;
  severity: string;
  status: string;
  resolution_status: string;
  title: string;
  message: string;
  first_triggered_at: string;
  last_triggered_at: string;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  delivery_json: string;
  created_at: string;
  updated_at: string;
}

export interface QuotaAlertEventRow {
  id: string;
  alert_id: string;
  event_type: string;
  actor: string | null;
  message: string;
  metadata_json: string;
  created_at: string;
}

export interface QuotaAlertEventJoinedRow extends QuotaAlertEventRow {
  alert_title?: string | null;
  metric_key?: string | null;
  service?: string | null;
}

export interface DeliveryChannelResult {
  attempted: boolean;
  ok: boolean;
  status?: number;
  reason?: string;
}

export interface DeliverySummary {
  attemptedAt: string;
  dashboard: { ok: boolean };
  email: DeliveryChannelResult;
  webhook: DeliveryChannelResult;
}

export interface QuotaThresholdsView {
  metricKey: string;
  t50: number;
  t70: number;
  t85: number;
  t95: number;
  t100: number;
  enabled: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
  persisted: boolean;
}

export interface QuotaAlertItem {
  id: string;
  dedupeKey: string;
  alertType: string;
  metricKey: string;
  metricLabel: string;
  scope: string;
  service: string;
  thresholdPct: number;
  usageValue: number;
  quotaValue: number;
  usagePct: number;
  unit: string;
  severity: QuotaSeverity;
  status: QuotaAlertStatus;
  resolutionStatus: QuotaResolutionStatus;
  title: string;
  message: string;
  firstTriggeredAt: string;
  lastTriggeredAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
  delivery: DeliverySummary | null;
  createdAt: string;
  updatedAt: string;
  events?: QuotaAlertEventItem[];
}

export interface QuotaAlertEventItem {
  id: string;
  alertId: string;
  alertTitle?: string;
  metricKey?: string;
  service?: string;
  eventType: string;
  actor: string | null;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface QuotaMetricMeasurement {
  metricKey: string;
  scope: "account" | "app";
  used: number;
  quota: number;
  unit: QuotaUnit;
  windowStart: string;
  windowEnd: string;
  /** True when this metric participates in threshold alerting. */
  alertable: boolean;
  windowLabel: string;
  measurementNote: string;
  details: Record<string, unknown>;
}

export interface QuotaDailyHistoryPoint {
  date: string;
  used: number;
  peakUsed: number;
  quota: number;
  usagePct: number;
}

export interface QuotaMetricCard {
  def: QuotaMetricDef;
  scope: "account" | "app";
  used: number | null;
  quota: number;
  remaining: number | null;
  usagePct: number | null;
  warningStatus: WarningStatus;
  enabled: boolean;
  thresholds: QuotaThresholdsView | null;
  windowStart: string | null;
  windowEnd: string | null;
  windowLabel: string;
  measurementNote: string;
  sourceLabel: string;
  details: Record<string, unknown>;
  history: QuotaDailyHistoryPoint[];
}

export interface QuotaSyncStateView {
  status: QuotaSyncStatus;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  dataAsOf: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  errorMessage: string | null;
  source: string;
  lastTrigger: string | null;
  cronExpression: string | null;
  graphqlNodesPerSync: number;
  warnings: string[];
  appDbSizeSource: string | null;
  appDbSizeMeasuredAt: string | null;
}

export interface UsageSnapshot {
  ok: boolean;
  monitoringAvailable: boolean;
  d1Bound: boolean;
  schemaMissing: boolean;
  unavailableReason: string | null;
  generatedAt: string;
  sync: QuotaSyncStateView;
  analyticsConfigured: boolean;
  appDbSizeBytes: number | null; // exact live D1 meta.size_after (null when unavailable)
  cards: QuotaMetricCard[];
  /** Live 30-day D1 daily sums from <=12-day sampleInterval=1 chunks. */
  d1ExactDailyTrend: Array<{
    date: string;
    rowsRead: number;
    rowsWritten: number;
    appRowsRead: number;
    appRowsWritten: number;
  }>;
  workersDailyTrend: Array<{
    date: string;
    requests: number;
    errors: number;
    cpuMs: number;
  }>;
  r2DailyTrend: Array<{
    date: string;
    classA: number;
    classB: number;
    free: number;
    other: number;
    appClassA: number;
    appClassB: number;
  }>;
  details: AnalyticsSnapshot | null;
  unresolvedAlerts: QuotaAlertItem[];
  counts: {
    unresolved: number;
    active: number;
    acknowledged: number;
    resolved: number;
  };
  warningSummary: {
    info: number;
    warning: number;
    critical: number;
    exceededResourcesToday: number | null;
  };
}

export interface RunQuotaChecksResult {
  ok: boolean;
  skipped?: boolean;
  reason?:
    | "d1_not_bound"
    | "ttl_not_elapsed"
    | "not_configured"
    | "graphql_error"
    | "d1_write_failed"
    | "exception";
  status?: QuotaSyncStatus;
  checkedAt: string;
  alertsTriggered: number;
  alertsEscalated: number;
  alertsRecovered: number;
  alertsUpdated: number;
  notificationsSent: number;
  message?: string;
}

export interface AlertsQueryOptions {
  page?: number;
  pageSize?: number;
  status?: string; // all | active | acknowledged | resolved
  resolutionStatus?: string; // all | unresolved | resolved
  service?: string; // all | D1 | Workers | R2
  alertType?: string; // all | quota_threshold | worker_errors | test
  metricKey?: string;
}

export interface AlertsPage {
  ok: boolean;
  monitoringAvailable: boolean;
  items: QuotaAlertItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: {
    unresolved: number;
    active: number;
    acknowledged: number;
    resolved: number;
  };
  recentEvents: QuotaAlertEventItem[];
  message?: string;
}

export interface AlertMutationResult {
  ok: boolean;
  changed?: boolean;
  status?: number; // suggested HTTP status for API routes
  message: string;
  alert?: QuotaAlertItem;
}

/* ------------------------------------------------------------------------ */
/* Pure mappers & helpers                                                     */
/* ------------------------------------------------------------------------ */

export function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export function toNullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function toStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

export function toNullableStr(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

export function safeJsonObject(
  raw: string | null | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function severityForThreshold(pct: number): QuotaSeverity {
  if (pct >= 95) return "critical";
  if (pct >= 70) return "warning";
  return "info";
}

export function warningStatusForPct(
  pct: number | null | undefined,
): WarningStatus {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return "unknown";
  if (pct >= 95) return "critical";
  if (pct >= 70) return "warning";
  if (pct >= 50) return "info";
  return "normal";
}

export function rowToThreshold(
  row: QuotaThresholdRow | undefined,
  fallback?: QuotaThresholds,
): QuotaThresholdsView | null {
  if (row) {
    return {
      metricKey: String(row.metric_key),
      t50: toNum(row.t50, 50),
      t70: toNum(row.t70, 70),
      t85: toNum(row.t85, 85),
      t95: toNum(row.t95, 95),
      t100: toNum(row.t100, 100),
      enabled: toNum(row.enabled, 1) === 1,
      updatedBy: toNullableStr(row.updated_by),
      updatedAt: toNullableStr(row.updated_at),
      persisted: true,
    };
  }
  if (fallback) {
    return {
      metricKey: fallback.metricKey,
      t50: fallback.t50,
      t70: fallback.t70,
      t85: fallback.t85,
      t95: fallback.t95,
      t100: fallback.t100,
      enabled: fallback.enabled,
      updatedBy: fallback.updatedBy,
      updatedAt: fallback.updatedAt,
      persisted: false,
    };
  }
  return null;
}

export function thresholdsToCatalogShape(
  t: QuotaThresholdsView,
): QuotaThresholds {
  return {
    metricKey: t.metricKey,
    t50: t.t50,
    t70: t.t70,
    t85: t.t85,
    t95: t.t95,
    t100: t.t100,
    enabled: t.enabled,
    updatedBy: t.updatedBy,
    updatedAt: t.updatedAt,
  };
}

function isQuotaSeverity(v: string): v is QuotaSeverity {
  return v === "info" || v === "warning" || v === "critical";
}

function isAlertStatus(v: string): v is QuotaAlertStatus {
  return v === "active" || v === "acknowledged" || v === "resolved";
}

export function parseDeliveryJson(raw: string | null | undefined): DeliverySummary | null {
  const obj = safeJsonObject(raw);
  if (typeof obj.attemptedAt !== "string") return null;
  const ch = (v: unknown): DeliveryChannelResult => {
    if (!v || typeof v !== "object") return { attempted: false, ok: false };
    const r = v as Record<string, unknown>;
    return {
      attempted: r.attempted === true,
      ok: r.ok === true,
      status: typeof r.status === "number" ? r.status : undefined,
      reason: typeof r.reason === "string" ? r.reason : undefined,
    };
  };
  return {
    attemptedAt: obj.attemptedAt,
    dashboard: { ok: true },
    email: ch(obj.email),
    webhook: ch(obj.webhook),
  };
}

export function rowToAlert(
  row: QuotaAlertRow,
  labelByKey?: ReadonlyMap<string, string>,
): QuotaAlertItem {
  const metricLabel =
    labelByKey?.get(row.metric_key) ??
    getQuotaMetricDef(row.metric_key)?.shortLabel ??
    row.metric_key;
  const resolutionStatus: QuotaResolutionStatus =
    row.resolution_status === "resolved" || row.status === "resolved"
      ? "resolved"
      : "unresolved";
  const status: QuotaAlertStatus =
    resolutionStatus === "resolved"
      ? "resolved"
      : isAlertStatus(row.status) && row.status !== "resolved"
        ? row.status
        : "active";
  return {
    id: String(row.id),
    dedupeKey: String(row.dedupe_key),
    alertType: String(row.alert_type),
    metricKey: String(row.metric_key),
    metricLabel,
    scope: String(row.scope),
    service: String(row.service),
    thresholdPct: toNum(row.threshold_pct),
    usageValue: toNum(row.usage_value),
    quotaValue: toNum(row.quota_value),
    usagePct: toNum(row.usage_pct),
    unit: getQuotaMetricDef(row.metric_key)?.unit ?? "count",
    severity: isQuotaSeverity(row.severity)
      ? row.severity
      : severityForThreshold(toNum(row.threshold_pct)),
    status,
    resolutionStatus,
    title: String(row.title),
    message: String(row.message),
    firstTriggeredAt: String(row.first_triggered_at),
    lastTriggeredAt: String(row.last_triggered_at),
    acknowledgedAt: toNullableStr(row.acknowledged_at),
    acknowledgedBy: toNullableStr(row.acknowledged_by),
    resolvedAt: toNullableStr(row.resolved_at),
    resolvedBy: toNullableStr(row.resolved_by),
    resolutionNote: toNullableStr(row.resolution_note),
    delivery: parseDeliveryJson(row.delivery_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function rowToEvent(
  row: QuotaAlertEventRow | QuotaAlertEventJoinedRow,
): QuotaAlertEventItem {
  const joined = row as QuotaAlertEventJoinedRow;
  return {
    id: String(row.id),
    alertId: String(row.alert_id),
    alertTitle:
      typeof joined.alert_title === "string" ? joined.alert_title : undefined,
    metricKey:
      typeof joined.metric_key === "string" ? joined.metric_key : undefined,
    service: typeof joined.service === "string" ? joined.service : undefined,
    eventType: String(row.event_type),
    actor: toNullableStr(row.actor),
    message: String(row.message),
    metadata: safeJsonObject(row.metadata_json),
    createdAt: String(row.created_at),
  };
}

export function makeId(prefix: string): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `${prefix}_${c.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}

export function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  // Strip C0/C1 control characters except newline/tab, cap length.
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 32;
    if (code === 9 || code === 10 || code >= 32) out += ch;
    if (out.length >= maxLen) break;
  }
  return out.trim();
}

export const QUOTA_ALERT_SELECT_COLUMNS =
  "id, dedupe_key, alert_type, metric_key, scope, service, threshold_pct, usage_value, quota_value, usage_pct, severity, status, resolution_status, title, message, first_triggered_at, last_triggered_at, acknowledged_at, acknowledged_by, resolved_at, resolved_by, resolution_note, delivery_json, created_at, updated_at";

export const QUOTA_THRESHOLD_SELECT_COLUMNS =
  "metric_key, t50, t70, t85, t95, t100, enabled, updated_by, updated_at";

export const QUOTA_SYNC_STATE_SELECT_COLUMNS =
  "id, last_attempt_at, last_success_at, data_as_of, window_start, window_end, source, status, error_message, details_json";
