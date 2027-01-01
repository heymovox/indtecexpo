"use client";

import type { AnalyticsSnapshot } from "@/lib/cloudflare-analytics";
import {
  formatBytes,
  formatCompactNumber,
  formatMs,
  formatNumber,
  formatPct,
  formatUtcTimestamp,
} from "@/lib/quota-catalog";
import type { UsageSnapshot } from "@/lib/quota-types";
import { GroupedBarTrend, MeterRow, serviceBadge } from "./QuotaVisuals";

export function SystemUsageDetails({
  details,
  d1ExactDailyTrend,
  workersDailyTrend,
  r2DailyTrend,
  liveAppDbBytes,
}: {
  details: AnalyticsSnapshot | null;
  d1ExactDailyTrend: UsageSnapshot["d1ExactDailyTrend"];
  workersDailyTrend: UsageSnapshot["workersDailyTrend"];
  r2DailyTrend: UsageSnapshot["r2DailyTrend"];
  liveAppDbBytes: number | null;
}) {
  if (!details) {
    return (
      <section className="card p-5">
        <h2 className="display-sm text-lg text-navy-900">Per-resource breakdowns &amp; 30-day trends</h2>
        <p className="mt-2 text-xs text-steel-600">
          No GraphQL analytics snapshot is stored yet. Per-database, per-script and per-bucket tables plus 30-day trends appear here after the first successful sync
          (requires <code className="rounded bg-steel-100 px-1 py-0.5">CLOUDFLARE_ANALYTICS_API_TOKEN</code> and <code className="rounded bg-steel-100 px-1 py-0.5">CLOUDFLARE_ACCOUNT_ID</code>).
          The cards above still show exact live app database size from <code className="rounded bg-steel-100 px-1 py-0.5">meta.size_after</code>.
        </p>
      </section>
    );
  }

  const wt = details.workers.today;
  const d1SizeById = new Map(details.d1.storage.databases.map((d) => [d.databaseId, d]));
  const gb = details.r2.storage.gbMonth;
  const maxSubreqScale = 50;

  return (
    <>
      {/* WORKERS CPU, subrequests, scripts */}
      <section className="card space-y-5 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] ${serviceBadge("Workers")}`}>Workers</span>
            <h2 className="display-sm mt-2 text-lg text-navy-900">CPU time per invocation, subrequests &amp; limits</h2>
            <p className="mt-1 max-w-3xl text-xs text-steel-600">
              Free CPU limit is <strong>10 ms per invocation</strong> — it is a per-request ceiling, not a monthly/daily CPU pool, so these bars measure individual-invocation statistics against 10 ms rather than a consumed budget.
              Paid inclusions: {formatNumber(10_000_000)} requests/month and {formatNumber(30_000_000)} CPU-ms/month (overage billed on Paid if enabled — not blocked).
            </p>
          </div>
          {wt.exceededResources > 0 ? (
            <span className="inline-flex items-center rounded-full border border-signal-100 bg-signal-50 px-3 py-1 text-xs font-semibold text-signal-700">
              {formatNumber(wt.exceededResources)} exceededResources today
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
              0 exceededResources today
            </span>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="rounded-xl border border-steel-200 p-4 space-y-3">
            <p className="text-xs font-semibold uppercase tracking-[0.1em] text-steel-500">CPU time vs 10 ms Free limit</p>
            <MeterRow label="Average CPU" valueLabel={formatMs(wt.avgCpuMs)} fraction={wt.avgCpuMs / 10} note={`${formatPct((wt.avgCpuMs / 10) * 100)} of 10 ms Free per-invocation CPU limit`} />
            <MeterRow label="p50 CPU" valueLabel={formatMs(wt.p50CpuMs)} fraction={wt.p50CpuMs !== null ? wt.p50CpuMs / 10 : null} color="#1F74DD" />
            <MeterRow label="p99 CPU" valueLabel={formatMs(wt.p99CpuMs)} fraction={wt.p99CpuMs !== null ? wt.p99CpuMs / 10 : null} color="#D97706" />
            <MeterRow label="Max CPU observed" valueLabel={formatMs(wt.maxCpuMs)} fraction={wt.maxCpuMs !== null ? wt.maxCpuMs / 10 : null} color={wt.maxCpuMs !== null && wt.maxCpuMs > 10 ? "#D9232E" : "#0F9D58"} note="Free 10 ms per-invocation limit (Paid per-invocation ceiling is higher)" />
          </div>

          <div className="rounded-xl border border-steel-200 p-4 space-y-3">
            <p className="text-xs font-semibold uppercase tracking-[0.1em] text-steel-500">Subrequests &amp; connections (per invocation)</p>
            <MeterRow
              label="Average subrequests per invocation"
              valueLabel={`${wt.avgSubrequests.toFixed(2)} / ${maxSubreqScale}`}
              fraction={wt.avgSubrequests / maxSubreqScale}
              note={`50 subrequests per invocation cap (Free & standard Paid). D1 queries and R2 binding calls each count as 1 subrequest.`}
            />
            <ul className="space-y-1.5 text-xs text-steel-600">
              <li>Maximum simultaneous open connections: <strong className="text-navy-900">6 per invocation</strong></li>
              <li>Cron wall-clock duration limit: <strong className="text-navy-900">15 minutes</strong> · waitUntil grace: <strong className="text-navy-900">30s</strong></li>
              <li>Max memory observed today: <strong className="text-navy-900">{wt.maxMemoryBytes !== null ? `${(wt.maxMemoryBytes / (1024 * 1024)).toFixed(1)} MB` : "—"}</strong></li>
            </ul>
          </div>

          <div className="rounded-xl border border-steel-200 p-4 space-y-2 text-xs">
            <p className="text-xs font-semibold uppercase tracking-[0.1em] text-steel-500">Today&apos;s invocation totals (account)</p>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <div className="rounded bg-steel-50 p-2"><p className="text-[10px] text-steel-500">Requests today</p><p className="font-semibold text-navy-900 tabular-nums">{formatNumber(wt.requests)}</p></div>
              <div className="rounded bg-steel-50 p-2"><p className="text-[10px] text-steel-500">App script requests</p><p className="font-semibold text-navy-900 tabular-nums">{formatNumber(wt.app.requests)}</p></div>
              <div className="rounded bg-steel-50 p-2"><p className="text-[10px] text-steel-500">Errors today</p><p className="font-semibold text-navy-900 tabular-nums">{formatNumber(wt.errors)}</p></div>
              <div className="rounded bg-steel-50 p-2"><p className="text-[10px] text-steel-500">Cron / fetch events</p><p className="font-semibold text-navy-900 tabular-nums">{formatNumber(wt.cronRequests)} / {formatNumber(wt.fetchRequests)}</p></div>
              <div className="rounded bg-steel-50 p-2"><p className="text-[10px] text-steel-500">App exceededResources</p><p className="font-semibold text-navy-900 tabular-nums">{formatNumber(wt.app.exceededResources)}</p></div>
              <div className="rounded bg-steel-50 p-2"><p className="text-[10px] text-steel-500">Client disconnects</p><p className="font-semibold text-navy-900 tabular-nums">{formatNumber(wt.clientDisconnects)}</p></div>
            </div>
            <p className="pt-1 text-[11px] leading-relaxed text-steel-500">
              Free plan blocks at 100,000 requests/day with Error 1027 (static asset requests are free &amp; unlimited). exceededResources counts requests whose status is <code className="rounded bg-steel-100 px-1">exceededResources</code> (CPU/memory limit terminations).
            </p>
          </div>
        </div>

        {wt.sampleInterval > 1.0001 ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <strong>Sampling-weighted estimate:</strong> {details.workers.samplingNote} (average sampleInterval = {wt.sampleInterval.toFixed(3)}). Sums are already weighted by Cloudflare Adaptive Groups — we do not multiply again.
          </p>
        ) : null}

        {workersDailyTrend.length > 0 ? (
          <div>
            <h3 className="display-sm mb-2 text-sm text-navy-900">Workers requests per day (last 30 days)</h3>
            <GroupedBarTrend
              label="Workers requests per day over the last 30 days"
              dates={workersDailyTrend.map((d) => d.date)}
              series={[{ label: "Requests (account)", color: "#1F74DD", values: workersDailyTrend.map((d) => d.requests) }]}
              formatValue={(v) => formatNumber(v)}
            />
          </div>
        ) : null}

        {details.workers.scripts.length > 0 ? (
          <div>
            <h3 className="display-sm mb-2 text-sm text-navy-900">By Worker script (today, window)</h3>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[860px] text-left text-xs">
                <thead>
                  <tr className="border-b border-steel-200 bg-steel-50 text-[10px] uppercase tracking-[0.12em] text-steel-500">
                    <th className="px-3 py-2 font-semibold">Script</th>
                    <th className="px-3 py-2 font-semibold">Requests</th>
                    <th className="px-3 py-2 font-semibold">Errors</th>
                    <th className="px-3 py-2 font-semibold">Avg CPU</th>
                    <th className="px-3 py-2 font-semibold">Total CPU (ms)</th>
                    <th className="px-3 py-2 font-semibold">Avg subreq</th>
                    <th className="px-3 py-2 font-semibold">exceededResources</th>
                    <th className="px-3 py-2 font-semibold">Cron req</th>
                  </tr>
                </thead>
                <tbody>
                  {details.workers.scripts.map((s) => (
                    <tr key={s.scriptName} className="border-b border-steel-100 last:border-b-0">
                      <td className="px-3 py-2.5">
                        <span className="font-mono font-semibold text-navy-900">{s.scriptName}</span>
                        {s.isApp ? (
                          <span className="ml-2 rounded bg-brand-50 px-1.5 py-0.5 text-[10px] font-semibold text-brand-700">INDTEC app</span>
                        ) : s.scriptName === "__unknown__" ? (
                          <span className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-800">Unattributed (Workers with Static Assets)</span>
                        ) : (
                          <span className="ml-2 rounded bg-steel-100 px-1.5 py-0.5 text-[10px] text-steel-600">Other script</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(s.requests)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(s.errors)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatMs(s.avgCpuMs)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(s.cpuTimeMs)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{s.avgSubrequests.toFixed(2)}</td>
                      <td className={`px-3 py-2.5 tabular-nums ${s.exceededResources > 0 ? "font-semibold text-signal-600" : ""}`}>{formatNumber(s.exceededResources)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(s.cronRequests)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-steel-500">
              Cloudflare&apos;s Workers Analytics API currently reports invocations of Workers with Static Assets (like this app&apos;s Worker) under{" "}
              <code className="rounded bg-steel-100 px-1">scriptName = &quot;__unknown__&quot;</code> in{" "}
              <code className="rounded bg-steel-100 px-1">workersInvocationsAdaptive</code> (verified live against this account&apos;s staging versions).
              Account-wide totals above include those requests, so the Free-equivalent daily request budget remains accurate; app-only{" "}
              <code className="rounded bg-steel-100 px-1">QUOTA_APP_SCRIPTS</code> rows can read 0 until Cloudflare attributes the script name.
            </p>
          </div>
        ) : null}
      </section>

      {/* D1 trends, storage & per-database */}
      <section className="card space-y-5 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] ${serviceBadge("D1")}`}>D1</span>
            <h2 className="display-sm mt-2 text-lg text-navy-900">D1 rows read/written &amp; database storage</h2>
            <p className="mt-1 max-w-3xl text-xs text-steel-600">
              Free daily limits (hard-blocked at 00:00 UTC reset): 5,000,000 rows read/day and 100,000 rows written/day. Paid plan includes 25B read/mo and 50M written/mo ($0.001/M read, $1.00/M written overage, billed not blocked).
              Queries are split into three disjoint ≤12-day windows so D1 analytics stays at <code className="rounded bg-steel-100 px-1">sampleInterval = 1</code> (Cloudflare switches to sampling at ≥15-day filter spans).
            </p>
          </div>
          <span className="rounded-lg bg-steel-50 px-3 py-1.5 text-xs text-steel-600">
            D1 sampleInterval (max seen): <strong className="text-navy-900">{details.d1.maxSampleInterval.toFixed(2)}</strong>
          </span>
        </div>

        {d1ExactDailyTrend.length > 0 ? (
          <div>
            <h3 className="display-sm mb-2 text-sm text-navy-900">D1 rows read vs rows written per day (30-day exact trend)</h3>
            <GroupedBarTrend
              label="D1 rows read and rows written per day over the last 30 days"
              dates={d1ExactDailyTrend.map((d) => d.date)}
              series={[
                { label: "Rows read (account)", color: "#0F5FBF", values: d1ExactDailyTrend.map((d) => d.rowsRead) },
                { label: "Rows written (account)", color: "#0F9D58", values: d1ExactDailyTrend.map((d) => d.rowsWritten) },
              ]}
              formatValue={(v) => formatNumber(v)}
            />
          </div>
        ) : null}

        <div className="grid gap-3 rounded-xl bg-steel-50 p-4 text-xs sm:grid-cols-3">
          <div>
            <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Live app DB size (exact, this page)</p>
            <p className="mt-1 text-base font-semibold text-navy-900">{formatBytes(liveAppDbBytes)}</p>
            <p className="mt-0.5 text-[11px] text-steel-500">500,000,000 B (500 MB) Free per-DB cap · from meta.size_after</p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">GraphQL app DB storage (lagging)</p>
            <p className="mt-1 text-base font-semibold text-navy-900">{formatBytes(details.d1.storage.appGraphqlBytes)}</p>
            <p className="mt-0.5 text-[11px] text-steel-500">d1StorageAdaptiveGroups max(databaseSizeBytes)</p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-[0.1em] text-steel-500">Account D1 storage sum (lagging)</p>
            <p className="mt-1 text-base font-semibold text-navy-900">{formatBytes(details.d1.storage.accountBytes)}</p>
            <p className="mt-0.5 text-[11px] text-steel-500">vs 5,000,000,000 B (5 GB) Free total · sampled {formatUtcTimestamp(details.d1.storage.accountSampledAt)}</p>
          </div>
          <p className="text-[11px] leading-relaxed text-steel-600 sm:col-span-3">{details.d1.storage.note}</p>
        </div>

        {details.d1.byDatabase.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-xs">
              <thead>
                <tr className="border-b border-steel-200 bg-steel-50 text-[10px] uppercase tracking-[0.12em] text-steel-500">
                  <th className="px-3 py-2 font-semibold">Database ID</th>
                  <th className="px-3 py-2 font-semibold">Scope</th>
                  <th className="px-3 py-2 font-semibold">Read today</th>
                  <th className="px-3 py-2 font-semibold">Written today</th>
                  <th className="px-3 py-2 font-semibold">Read (window)</th>
                  <th className="px-3 py-2 font-semibold">Written (window)</th>
                  <th className="px-3 py-2 font-semibold">GraphQL size</th>
                </tr>
              </thead>
              <tbody>
                {details.d1.byDatabase.map((d) => {
                  const sz = d1SizeById.get(d.databaseId);
                  return (
                    <tr key={d.databaseId} className="border-b border-steel-100 last:border-b-0">
                      <td className="px-3 py-2.5 font-mono text-[11px] text-navy-900">{d.databaseId}</td>
                      <td className="px-3 py-2.5">
                        {d.isApp ? <span className="rounded bg-brand-50 px-1.5 py-0.5 text-[10px] font-semibold text-brand-700">INDTEC app DB</span> : <span className="rounded bg-steel-100 px-1.5 py-0.5 text-[10px] text-steel-600">Other account DB</span>}
                      </td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(d.rowsReadToday)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(d.rowsWrittenToday)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(d.rowsReadWindow)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(d.rowsWrittenWindow)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{sz ? formatBytes(sz.bytes) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="mt-2 text-[11px] text-steel-500">
              Account-scope Free limits count every D1 database on this Cloudflare account (including unrelated databases such as dreamresort), which is why alerts use account-wide totals.
            </p>
          </div>
        ) : null}
      </section>

      {/* R2 operations, GB-month & storage */}
      <section className="card space-y-5 p-5">
        <div>
          <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] ${serviceBadge("R2")}`}>R2</span>
          <h2 className="display-sm mt-2 text-lg text-navy-900">R2 Class A / B operations, verbs &amp; storage GB-months</h2>
          <p className="mt-1 max-w-3xl text-xs text-steel-600">
            Free tier (all plans): 10 GB-month Standard storage, 1,000,000 Class A ops/mo, 10,000,000 Class B ops/mo, free egress. Exact verbs: 15 Class A, 8 Class B, and 3 always-free verbs (DeleteObject, DeleteBucket, AbortMultipartUpload).
            Verbs outside those lists are reported raw under <strong>Other</strong>, never folded into A or B.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { title: `Cycle window (${details.windows.cycleStartDate} → now)`, s: details.r2.cycle },
            { title: `Calendar month (${details.windows.monthStartDate} → now)`, s: details.r2.calendarMonth },
            { title: "App buckets — cycle window", s: details.r2.appCycle },
            { title: "App buckets — calendar month", s: details.r2.appCalendarMonth },
          ].map((box) => (
            <div key={box.title} className="rounded-xl border border-steel-200 p-3.5 text-xs space-y-1.5">
              <p className="font-semibold text-navy-900">{box.title}</p>
              <p>Class A: <strong className="tabular-nums">{formatCompactNumber(box.s.classA)}</strong> <span className="text-steel-500">/ 1M Free ({formatPct((box.s.classA / 1_000_000) * 100)})</span></p>
              <p>Class B: <strong className="tabular-nums">{formatCompactNumber(box.s.classB)}</strong> <span className="text-steel-500">/ 10M Free ({formatPct((box.s.classB / 10_000_000) * 100)})</span></p>
              <p>Free verbs (3): <strong className="tabular-nums">{formatNumber(box.s.free)}</strong> · Other verbs: <strong className="tabular-nums">{formatNumber(box.s.other)}</strong></p>
              {box.s.iaClassA > 0 || box.s.iaClassB > 0 || box.s.otherStorageClassOps && Object.keys(box.s.otherStorageClassOps).length > 0 ? (
                <p className="text-[11px] text-amber-700">Includes IA Class A {formatNumber(box.s.iaClassA)} / IA Class B {formatNumber(box.s.iaClassB)} (IA has no Free tier)</p>
              ) : null}
            </div>
          ))}
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-steel-200 p-4 text-xs space-y-2">
            <p className="font-semibold text-navy-900">Official R2 GB-month storage math (Standard class)</p>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <div className="rounded bg-steel-50 p-2.5"><p className="text-[10px] text-steel-500">Current Standard bytes (latest snapshot)</p><p className="font-semibold text-navy-900">{formatBytes(details.r2.storage.standardBytes)}</p></div>
              <div className="rounded bg-steel-50 p-2.5"><p className="text-[10px] text-steel-500">Infrequent Access bytes (NO Free tier)</p><p className="font-semibold text-navy-900">{formatBytes(details.r2.storage.iaBytes)}</p></div>
              <div className="rounded bg-steel-50 p-2.5"><p className="text-[10px] text-steel-500">Avg daily peak ({gb.observedDays} observed days)</p><p className="font-semibold text-navy-900">{gb.avgDailyPeakBytes !== null ? formatBytes(gb.avgDailyPeakBytes) : "—"}</p></div>
              <div className="rounded bg-steel-50 p-2.5"><p className="text-[10px] text-steel-500">Run-rate GB-month (avg daily peak)</p><p className="font-semibold text-navy-900">{gb.runRateGbMonth !== null ? `${gb.runRateGbMonth.toFixed(3)} GB-mo` : "—"}</p></div>
              <div className="rounded bg-steel-50 p-2.5"><p className="text-[10px] text-steel-500">Rounded UP to whole GB</p><p className="font-semibold text-navy-900">{gb.roundedRunRateGbMonth !== null ? `${gb.roundedRunRateGbMonth} GB-mo` : "—"}</p></div>
              <div className="rounded bg-steel-50 p-2.5"><p className="text-[10px] text-steel-500">Billable above 10 GB Free (rounded)</p><p className={`font-semibold ${gb.roundedBillableRunRateGbMonth && gb.roundedBillableRunRateGbMonth > 0 ? "text-signal-600" : "text-emerald-700"}`}>{gb.roundedBillableRunRateGbMonth !== null ? `${gb.roundedBillableRunRateGbMonth} GB-mo` : "—"}</p></div>
            </div>
            <p className="text-[11px] text-steel-600">
              Accrued GB-month so far (sum of daily peaks ÷ {gb.denominatorDays}): <strong>{gb.accruedGbMonthSoFar !== null ? `${gb.accruedGbMonthSoFar.toFixed(3)} GB-mo` : "not enough daily samples yet"}</strong>. Object count: {details.r2.storage.objectCount !== null ? formatNumber(details.r2.storage.objectCount) : "—"}.
            </p>
            <p className="text-[11px] leading-relaxed text-steel-500">{gb.formulaNote}</p>
            <p className="text-[11px] leading-relaxed text-steel-500">
              Overage is billed (not hard-blocked) once a payment method is on file: new pay-as-you-go accounts from 2027-01-01 pay $0.0185/GB-mo (pre-2027 subs keep $0.015 until 2027-03-15); Class A $4.50/M, Class B $0.36/M. Storage analytics lag recent uploads/deletes.
            </p>
          </div>

          {r2DailyTrend.length > 0 ? (
            <div className="rounded-xl border border-steel-200 p-4">
              <h3 className="display-sm mb-2 text-sm text-navy-900">R2 daily Class A / Class B operations (30 days)</h3>
              <GroupedBarTrend
                label="R2 Class A and Class B operations per day over the last 30 days"
                dates={r2DailyTrend.map((d) => d.date)}
                series={[
                  { label: "Class A ops", color: "#0F5FBF", values: r2DailyTrend.map((d) => d.classA) },
                  { label: "Class B ops", color: "#0F9D58", values: r2DailyTrend.map((d) => d.classB) },
                ]}
                formatValue={(v) => formatNumber(v)}
              />
            </div>
          ) : null}
        </div>

        {details.r2.cycle.byVerb.length > 0 ? (
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="display-sm text-sm text-navy-900">Exact verb breakdown (cycle window, top {details.r2.cycle.byVerb.length} verbs)</h3>
              {details.r2.cycle.unclassifiedVerbs.length > 0 ? (
                <span className="text-[11px] text-amber-700">
                  Unlisted verbs (counted in Other): {details.r2.cycle.unclassifiedVerbs.join(", ")}
                </span>
              ) : null}
            </div>
            <div className="max-h-80 overflow-auto rounded-xl border border-steel-200">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-steel-50">
                  <tr className="border-b border-steel-200 text-[10px] uppercase tracking-[0.12em] text-steel-500">
                    <th className="px-3 py-2 font-semibold">R2 actionType</th>
                    <th className="px-3 py-2 font-semibold">Billing class</th>
                    <th className="px-3 py-2 font-semibold text-right">Requests</th>
                  </tr>
                </thead>
                <tbody>
                  {details.r2.cycle.byVerb.map((v) => (
                    <tr key={v.actionType} className="border-b border-steel-100 last:border-b-0">
                      <td className="px-3 py-2 font-mono text-navy-900">{v.actionType}</td>
                      <td className="px-3 py-2">
                        <span className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${v.category === "class_a" ? "bg-blue-50 text-blue-700" : v.category === "class_b" ? "bg-emerald-50 text-emerald-700" : v.category === "free" ? "bg-steel-100 text-steel-600" : "bg-amber-50 text-amber-800"}`}>
                          {v.category === "class_a" ? "Class A" : v.category === "class_b" ? "Class B" : v.category === "free" ? "Free (no charge)" : "Other (raw, unlisted)"}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatNumber(v.requests)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        {details.r2.storage.buckets.length > 0 ? (
          <div>
            <h3 className="display-sm mb-2 text-sm text-navy-900">Per-bucket storage (latest snapshot per bucket &amp; storage class)</h3>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-xs">
                <thead>
                  <tr className="border-b border-steel-200 bg-steel-50 text-[10px] uppercase tracking-[0.12em] text-steel-500">
                    <th className="px-3 py-2 font-semibold">Bucket</th>
                    <th className="px-3 py-2 font-semibold">Storage class</th>
                    <th className="px-3 py-2 font-semibold">Total bytes</th>
                    <th className="px-3 py-2 font-semibold">Payload / metadata</th>
                    <th className="px-3 py-2 font-semibold">Objects</th>
                    <th className="px-3 py-2 font-semibold">Sampled at</th>
                  </tr>
                </thead>
                <tbody>
                  {details.r2.storage.buckets.map((b) => (
                    <tr key={`${b.bucketName}:${b.storageClass}`} className="border-b border-steel-100 last:border-b-0">
                      <td className="px-3 py-2.5">
                        <span className="font-mono font-semibold text-navy-900">{b.bucketName}</span>
                        {b.isApp ? <span className="ml-2 rounded bg-brand-50 px-1.5 py-0.5 text-[10px] font-semibold text-brand-700">INDTEC</span> : <span className="ml-2 rounded bg-steel-100 px-1.5 py-0.5 text-[10px] text-steel-600">Other</span>}
                      </td>
                      <td className="px-3 py-2.5">
                        <span className={b.storageClass === "Standard" ? "text-steel-700" : "font-semibold text-amber-700"}>{b.storageClass}</span>
                      </td>
                      <td className="px-3 py-2.5 font-semibold tabular-nums text-navy-900">{formatBytes(b.totalBytes)}</td>
                      <td className="px-3 py-2.5 text-steel-600 tabular-nums">{formatBytes(b.payloadBytes)} / {formatBytes(b.metadataBytes)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{formatNumber(b.objectCount)}</td>
                      <td className="px-3 py-2.5 text-steel-500">{formatUtcTimestamp(b.sampledAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </section>
    </>
  );
}
