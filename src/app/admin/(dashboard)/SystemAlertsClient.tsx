"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/ui/Icon";
import { useToast } from "@/components/admin/ToastProvider";
import {
  formatMetricValue,
  formatPct,
  formatUtcTimestamp,
} from "@/lib/quota-catalog";
import type {
  AlertMutationResult,
  AlertsPage,
  DeliveryChannelResult,
  QuotaAlertEventItem,
  QuotaAlertItem,
} from "@/lib/quota-types";
import type { TestAlertResult } from "@/lib/quota-monitor";
import { alertStatusBadge, serviceBadge, severityBadge } from "./QuotaVisuals";

interface Filters {
  status: string;
  service: string;
  alertType: string;
}

function channelLabel(r: DeliveryChannelResult): { text: string; cls: string } {
  if (!r.attempted) {
    const reasonMap: Record<string, string> = {
      missing_resend_api_key: "RESEND_API_KEY not set",
      missing_from: "NOTIFICATION_FROM not set",
      no_recipients: "no recipients",
      not_configured: "webhook not configured",
    };
    const reasonText = r.reason ? (reasonMap[r.reason] ?? r.reason) : null;
    return {
      text: reasonText ? `Not sent: ${reasonText}` : "Not attempted",
      cls: "bg-steel-50 text-steel-600 border-steel-200",
    };
  }
  if (r.ok) {
    return { text: r.status ? `Delivered (HTTP ${r.status})` : "Delivered", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" };
  }
  return {
    text: `Failed (${r.reason ?? (r.status ? `HTTP ${r.status}` : "error")})`,
    cls: "bg-signal-50 text-signal-700 border-signal-100",
  };
}

function alertTypeLabel(t: string): string {
  if (t === "quota_threshold") return "Quota threshold";
  if (t === "worker_errors") return "Worker errors";
  if (t === "test") return "Test alert";
  return t;
}

function eventTypeBadge(t: string): string {
  switch (t) {
    case "triggered":
    case "retriggered":
      return "bg-signal-50 text-signal-700";
    case "escalated":
      return "bg-amber-50 text-amber-800";
    case "recovered":
    case "resolved":
      return "bg-emerald-50 text-emerald-700";
    case "acknowledged":
      return "bg-blue-50 text-blue-700";
    default:
      return "bg-steel-100 text-steel-600";
  }
}

function AlertCard({
  alert,
  actionId,
  onAcknowledge,
  onResolve,
  expanded,
  onToggleExpand,
}: {
  alert: QuotaAlertItem;
  actionId: string | null;
  onAcknowledge: (id: string) => void;
  onResolve: (id: string, note: string) => void;
  expanded: boolean;
  onToggleExpand: (id: string) => void;
}) {
  const [note, setNote] = useState("");
  const [showResolve, setShowResolve] = useState(false);
  const busy = actionId === alert.id;
  const isResolved = alert.resolutionStatus === "resolved";
  const delivery = alert.delivery;

  return (
    <article className={`card p-5 space-y-3 ${isResolved ? "opacity-90" : ""}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold">
          <span className={`rounded-full border px-2 py-0.5 uppercase tracking-[0.08em] ${serviceBadge(alert.service)}`}>
            {alert.service}
          </span>
          <span className="rounded-full border border-steel-200 bg-steel-50 px-2 py-0.5 text-steel-700">
            {alertTypeLabel(alert.alertType)}
          </span>
          <span className={`rounded-full border px-2 py-0.5 uppercase tracking-[0.06em] ${severityBadge(alert.severity)}`}>
            {alert.severity}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold">
          <span className={`rounded-full border px-2 py-0.5 ${alertStatusBadge(alert.status)}`}>
            {alert.status}
          </span>
          <span className={`rounded-full border px-2 py-0.5 ${isResolved ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-signal-100 bg-signal-50 text-signal-700"}`}>
            {alert.resolutionStatus}
          </span>
        </div>
      </div>

      <div>
        <h3 className="display-sm text-base text-navy-900">{alert.title}</h3>
        <p className="mt-1 text-xs leading-relaxed text-steel-600">{alert.message}</p>
      </div>

      <div className="grid grid-cols-2 gap-2 rounded-xl bg-steel-50 p-3 text-xs sm:grid-cols-4">
        <div>
          <p className="text-[10px] uppercase tracking-[0.08em] text-steel-500">Usage at trigger/update</p>
          <p className="mt-0.5 font-semibold text-navy-900 tabular-nums">{formatMetricValue(alert.usageValue, alert.unit)}</p>
        </div>
        <div>
          <p className="text-[10px] uppercase tracking-[0.08em] text-steel-500">Reference budget</p>
          <p className="mt-0.5 font-semibold text-navy-900 tabular-nums">{formatMetricValue(alert.quotaValue, alert.unit)}</p>
        </div>
        <div>
          <p className="text-[10px] uppercase tracking-[0.08em] text-steel-500">Usage %</p>
          <p className="mt-0.5 font-semibold text-navy-900 tabular-nums">{formatPct(alert.usagePct)}</p>
        </div>
        <div>
          <p className="text-[10px] uppercase tracking-[0.08em] text-steel-500">Crossed level</p>
          <p className="mt-0.5 font-semibold text-navy-900 tabular-nums">{alert.thresholdPct}%</p>
        </div>
      </div>

      <div className="grid gap-1.5 text-[11px] text-steel-600 sm:grid-cols-2">
        <p><span className="font-medium text-steel-700">Metric:</span> {alert.metricLabel} <span className="font-mono text-[10px] text-steel-500">({alert.metricKey} · {alert.scope})</span></p>
        <p><span className="font-medium text-steel-700">Last triggered:</span> {formatUtcTimestamp(alert.lastTriggeredAt)}</p>
        <p><span className="font-medium text-steel-700">First triggered:</span> {formatUtcTimestamp(alert.firstTriggeredAt)}</p>
        <p>
          <span className="font-medium text-steel-700">Acknowledged:</span>{" "}
          {alert.acknowledgedAt ? `${formatUtcTimestamp(alert.acknowledgedAt)} by ${alert.acknowledgedBy ?? "admin"}` : "Not acknowledged"}
        </p>
        {isResolved ? (
          <p className="sm:col-span-2">
            <span className="font-medium text-steel-700">Resolved:</span>{" "}
            {formatUtcTimestamp(alert.resolvedAt)} by {alert.resolvedBy ?? "system"}
            {alert.resolutionNote ? <span className="mt-0.5 block text-steel-700">Note: {alert.resolutionNote}</span> : null}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-steel-100 pt-3 text-[10px]">
        <span className="font-semibold uppercase tracking-[0.08em] text-steel-500">Notifications:</span>
        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700">Dashboard logged</span>
        {delivery ? (
          <>
            <span className={`rounded-full border px-2 py-0.5 font-medium ${channelLabel(delivery.email).cls}`} title={delivery.attemptedAt}>Email: {channelLabel(delivery.email).text}</span>
            <span className={`rounded-full border px-2 py-0.5 font-medium ${channelLabel(delivery.webhook).cls}`}>Webhook: {channelLabel(delivery.webhook).text}</span>
          </>
        ) : (
          <span className="rounded-full border border-steel-200 bg-steel-50 px-2 py-0.5 font-medium text-steel-600">
            External delivery outcome not recorded (non-notifying update or pre-delivery row)
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={isResolved || alert.status === "acknowledged" || actionId !== null}
          onClick={() => onAcknowledge(alert.id)}
        >
          {busy ? "Working…" : alert.status === "acknowledged" ? "Acknowledged" : "Acknowledge"}
        </button>
        {!isResolved ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={actionId !== null}
            onClick={() => setShowResolve((s) => !s)}
          >
            {showResolve ? "Cancel resolve" : "Resolve…"}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-outline btn-sm ml-auto"
          onClick={() => onToggleExpand(alert.id)}
        >
          {expanded ? "Hide history" : `History (${alert.events?.length ?? 0})`}
        </button>
      </div>

      {showResolve && !isResolved ? (
        <form
          className="space-y-2 rounded-xl border border-steel-200 bg-steel-50 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            onResolve(alert.id, note);
            setShowResolve(false);
          }}
        >
          <label className="block text-xs font-semibold text-navy-900" htmlFor={`resolve-note-${alert.id}`}>
            Resolution note (optional — recorded in alert history, no external notification sent)
          </label>
          <textarea
            id={`resolve-note-${alert.id}`}
            rows={2}
            maxLength={1000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. Verified traffic spike from planned campaign; no action needed."
            className="w-full rounded-xl border border-steel-200 bg-white px-3 py-2 text-xs text-navy-900 outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-200/60"
          />
          <div className="flex items-center gap-2">
            <button type="submit" className="btn btn-primary btn-sm" disabled={actionId !== null}>
              Confirm resolve
            </button>
            <span className="text-[11px] text-steel-500">Manual resolve suppresses duplicates until usage re-crosses after hysteresis/retrigger window.</span>
          </div>
        </form>
      ) : null}

      {expanded ? (
        <div className="rounded-xl border border-steel-200 bg-steel-25 p-3">
          <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-steel-500">
            Alert event timeline (up to {alert.events?.length ?? 0} most recent events)
          </p>
          {alert.events && alert.events.length > 0 ? (
            <ol className="space-y-2 border-l-2 border-steel-200 pl-3">
              {alert.events.map((ev) => (
                <li key={ev.id} className="text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${eventTypeBadge(ev.eventType)}`}>
                      {ev.eventType}
                    </span>
                    <span className="text-[10px] text-steel-500">{formatUtcTimestamp(ev.createdAt)}</span>
                    {ev.actor ? <span className="text-[10px] text-steel-500">· {ev.actor}</span> : null}
                  </div>
                  <p className="mt-0.5 text-steel-700">{ev.message}</p>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-xs text-steel-500">No timeline events found for this alert.</p>
          )}
        </div>
      ) : null}
    </article>
  );
}

export function SystemAlertsClient({
  initialData,
  initialFilters,
  isSuperadmin,
}: {
  initialData: AlertsPage;
  initialFilters: Filters;
  isSuperadmin: boolean;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [data, setData] = useState<AlertsPage>(initialData);
  const [filters, setFilters] = useState<Filters>(initialFilters);
  const [page, setPage] = useState<number>(initialData.page || 1);
  const [pageSize, setPageSize] = useState<number>(25);
  const [loading, setLoading] = useState(false);
  const [actionId, setActionId] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  async function fetchAlerts(nextFilters: Filters, nextPage: number, nextSize: number, quiet = false) {
    if (!quiet) setLoading(true);
    try {
      const qs = new URLSearchParams({
        page: String(nextPage),
        pageSize: String(nextSize),
        status: nextFilters.status,
        service: nextFilters.service,
        alertType: nextFilters.alertType,
      });
      const res = await fetch(`/api/admin/system-alerts?${qs.toString()}`, {
        credentials: "include",
        cache: "no-store",
      });
      const body = (await res.json().catch(() => null)) as AlertsPage | null;
      if (!body || !Array.isArray(body.items)) {
        toast("error", "Could not load alerts", `HTTP ${res.status}`);
        return;
      }
      setData(body);
      if (body.message && !body.monitoringAvailable) {
        toast("warning", "Alert storage unavailable", body.message);
      }
      // Keep URL shareable without a server round-trip or polling.
      const url = new URL(window.location.href);
      url.searchParams.set("status", nextFilters.status);
      url.searchParams.set("service", nextFilters.service);
      url.searchParams.set("alertType", nextFilters.alertType);
      window.history.replaceState(null, "", url.toString());
    } catch {
      toast("error", "Network error", "Could not fetch alerts from the server.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }

  function applyFilters(next: Filters, nextPage = 1) {
    setFilters(next);
    setPage(nextPage);
    void fetchAlerts(next, nextPage, pageSize);
  }

  function toggleExpand(id: string) {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  async function acknowledge(id: string) {
    if (actionId) return;
    setActionId(id);
    try {
      const res = await fetch(`/api/admin/system-alerts/${encodeURIComponent(id)}/acknowledge`, {
        method: "POST",
        credentials: "include",
      });
      const body = (await res.json().catch(() => null)) as AlertMutationResult | null;
      if (body?.ok) {
        toast("success", body.changed === false ? "Already acknowledged" : "Alert acknowledged", body.message);
      } else {
        toast("error", "Could not acknowledge", body?.message ?? `HTTP ${res.status}`);
      }
      await fetchAlerts(filters, page, pageSize, true);
      router.refresh();
    } catch {
      toast("error", "Network error", "Could not reach the acknowledge endpoint.");
    } finally {
      setActionId(null);
    }
  }

  async function resolve(id: string, note: string) {
    if (actionId) return;
    setActionId(id);
    try {
      const res = await fetch(`/api/admin/system-alerts/${encodeURIComponent(id)}/resolve`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note }),
      });
      const body = (await res.json().catch(() => null)) as AlertMutationResult | null;
      if (body?.ok) {
        toast("success", body.changed === false ? "Already resolved" : "Alert resolved", body.message);
      } else {
        toast("error", "Could not resolve", body?.message ?? `HTTP ${res.status}`);
      }
      await fetchAlerts(filters, page, pageSize, true);
      router.refresh();
    } catch {
      toast("error", "Network error", "Could not reach the resolve endpoint.");
    } finally {
      setActionId(null);
    }
  }

  async function sendTestAlert() {
    if (testing) return;
    setTesting(true);
    try {
      const res = await fetch("/api/admin/system-alerts/test", {
        method: "POST",
        credentials: "include",
      });
      const body = (await res.json().catch(() => null)) as TestAlertResult | null;
      if (body && typeof body.message === "string") {
        const d = body.delivery;
        const detail = d
          ? `Email: ${channelLabel(d.email).text} · Webhook: ${channelLabel(d.webhook).text}`
          : undefined;
        const title = body.ok ? (body.deliveryOk === false ? "Test alert recorded (check delivery)" : "Test alert sent") : "Test alert failed";
        const toastType = !body.ok ? "error" : body.deliveryOk === false ? "warning" : "success";
        toast(toastType, title, detail ? `${body.message} — ${detail}` : body.message);
        if (body.ok) {
          // Show unresolved alerts on page 1 so the freshly inserted test alert is visible.
          const reset: Filters = { status: "unresolved", service: "all", alertType: "all" };
          setFilters(reset);
          setPage(1);
          if (body.alertId) setExpandedIds((prev) => ({ ...prev, [body.alertId!]: true }));
          await fetchAlerts(reset, 1, pageSize, true);
          router.refresh();
        }
      } else {
        toast("error", "Test alert failed", `HTTP ${res.status}`);
      }
    } catch {
      toast("error", "Network error", "Could not reach the test alert endpoint.");
    } finally {
      setTesting(false);
    }
  }

  const recentEvents: QuotaAlertEventItem[] = data.recentEvents ?? [];

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <span className="eyebrow mb-2 flex items-center gap-2">
            <Icon name="bell" size={14} strokeWidth={1.8} />
            System
          </span>
          <h1 className="display text-3xl text-navy-900 sm:text-4xl">System Alerts</h1>
          <p className="mt-2 max-w-3xl text-sm text-steel-600">
            Quota threshold crossings, escalations, recoveries, hysteresis and acknowledgement/resolution history.
            Alerts are raised by the 15-minute cron or manual refresh and deduplicated per metric and scope — external notifications are sent only on trigger, escalation, retrigger and auto-recovery.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Link href="/admin/system-usage" className="btn btn-outline btn-sm">
            <span className="flex items-center gap-2">
              <Icon name="gauge" size={14} />
              System Usage
            </span>
          </Link>
          {isSuperadmin && data.monitoringAvailable ? (
            <button type="button" className="btn btn-primary btn-sm" disabled={testing} onClick={sendTestAlert}>
              {testing ? "Sending test…" : "Send test alert"}
            </button>
          ) : null}
        </div>
      </header>

      {!data.monitoringAvailable ? (
        <div className="card border-amber-200 bg-amber-50/50 p-5">
          <h2 className="display-sm text-base text-navy-900">Alert storage is not available in this runtime</h2>
          <p className="mt-2 text-sm text-steel-700">{data.message ?? "D1 binding or monitoring migration 0002 is missing."}</p>
          <p className="mt-2 text-xs text-steel-600">
            When running on Vercel/Neon this is expected. On Cloudflare, bind D1 as <code className="rounded bg-white/80 px-1 py-0.5">DB</code> and apply{" "}
            <code className="rounded bg-white/80 px-1 py-0.5">database/migrations/0002_monitoring_and_cache.sql</code>.
          </p>
        </div>
      ) : (
        <>
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { key: "unresolved", label: "Unresolved", value: data.counts.unresolved, activeCls: "border-signal-500 ring-2 ring-signal-100" },
              { key: "active", label: "Active (unacked)", value: data.counts.active, activeCls: "border-signal-500 ring-2 ring-signal-100" },
              { key: "acknowledged", label: "Acknowledged", value: data.counts.acknowledged, activeCls: "border-amber-500 ring-2 ring-amber-100" },
              { key: "resolved", label: "Resolved", value: data.counts.resolved, activeCls: "border-emerald-500 ring-2 ring-emerald-100" },
            ].map((pill) => {
              const selected = filters.status === pill.key;
              return (
                <button
                  key={pill.key}
                  type="button"
                  onClick={() => applyFilters({ ...filters, status: pill.key }, 1)}
                  className={`card p-4 text-left transition ${selected ? pill.activeCls : "hover:border-brand-200"}`}
                >
                  <p className="text-xs font-medium text-steel-600">{pill.label}</p>
                  <p className="display mt-1 text-2xl text-navy-900 tabular-nums">{pill.value}</p>
                  <p className="mt-0.5 text-[10px] text-steel-500">{selected ? "Filter active · click to show" : "Click to filter"}</p>
                </button>
              );
            })}
          </section>

          <div className="grid items-start gap-6 xl:grid-cols-3">
            <div className="space-y-4 xl:col-span-2">
              <section className="card space-y-3 p-4">
                <div className="grid gap-3 sm:grid-cols-3">
                  <label className="block text-xs">
                    <span className="mb-1 block font-semibold text-navy-900">Status</span>
                    <select
                      value={filters.status}
                      onChange={(e) => applyFilters({ ...filters, status: e.target.value }, 1)}
                      className="w-full rounded-xl border border-steel-200 bg-white px-3 py-2 text-xs text-navy-900 outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-200/60"
                    >
                      <option value="unresolved">Unresolved (all open)</option>
                      <option value="active">Active (unacknowledged)</option>
                      <option value="acknowledged">Acknowledged</option>
                      <option value="resolved">Resolved</option>
                      <option value="all">All statuses</option>
                    </select>
                  </label>
                  <label className="block text-xs">
                    <span className="mb-1 block font-semibold text-navy-900">Service</span>
                    <select
                      value={filters.service}
                      onChange={(e) => applyFilters({ ...filters, service: e.target.value }, 1)}
                      className="w-full rounded-xl border border-steel-200 bg-white px-3 py-2 text-xs text-navy-900 outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-200/60"
                    >
                      <option value="all">All services</option>
                      <option value="D1">D1</option>
                      <option value="Workers">Workers</option>
                      <option value="R2">R2</option>
                    </select>
                  </label>
                  <label className="block text-xs">
                    <span className="mb-1 block font-semibold text-navy-900">Alert type</span>
                    <select
                      value={filters.alertType}
                      onChange={(e) => applyFilters({ ...filters, alertType: e.target.value }, 1)}
                      className="w-full rounded-xl border border-steel-200 bg-white px-3 py-2 text-xs text-navy-900 outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-200/60"
                    >
                      <option value="all">All types</option>
                      <option value="quota_threshold">Quota threshold</option>
                      <option value="worker_errors">Worker errors (opt-in)</option>
                      <option value="test">Test alert</option>
                    </select>
                  </label>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-steel-600">
                  <span>
                    {loading ? "Loading alerts…" : `${data.total} matching alert${data.total === 1 ? "" : "s"}`} · Page {data.totalPages > 0 ? data.page : 0} of {data.totalPages}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs">
                      <span className="text-steel-500">Per page</span>
                      <select
                        value={pageSize}
                        onChange={(e) => {
                          const nextSize = Number(e.target.value);
                          setPageSize(nextSize);
                          setPage(1);
                          void fetchAlerts(filters, 1, nextSize);
                        }}
                        className="rounded-lg border border-steel-200 bg-white px-2 py-1 text-xs text-navy-900 outline-none"
                      >
                        <option value={10}>10</option>
                        <option value={25}>25</option>
                        <option value={50}>50</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      disabled={loading || page <= 1}
                      onClick={() => {
                        const nextPage = Math.max(1, page - 1);
                        setPage(nextPage);
                        void fetchAlerts(filters, nextPage, pageSize);
                      }}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      disabled={loading || page >= data.totalPages}
                      onClick={() => {
                        const nextPage = Math.min(data.totalPages, page + 1);
                        setPage(nextPage);
                        void fetchAlerts(filters, nextPage, pageSize);
                      }}
                    >
                      Next
                    </button>
                  </div>
                </div>
              </section>

              {data.items.length === 0 ? (
                <div className="card p-8 text-center">
                  <p className="display-sm text-lg text-navy-900">No alerts match this filter</p>
                  <p className="mt-1 text-xs text-steel-600">
                    {filters.status === "unresolved"
                      ? "There are no unresolved alerts right now. Switch Status to “All statuses” to browse alert history."
                      : "Try a broader status, service or type filter."}
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {data.items.map((alert) => (
                    <AlertCard
                      key={alert.id}
                      alert={alert}
                      actionId={actionId}
                      onAcknowledge={acknowledge}
                      onResolve={resolve}
                      expanded={Boolean(expandedIds[alert.id])}
                      onToggleExpand={toggleExpand}
                    />
                  ))}
                </div>
              )}
            </div>

            <aside className="card p-5 space-y-4">
              <div>
                <h2 className="display-sm text-base text-navy-900">Recent alert activity</h2>
                <p className="mt-1 text-xs text-steel-500">Latest 40 audit events across all alerts (newest first). Includes trigger, escalation, acknowledgement, recovery and notification outcomes.</p>
              </div>
              {recentEvents.length === 0 ? (
                <p className="text-xs text-steel-500">No alert events recorded yet.</p>
              ) : (
                <ol className="max-h-[46rem] space-y-3 overflow-y-auto pr-1">
                  {recentEvents.map((ev) => (
                    <li key={ev.id} className="rounded-lg border border-steel-100 bg-steel-50/70 p-3 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${eventTypeBadge(ev.eventType)}`}>
                          {ev.eventType}
                        </span>
                        {ev.service ? (
                          <span className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${serviceBadge(ev.service)}`}>{ev.service}</span>
                        ) : null}
                        <span className="ml-auto text-[10px] text-steel-500">{formatUtcTimestamp(ev.createdAt)}</span>
                      </div>
                      <p className="mt-1.5 leading-relaxed text-steel-700">{ev.message}</p>
                      {ev.actor ? <p className="mt-1 text-[10px] text-steel-500">By: {ev.actor}</p> : null}
                    </li>
                  ))}
                </ol>
              )}
              <div className="rounded-lg border border-steel-200 bg-white p-3 text-[11px] leading-relaxed text-steel-600">
                <p className="font-semibold text-navy-900">Deduplication &amp; hysteresis rules</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4">
                  <li>One open alert row per <code className="font-mono">metric:scope</code> key.</li>
                  <li>Higher crossed level escalates in place and notifies once.</li>
                  <li>Recovery only below <code className="font-mono">threshold − 5</code> pct points.</li>
                  <li>Manual resolve/retrigger within 24h logs <code className="font-mono">retriggered</code> if usage crosses again.</li>
                  <li>Failed analytics syncs never recover open alerts and never write zeros.</li>
                </ul>
              </div>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
