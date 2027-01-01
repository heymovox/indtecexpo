"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/ui/Icon";
import { useToast } from "@/components/admin/ToastProvider";
import {
  formatBytes,
  formatMetricValue,
  formatNumber,
  formatPct,
  formatUtcTimestamp,
} from "@/lib/quota-catalog";
import type { QuotaMetricCard, UsageSnapshot } from "@/lib/quota-types";
import type { RunQuotaChecksResult } from "@/lib/quota-types";
import { ThresholdEditor } from "./ThresholdEditor";
import { SystemUsageDetails } from "./SystemUsageDetails";
import { QuotaBar, Sparkline, serviceBadge, warningBadge } from "./QuotaVisuals";

function syncStatusBadge(status: string): { label: string; cls: string } {
  switch (status) {
    case "ok":
      return { label: "Healthy", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" };
    case "not_configured":
      return { label: "Analytics token not configured", cls: "bg-amber-50 text-amber-800 border-amber-200" };
    case "error":
      return { label: "Last sync failed", cls: "bg-signal-50 text-signal-700 border-signal-100" };
    default:
      return { label: "Never synced", cls: "bg-steel-100 text-steel-600 border-steel-200" };
  }
}

function QuotaCard({ card }: { card: QuotaMetricCard }) {
  const badge = warningBadge(card.warningStatus);
  const ticks = card.thresholds
    ? [card.thresholds.t50, card.thresholds.t70, card.thresholds.t85, card.thresholds.t95]
    : [50, 70, 85, 95];
  const histValues = card.history.map((h) => h.used);

  return (
    <article className="card flex flex-col justify-between p-5 space-y-3">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] ${serviceBadge(card.def.service)}`}>
              {card.def.service}
            </span>
            <span className="inline-flex items-center rounded-full border border-steel-200 bg-steel-50 px-2 py-0.5 text-[10px] font-medium text-steel-600">
              {card.scope === "app" ? "This app DB" : "Account-wide"}
            </span>
          </div>
          <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}>
            {badge.label}
          </span>
        </div>

        <div>
          <h3 className="display-sm text-base text-navy-900">{card.def.label}</h3>
          <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="display text-2xl text-navy-900 tabular-nums">
              {formatMetricValue(card.used, card.def.unit)}
            </span>
            <span className="text-sm font-semibold text-steel-600 tabular-nums">
              {card.usagePct !== null ? `${formatPct(card.usagePct)} of Free` : "no reading"}
            </span>
          </div>
        </div>

        <QuotaBar pct={card.usagePct} ticks={ticks} color={badge.barColor} />

        <div className="grid grid-cols-2 gap-2 rounded-lg bg-steel-50 p-2.5 text-xs">
          <div>
            <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Free budget</p>
            <p className="mt-0.5 font-semibold text-navy-900 tabular-nums">{formatMetricValue(card.quota, card.def.unit)}</p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Remaining</p>
            <p className={`mt-0.5 font-semibold tabular-nums ${card.remaining !== null && card.remaining < 0 ? "text-signal-600" : "text-navy-900"}`}>
              {card.remaining !== null ? formatMetricValue(card.remaining, card.def.unit) : "—"}
            </p>
          </div>
        </div>

        {histValues.length >= 2 ? (
          <div>
            <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Daily history (last {histValues.length} recorded days, UTC)</p>
            <Sparkline values={histValues} color={badge.barColor} label={`${card.def.shortLabel} daily usage sparkline`} />
          </div>
        ) : null}

        {card.thresholds ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-steel-600">
            <span>
              Alert levels: <strong className="text-navy-900">{card.thresholds.t50}/{card.thresholds.t70}/{card.thresholds.t85}/{card.thresholds.t95}/{card.thresholds.t100}%</strong>
            </span>
            <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${card.enabled ? "bg-emerald-50 text-emerald-700" : "bg-steel-100 text-steel-500"}`}>
              {card.enabled ? "Alerts on" : "Alerts muted"}
            </span>
          </div>
        ) : (
          <p className="text-[11px] text-steel-500">Informational gauge — tracked for history, not a separate threshold alert.</p>
        )}

        {card.def.paidIncluded !== null ? (
          <div className="rounded-lg border border-steel-200 bg-white p-2.5 text-[11px] leading-relaxed text-steel-600">
            <p className="font-semibold text-navy-900">
              Workers Paid plan reference: {formatMetricValue(card.def.paidIncluded, card.def.unit)}{" "}
              <span className="font-normal text-steel-500">({card.def.paidWindowLabel})</span>
            </p>
            <p className="mt-0.5">{card.def.overageBehavior}</p>
          </div>
        ) : (
          <p className="text-[11px] leading-relaxed text-steel-600">{card.def.overageBehavior}</p>
        )}
      </div>

      <div className="space-y-1.5 border-t border-steel-100 pt-3 text-[11px] text-steel-500">
        <p><span className="font-medium text-steel-600">Window:</span> {card.windowLabel}</p>
        <p>
          <span className="font-medium text-steel-600">Measured window:</span>{" "}
          {card.windowStart ? formatUtcTimestamp(card.windowStart) : "—"} → {card.windowEnd ? formatUtcTimestamp(card.windowEnd) : "—"}
        </p>
        <p><span className="font-medium text-steel-600">Source:</span> {card.sourceLabel}</p>
        <details className="pt-1">
          <summary className="cursor-pointer font-medium text-brand-700 hover:underline">Measurement notes &amp; paid overage</summary>
          <p className="mt-1 leading-relaxed text-steel-600">{card.measurementNote}</p>
          <p className="mt-1 leading-relaxed text-steel-600">{card.def.description}</p>
        </details>
      </div>
    </article>
  );
}

