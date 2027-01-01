/**
 * External alert delivery (email via Resend REST API + optional webhook) for
 * the quota monitor.
 *
 * Uses ONLY global `fetch` and `AbortSignal.timeout` — NO Resend SDK, NO
 * `lib/email` imports (those pull Node/`server-only` dependencies and are
 * unavailable inside the Worker `scheduled` cron context).
 *
 * Secrets are read `env.X` first, `process.env.X` second.
 * NEVER logs or stores recipient email addresses or tokens in D1 `delivery_json`.
 */

import type { D1DatabaseLike, RuntimeEnv } from "./d1";
import type { DeliverySummary } from "./quota-types";
import { bindStmt, executeStatements } from "./quota-sql";
import { makeId } from "./quota-types";

export function readEnvString(
  env: RuntimeEnv | null | undefined,
  key: string,
): string {
  const direct = env?.[key];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  if (typeof process !== "undefined" && process.env) {
    const fallback = process.env[key];
    if (typeof fallback === "string" && fallback.trim()) return fallback.trim();
  }
  return "";
}

export interface QuotaNotificationItem {
  alertId: string;
  kind:
    | "triggered"
    | "retriggered"
    | "escalated"
    | "recovered"
    | "test";
  title: string;
  message: string;
  metricLabel: string;
  service: string;
  severity: string;
  usagePct: number;
  thresholdPct: number;
  usageFormatted: string;
  quotaFormatted: string;
  windowLabel: string;
  windowStart: string;
  windowEnd: string;
  measurementNote: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseRecipientList(raw: string): string[] {
  const set = new Set<string>();
  for (const part of raw.split(/[,;\s]+/)) {
    const email = part.trim().toLowerCase();
    if (email && EMAIL_RE.test(email) && email.length <= 254) set.add(email);
  }
  return Array.from(set);
}

/**
 * Recipients come from ALERT_EMAIL_TO first. Only when unset AND Resend is
 * configured do we fall back to active admin/superadmin rows in `admin_users`
 * (checking `disabled_at IS NULL` — verified column in 0001_init.sql).
 * Email addresses are used only in memory for the Resend `to` field and are
 * NEVER written to logs or `delivery_json`.
 */
export async function resolveAlertEmailRecipients(
  env: RuntimeEnv | null | undefined,
  db: D1DatabaseLike | null,
): Promise<string[]> {
  const explicit = parseRecipientList(readEnvString(env, "ALERT_EMAIL_TO"));
  if (explicit.length > 0) return explicit.slice(0, 20);
  if (!db || !readEnvString(env, "RESEND_API_KEY")) return [];

  try {
    const result = await bindStmt(
      db,
      "SELECT email FROM admin_users WHERE role IN ('admin', 'superadmin') AND disabled_at IS NULL LIMIT 10",
      [],
    ).all<{ email?: unknown }>();
    const emails = (result.results ?? [])
      .map((r) => (typeof r.email === "string" ? r.email.trim().toLowerCase() : ""))
      .filter((e) => EMAIL_RE.test(e));
    return Array.from(new Set(emails)).slice(0, 10);
  } catch {
    // Never surface DB error strings here (could contain SQL details).
    return [];
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function resolveDashboardAlertsUrl(
  env: RuntimeEnv | null | undefined,
): string {
  const explicit = readEnvString(env, "ADMIN_DASHBOARD_URL");
  if (explicit) {
    try {
      const u = new URL(explicit);
      if (u.protocol === "https:" || u.protocol === "http:") {
        return `${u.origin}/admin/system-alerts`;
      }
    } catch {
      /* fall through */
    }
  }
  const stagingAdmin = readEnvString(env, "STAGING_ADMIN_HOST");
  if (stagingAdmin && !stagingAdmin.includes("/")) {
    return `https://${stagingAdmin}/admin/system-alerts`;
  }
  return "https://app.indtecexpo.com/admin/system-alerts";
}

const KIND_LABEL: Record<QuotaNotificationItem["kind"], string> = {
  triggered: "Triggered",
  retriggered: "Re-triggered",
  escalated: "Escalated",
  recovered: "Recovered / Auto-resolved",
  test: "Test alert",
};

function buildEmailContent(
  items: QuotaNotificationItem[],
  dashboardUrl: string,
  nowIso: string,
): { subject: string; text: string; html: string } {
  const first = items[0];
  const hasCritical = items.some((i) => i.severity === "critical");
  const tag = hasCritical ? "CRITICAL" : "QUOTA ALERT";
  const subject =
    items.length === 1
      ? `[INDTEC EXPO ${tag}] ${first.kind === "recovered" ? "Recovered: " : ""}${first.metricLabel} at ${first.usagePct.toFixed(1)}%`
      : `[INDTEC EXPO ${tag}] ${items.length} quota alert update(s)`;

  const lines: string[] = [
    "INDTEC EXPO 2027 — Cloudflare Quota Monitor",
    `Sent at: ${nowIso}`,
    `Dashboard: ${dashboardUrl}`,
    "",
  ];
  for (const item of items) {
    lines.push(
      `[${KIND_LABEL[item.kind]}] ${item.title}`,
      `Service: ${item.service} | Metric: ${item.metricLabel} | Severity: ${item.severity.toUpperCase()}`,
      `Usage: ${item.usageFormatted} of Free budget ${item.quotaFormatted} (${item.usagePct.toFixed(2)}%)`,
      `Threshold level: ${item.thresholdPct}% | Window: ${item.windowLabel}`,
      `Measurement window: ${item.windowStart} -> ${item.windowEnd} (UTC)`,
      `Note: ${item.measurementNote}`,
      item.message,
      "",
    );
  }
  lines.push(
    "Thresholds can be tuned per metric on /admin/system-usage (superadmin). Hysteresis: 5 percentage points below the active alert threshold before step-down or auto-recovery.",
  );
  const text = lines.join("\n");

  const cards = items
    .map(
      (item) => `<div style="border:1px solid #e2e8f0;border-left:4px solid ${
        item.severity === "critical"
          ? "#D9232E"
          : item.severity === "warning"
            ? "#E2711D"
            : item.kind === "recovered"
              ? "#0F9D58"
              : "#1470DC"
      };border-radius:8px;padding:14px 16px;margin-bottom:12px;background:#fff;">
  <p style="margin:0 0 6px;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#475569;">${escapeHtml(KIND_LABEL[item.kind])} · ${escapeHtml(item.service)} · ${escapeHtml(item.severity)}</p>
  <h2 style="margin:0 0 8px;font-size:16px;color:#0f172a;">${escapeHtml(item.title)}</h2>
  <table style="font-size:13px;color:#1e293b;border-collapse:collapse;">
    <tr><td style="padding:2px 12px 2px 0;color:#64748b;">Current usage</td><td style="padding:2px 0;"><strong>${escapeHtml(item.usageFormatted)}</strong> (${item.usagePct.toFixed(2)}%)</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#64748b;">Free budget</td><td style="padding:2px 0;">${escapeHtml(item.quotaFormatted)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#64748b;">Alert level</td><td style="padding:2px 0;">${item.thresholdPct}% threshold</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#64748b;">Window</td><td style="padding:2px 0;">${escapeHtml(item.windowLabel)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0;color:#64748b;">Measured (UTC)</td><td style="padding:2px 0;">${escapeHtml(item.windowStart)} → ${escapeHtml(item.windowEnd)}</td></tr>
  </table>
  <p style="margin:8px 0 0;font-size:12px;color:#475569;">${escapeHtml(item.measurementNote)}</p>
</div>`,
    )
    .join("\n");

  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<div style="max-width:640px;margin:0 auto;">
  <h1 style="font-size:20px;color:#0f172a;margin:0 0 6px;">INDTEC EXPO 2027 — Cloudflare Quota Monitor</h1>
  <p style="font-size:12px;color:#64748b;margin:0 0 20px;">Checked ${escapeHtml(nowIso)} (UTC)</p>
  ${cards}
  <p style="font-size:13px;margin:20px 0 8px;"><a href="${escapeHtml(dashboardUrl)}" style="color:#1470DC;font-weight:600;">Open System Alerts dashboard →</a></p>
  <p style="font-size:11px;color:#64748b;line-height:1.5;">Alerts fire at configurable 50/70/85/95/100% levels. To prevent notification spam, acknowledged/active alerts are deduplicated and only escalate upward or recover after dropping 5 percentage points below their active threshold.</p>
</div></body></html>`;

  return { subject, text, html };
}

function reasonCode(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || /timeout|aborted/i.test(err.message)) {
      return "timeout_after_8s";
    }
  }
  return "network_error";
}

/**
 * Sends at most ONE summary email (via Resend REST) and ONE webhook POST per
 * call, covering all items passed in. Never throws — every outcome is returned
 * in a `DeliverySummary` with no secrets or recipient addresses.
 */
export async function deliverQuotaNotifications(input: {
  env: RuntimeEnv | null | undefined;
  db: D1DatabaseLike | null;
  items: QuotaNotificationItem[];
  nowIso: string;
}): Promise<DeliverySummary> {
  const { env, db, items, nowIso } = input;
  const summary: DeliverySummary = {
    attemptedAt: nowIso,
    dashboard: { ok: true },
    email: { attempted: false, ok: false, reason: "not_attempted" },
    webhook: { attempted: false, ok: false, reason: "not_configured" },
  };
  if (items.length === 0) {
    summary.email.reason = "no_notifications";
    return summary;
  }

  const dashboardUrl = resolveDashboardAlertsUrl(env);

  // ---------------- Resend email (REST) ----------------
  const resendKey = readEnvString(env, "RESEND_API_KEY");
  const fromAddr = readEnvString(env, "NOTIFICATION_FROM");
  if (!resendKey) {
    summary.email = { attempted: false, ok: false, reason: "missing_resend_api_key" };
  } else if (!fromAddr) {
    summary.email = { attempted: false, ok: false, reason: "missing_from" };
  } else {
    const recipients = await resolveAlertEmailRecipients(env, db);
    if (recipients.length === 0) {
      summary.email = { attempted: false, ok: false, reason: "no_recipients" };
    } else {
      const { subject, text, html } = buildEmailContent(
        items,
        dashboardUrl,
        nowIso,
      );
      try {
        const response = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${resendKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: fromAddr,
            to: recipients,
            subject,
            text,
            html,
          }),
          signal: AbortSignal.timeout(8_000),
        });
        summary.email = response.ok
          ? { attempted: true, ok: true, status: response.status }
          : {
              attempted: true,
              ok: false,
              status: response.status,
              reason: `http_${response.status}`,
            };
      } catch (err) {
        summary.email = {
          attempted: true,
          ok: false,
          reason: reasonCode(err),
        };
      }
    }
  }

  // ---------------- Optional webhook ----------------
  const webhookUrl = readEnvString(env, "NOTIFICATION_WEBHOOK_URL");
  if (webhookUrl) {
    let validUrl = false;
    try {
      const parsed = new URL(webhookUrl);
      validUrl = parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      validUrl = false;
    }
    if (!validUrl) {
      summary.webhook = {
        attempted: false,
        ok: false,
        reason: "invalid_webhook_url",
      };
    } else {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      const webhookToken = readEnvString(env, "NOTIFICATION_WEBHOOK_TOKEN");
      if (webhookToken) headers.Authorization = `Bearer ${webhookToken}`;
      try {
        const response = await fetch(webhookUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            source: "indtec-expo-quota-monitor",
            type: "quota_alert_notification",
            sentAt: nowIso,
            dashboardUrl,
            alerts: items.map((item) => ({
              alertId: item.alertId,
              kind: item.kind,
              title: item.title,
              severity: item.severity,
              service: item.service,
              metricLabel: item.metricLabel,
              usagePct: Number(item.usagePct.toFixed(4)),
              thresholdPct: item.thresholdPct,
              usageValueFormatted: item.usageFormatted,
              freeQuotaFormatted: item.quotaFormatted,
              windowLabel: item.windowLabel,
              windowStart: item.windowStart,
              windowEnd: item.windowEnd,
              message: item.message,
              measurementNote: item.measurementNote,
            })),
          }),
          signal: AbortSignal.timeout(8_000),
        });
        summary.webhook = response.ok
          ? { attempted: true, ok: true, status: response.status }
          : {
              attempted: true,
              ok: false,
              status: response.status,
              reason: `http_${response.status}`,
            };
      } catch (err) {
        summary.webhook = {
          attempted: true,
          ok: false,
          reason: reasonCode(err),
        };
      }
    }
  }

  return summary;
}

function channelLabel(
  label: string,
  r: { attempted: boolean; ok: boolean; status?: number; reason?: string },
): string {
  if (r.ok) return `${label} delivered${r.status ? ` (HTTP ${r.status})` : ""}`;
  if (r.attempted) return `${label} failed (${r.reason ?? "unknown"})`;
  return `${label} skipped (${r.reason ?? "not_configured"})`;
}

/**
 * Persists `delivery_json` on the affected alerts and appends one
 * `notification` event per alert. Never blocks or throws if D1 write fails.
 */
export async function recordDeliveryOutcomes(
  db: D1DatabaseLike | null,
  summary: DeliverySummary,
  alertIds: string[],
  eventTypeNote: string,
): Promise<void> {
  if (!db || alertIds.length === 0) return;
  const json = JSON.stringify(summary);
  const label = `${channelLabel("Email", summary.email)}; ${channelLabel("Webhook", summary.webhook)} (${eventTypeNote})`;
  const statements = [];
  for (const alertId of alertIds) {
    statements.push(
      bindStmt(
        db,
        "UPDATE quota_alerts SET delivery_json = ?1 WHERE id = ?2",
        [json, alertId],
      ),
      bindStmt(
        db,
        "INSERT INTO quota_alert_events (id, alert_id, event_type, actor, message, metadata_json, created_at) VALUES (?1, ?2, 'notification', 'system', ?3, ?4, ?5)",
        [
          makeId("qev"),
          alertId,
          label.slice(0, 500),
          JSON.stringify({
            emailOk: summary.email.ok,
            emailReason: summary.email.reason ?? null,
            webhookOk: summary.webhook.ok,
            webhookReason: summary.webhook.reason ?? null,
          }),
          summary.attemptedAt,
        ],
      ),
    );
  }
  try {
    await executeStatements(db, statements);
  } catch {
    /* recording delivery metadata is best-effort; never throw into cron */
  }
}