export function SystemUsageClient({
  snapshot,
  isSuperadmin,
}: {
  snapshot: UsageSnapshot;
  isSuperadmin: boolean;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const s = snapshot.sync;
  const sb = syncStatusBadge(s.status);

  async function refreshNow() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const res = await fetch("/api/admin/system-usage/refresh", {
        method: "POST",
        credentials: "include",
      });
      const data = (await res.json().catch(() => null)) as RunQuotaChecksResult | null;
      if (data && typeof data.message === "string") {
        if (data.skipped) {
          toast("info", "Sync skipped (60s guard)", data.message);
        } else if (data.ok) {
          toast("success", "Quota check finished", data.message);
        } else if (data.reason === "not_configured") {
          toast("warning", "Analytics token not configured", data.message);
        } else {
          toast("error", "Quota check failed", data.message);
        }
      } else {
        toast(res.ok ? "success" : "error", res.ok ? "Quota check requested" : "Refresh failed", `HTTP ${res.status}`);
      }
      router.refresh();
    } catch {
      toast("error", "Network error", "Could not reach the refresh endpoint. Please try again.");
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <span className="eyebrow mb-2 flex items-center gap-2">
            <Icon name="gauge" size={14} strokeWidth={1.8} />
            System
          </span>
          <h1 className="display text-3xl text-navy-900 sm:text-4xl">System Usage</h1>
          <p className="mt-2 max-w-3xl text-sm text-steel-600">
            Cloudflare D1, Workers and R2 usage against Free-plan budgets, with Workers Paid monthly inclusions shown alongside.
            This page renders only stored D1 readings and never calls Cloudflare GraphQL on page load — sync runs on the 15-minute cron or via Refresh.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Link href="/admin/system-alerts" className="btn btn-outline btn-sm">
            <span className="flex items-center gap-2">
              <Icon name="bell" size={14} />
              Alerts{snapshot.counts.unresolved > 0 ? ` (${snapshot.counts.unresolved})` : ""}
            </span>
          </Link>
          {snapshot.d1Bound && snapshot.monitoringAvailable ? (
            <button type="button" className="btn btn-primary btn-sm" disabled={refreshing} onClick={refreshNow}>
              {refreshing ? "Checking quotas…" : "Refresh from Cloudflare"}
            </button>
          ) : null}
        </div>
      </header>

      {!snapshot.monitoringAvailable ? (
        <div className="card border-amber-200 bg-amber-50/50 p-5">
          <h2 className="display-sm text-base text-navy-900">Quota monitoring is not active in this runtime</h2>
          <p className="mt-2 text-sm text-steel-700">{snapshot.unavailableReason ?? "Monitoring storage is unavailable."}</p>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-steel-600">
            <li>D1 binding present: <strong>{snapshot.d1Bound ? "yes" : "no"}</strong></li>
            <li>Schema migration 0002 missing: <strong>{snapshot.schemaMissing ? "yes" : "no"}</strong></li>
            <li>Analytics credentials configured: <strong>{snapshot.analyticsConfigured ? "yes" : "no"}</strong></li>
          </ul>
          {snapshot.appDbSizeBytes !== null ? (
            <p className="mt-3 text-xs font-medium text-navy-900">
              Live size of THIS D1 database right now (meta.size_after): {formatBytes(snapshot.appDbSizeBytes)} ({formatMetricValue(snapshot.appDbSizeBytes, "bytes")}) — still measured exactly on this page load.
            </p>
          ) : null}
          <p className="mt-3 text-xs text-steel-600">
            On Vercel/Neon (DATABASE_DRIVER unset or neon), application data continues to use Neon and these pages intentionally show this notice instead of attempting cross-provider queries.
          </p>
        </div>
      ) : (
        <>
          <section className="card space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="display-sm text-lg text-navy-900">Sync &amp; measurement status</h2>
                <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${sb.cls}`}>{sb.label}</span>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs text-steel-600">
                <span>Unresolved alerts: <strong className="text-navy-900">{snapshot.counts.unresolved}</strong></span>
                <span>Critical cards: <strong className="text-signal-600">{snapshot.warningSummary.critical}</strong></span>
                <span>Warning cards: <strong className="text-amber-700">{snapshot.warningSummary.warning}</strong></span>
                <span>Elevated (50%+) cards: <strong className="text-blue-700">{snapshot.warningSummary.info}</strong></span>
              </div>
            </div>

            {!snapshot.analyticsConfigured ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-900">
                <p className="font-semibold">Cloudflare Analytics API credentials are not set on this Worker.</p>
                <p className="mt-1">
                  GraphQL quota metrics (D1 rows read/written, Workers requests/CPU, R2 operations/GB-month) require Worker secrets/vars{" "}
                  <code className="rounded bg-white/80 px-1 py-0.5">CLOUDFLARE_ANALYTICS_API_TOKEN</code> (Account → Account Analytics → Read) and{" "}
                  <code className="rounded bg-white/80 px-1 py-0.5">CLOUDFLARE_ACCOUNT_ID</code>. Optional scope filters:{" "}
                  <code className="rounded bg-white/80 px-1 py-0.5">QUOTA_APP_D1_IDS</code>,{" "}
                  <code className="rounded bg-white/80 px-1 py-0.5">QUOTA_APP_SCRIPTS</code>,{" "}
                  <code className="rounded bg-white/80 px-1 py-0.5">QUOTA_APP_BUCKETS</code> (JSON array or comma-separated).
                </p>
                <p className="mt-1.5 font-medium">
                  Exact app database size protection still works without GraphQL: {snapshot.appDbSizeBytes !== null ? `${formatBytes(snapshot.appDbSizeBytes)} measured live via meta.size_after right now` : "measured via meta.size_after on each cron check"}, and alerts for the 500 MB Free per-database cap are still evaluated every 15 minutes.
                </p>
              </div>
            ) : null}

            {s.status === "error" && s.errorMessage ? (
              <div className="rounded-xl border border-signal-100 bg-signal-50 p-4 text-xs text-signal-700">
                <p className="font-semibold">Last sync attempt failed: {s.errorMessage}</p>
                <p className="mt-1 text-navy-900/80">
                  Last successful sync: {formatUtcTimestamp(s.lastSuccessAt)}. Displayed GraphQL numbers below are the last-known-good readings (not zeros); open alerts are never auto-recovered on a failed sync.
                </p>
              </div>
            ) : null}

            <div className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg bg-steel-50 p-3">
                <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Last attempt (UTC)</p>
                <p className="mt-1 font-semibold text-navy-900">{formatUtcTimestamp(s.lastAttemptAt)}</p>
                <p className="mt-0.5 text-[11px] text-steel-500">Trigger: {s.lastTrigger ?? "—"}{s.cronExpression ? ` (${s.cronExpression})` : ""}</p>
              </div>
              <div className="rounded-lg bg-steel-50 p-3">
                <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Last successful sync / data as of</p>
                <p className="mt-1 font-semibold text-navy-900">{formatUtcTimestamp(s.lastSuccessAt)}</p>
                <p className="mt-0.5 text-[11px] text-steel-500">Data as of: {formatUtcTimestamp(s.dataAsOf)}</p>
              </div>
              <div className="rounded-lg bg-steel-50 p-3">
                <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Measurement window (UTC)</p>
                <p className="mt-1 font-semibold text-navy-900">{s.windowStart ? formatUtcTimestamp(s.windowStart) : "—"}</p>
                <p className="mt-0.5 text-[11px] text-steel-500">to {s.windowEnd ? formatUtcTimestamp(s.windowEnd) : "—"}</p>
              </div>
              <div className="rounded-lg bg-steel-50 p-3">
                <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Live app DB size (this page load)</p>
                <p className="mt-1 font-semibold text-navy-900">{formatBytes(snapshot.appDbSizeBytes)}</p>
                <p className="mt-0.5 text-[11px] text-steel-500">{s.graphqlNodesPerSync} GraphQL nodes/sync · GraphQL budget 300 queries/5 min</p>
              </div>
            </div>

            <p className="text-[11px] text-steel-500">
              Shared-account context: this Cloudflare account is on Workers Paid (standard) and also runs unrelated Workers/D1/R2 resources (e.g. dreamresort).
              Account-scope cards deliberately show account-wide totals against <strong>Free-equivalent budgets</strong> as conservative early-warning targets, with Paid monthly inclusions alongside.
            </p>

            {s.warnings.length > 0 ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
                <p className="text-xs font-semibold text-amber-900">Telemetry notes from last sync ({s.warnings.length})</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[11px] text-amber-900/90">
                  {s.warnings.slice(0, 12).map((w, idx) => (
                    <li key={`${idx}-${w.slice(0, 24)}`}>{w}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>

          <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {snapshot.cards.map((card) => (
              <QuotaCard key={`${card.def.key}:${card.scope}`} card={card} />
            ))}
          </section>

          <SystemUsageDetails
            details={snapshot.details}
            d1ExactDailyTrend={snapshot.d1ExactDailyTrend}
            workersDailyTrend={snapshot.workersDailyTrend}
            r2DailyTrend={snapshot.r2DailyTrend}
            liveAppDbBytes={snapshot.appDbSizeBytes}
          />

          <section className="card space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="display-sm text-lg text-navy-900">Alert thresholds &amp; hysteresis</h2>
                <p className="mt-1 text-xs text-steel-600">
                  Per-metric enable switches and 50 / 70 / 85 / 95 / 100% alert levels (defaults shown until saved to D1). Resolution status and full alert history live on{" "}
                  <Link href="/admin/system-alerts" className="font-semibold text-brand-700 hover:underline">System Alerts</Link>.
                </p>
              </div>
            </div>
            {isSuperadmin ? (
              <ThresholdEditor cards={snapshot.cards} />
            ) : (
              <p className="rounded-lg bg-steel-50 p-3 text-xs text-steel-600">
                Threshold edits are restricted to superadmins. You can view current thresholds above and acknowledge/resolve alerts on the System Alerts page.
              </p>
            )}
          </section>
        </>
      )}

      <p className="text-[11px] text-steel-500">
        Page generated at {formatUtcTimestamp(snapshot.generatedAt)} · Auto-polling is intentionally disabled to protect the Workers Free 100,000 requests/day budget. Use Refresh for an on-demand Cloudflare sync ({formatNumber(snapshot.counts.unresolved)} unresolved alerts currently open).
      </p>
    </div>
  );
}
