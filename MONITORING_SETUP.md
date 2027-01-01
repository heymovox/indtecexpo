# Monitoring Setup — D1, Workers & R2 Usage Dashboard

**Date:** 2027-01-01 (updated after production cutover)
**Status:** Backend, admin UI, staging validation and production deployment complete (Worker `indtec-expo` live on custom domains with `workers_dev:false`, cron `*/15 * * * *` active). First production cron ran `2027-01-01T18:30:18.389Z` (seeded 9 thresholds, persisted `d1_app_db_size_bytes`). A least-privilege Account Analytics Read token (`indtec-expo-analytics-read-20270101`) was then set on the production Worker as `CLOUDFLARE_ANALYTICS_API_TOKEN` (`CLOUDFLARE_ACCOUNT_ID` set); production manual refresh at `18:59:11.931Z` and `19:00:36.138Z` returned **`status:"ok"`**, 0 warnings, 10 cards, 0 alerts, live metrics (D1 16,077 read / 4,219 written; live app DB 512,000 B; Workers 19,454 req / 19.45%, avg CPU 6.73 ms; R2 cycle 786 A / 788 B / 4 free / 0 other; R2 0.4078 GB-mo run-rate → 1 rounded → 0 billable). Authenticated production admin smoke (15/15 twice) verified `/admin/system-usage` + `/admin/system-alerts` with `analyticsConfigured:true`; temporary superadmin cleaned up. Optional alert vars (`ALERT_EMAIL_TO`, webhook) remain owner-configurable — see §8.

---

## 1. What it does

- Syncs Cloudflare D1 / Workers / R2 usage from the **Cloudflare GraphQL Analytics API** into D1 monitoring tables.
- Renders `/admin/system-usage` (10 metric cards, Paid monthly inclusions alongside Free-equivalent budgets, inline SVG bars/sparklines, per-resource breakdowns) and `/admin/system-alerts` (alert list, filters, timeline, delivery badges, ack/resolve, test alert).
- Raises deduplicated, hysteresis-aware alerts for 9 alertable metrics with configurable 50/70/85/95/100% thresholds and optional email/webhook delivery (see `QUOTA_ALERTS_SETUP.md`).
- Runs on the **existing Cloudflare Free-equivalent budgets**; no paid monitoring service, no Durable Objects/KV, no client polling.

---

## 2. Modules & routes

**Backend (`src/lib/`)**

| File | Responsibility |
|---|---|
| `quota-catalog.ts` | Pure/client-safe metric catalog (`QUOTA_METRICS`, 10 cards; 9 alertable), Free/Paid limits, exact R2 verb sets (15 Class A / 8 Class B / 3 free), formatting helpers, billing-cycle window math |
| `cloudflare-analytics.ts` | 16-node GraphQL query, env/config resolution, parser (D1 exact sums, Workers µs→ms + sampling, R2 verbs/IA/storage GB-month math), redaction; never stores missing telemetry as zero |
| `quota-types.ts` | Shared TypeScript types, row mappers, pure helpers |
| `quota-sql.ts` | `bindStmt`, `executeStatements` (uses `db.batch()` when present, sequential `.run()` fallback; exposes `usedBatch`) |
| `quota-snapshot.ts` | `getUsageSnapshot` (dashboard data; 0 GraphQL calls on render; always overrides `d1_app_db_size_bytes` from live `meta.size_after`), `computeMetricMeasurements`, `computeAppDbSizeMeasurement`, upsert SQL builders, `parseSyncEnvelope` |
| `quota-alerts.ts` | Thresholds CRUD/validation, `evaluateAlertTransition` hysteresis, alert persistence/events, `getAlerts` (filters/pagination), `acknowledgeAlert`, `resolveAlert`, `updateThresholds` |
| `quota-delivery.ts` | Dashboard/email/webhook delivery with privacy-preserving outcome recording and redaction |
| `quota-monitor.ts` | `runQuotaChecks` (cron/manual sync orchestration), `createTestAlert`, unified re-exports |

**Worker:** `worker.ts` wraps `.open-next/worker.js` fetch + adds `scheduled` cron handler calling `runQuotaChecks(env, { force: false, trigger: "cron", cronExpression: event.cron })` inside `ctx.waitUntil(...).catch(...)`.

**Admin UI (all `dynamic = "force-dynamic"`, `robots: noindex,nofollow`, admin-only):**

- `src/app/admin/(dashboard)/system-usage/page.tsx` → `SystemUsageClient.tsx`, `SystemUsageDetails.tsx`, `ThresholdEditor.tsx`, `QuotaVisuals.tsx`
- `src/app/admin/(dashboard)/system-alerts/page.tsx` → `SystemAlertsClient.tsx`

Note: the existing client `AdminShell` shows a loading shell until `/api/admin/me` resolves; the initial snapshot/alerts data is fetched server-side and passed as serialized RSC props, so the page renders from stored data immediately after hydration with zero extra browser fetch on first paint. No `setInterval`/polling exists; Refresh/filter/actions are user-triggered.

**Admin APIs (all `requireRole` + `isSameOrigin` on mutations + rate limits):**

| Route | Method | Minimum role | Rate limit |
|---|---|---|---|
| `/api/admin/system-usage` | GET | `admin` | — |
| `/api/admin/system-usage/refresh` | POST | `admin` | 6/min per admin+IP |
| `/api/admin/system-usage/thresholds` | POST | `superadmin` | 12/min |
| `/api/admin/system-alerts` | GET | `admin` | — |
| `/api/admin/system-alerts/[id]/acknowledge` | POST | `admin` | 30/min |
| `/api/admin/system-alerts/[id]/resolve` | POST | `admin` | 30/min |
| `/api/admin/system-alerts/test` | POST | `superadmin` | 4/min |

Access behavior verified on staging: public host (`indtecexpo.com` role) returns **404** for `/admin/system-*` and `/api/admin/system-*`; unauthenticated admin host returns 401 on APIs / login redirect on pages; `staff` gets RSC 404 fallback on pages (no protected props serialized) and 403 on all APIs; `admin` can read/refresh/ack/resolve but thresholds and test alert are 403; `superadmin` has full access. Nav items `System Usage`/`System Alerts` are in the `system` group for `admin`/`superadmin` and hidden on the public host like all admin routes.

---

## 3. Metric cards (10)

| Key | Scope | Free-equivalent budget | Alertable | Notes |
|---|---|---|---|---|
| `d1_rows_read_daily` | account | 5,000,000/day | yes | D1 exact (3×≤12d chunks; `sampleInterval=1`) |
| `d1_rows_written_daily` | account | 100,000/day | yes | D1 exact |
| `d1_storage_bytes` | account | 5,000,000,000 B | yes | `d1StorageAdaptiveGroups` sum (lags) |
| `d1_app_db_size_bytes` | app | 500,000,000 B (Free per-DB cap) | yes | **Live `meta.size_after`** on every page load; works without token |
| `workers_requests_daily` | account | 100,000/day | yes | Error 1027 cliff accounted for |
| `r2_storage_gb_month` | account | 10 GB-month | yes | Official daily-peak average + round-up before free tier |
| `r2_class_a_month` | account | 1,000,000/cycle | yes | 15 documented verbs only; IA split; `other` reported separately |
| `r2_class_b_month` | account | 10,000,000/cycle | yes | 8 documented verbs only |
| `workers_errors_daily` | account | 100,000 reference (opt-in) | yes (disabled by default) | Operational signal, not a billable quota — enable in threshold editor |
| `r2_storage_bytes` | account | 10,000,000,000 B | no | Informational storage gauge (history only) |

Each card shows current usage, Free quota, remaining, %, warning status (info ≥50 / warning ≥70 / critical ≥95), alert levels/enabled state, history sparkline, Paid monthly inclusion + overage text, real measurement window (UTC start→end), window label, source label, measurement notes, and definition description. Account-scope cards show shared-account totals against **Free-equivalent budgets** (primary alert targets); Paid inclusions are shown alongside because the account is on Workers Paid `standard`.

---

## 4. Configuration (exact env var names; never commit values or paste secrets in chat)

**Required for GraphQL telemetry:**

| Name | Where to set | Notes |
|---|---|---|
| `CLOUDFLARE_ANALYTICS_API_TOKEN` | Worker secret (`wrangler secret put/bulk`) | Create a least-privilege API token in Cloudflare dashboard: **Account → Account Analytics → Read** (account-scoped). Do not reuse a broad global key. |
| `CLOUDFLARE_ACCOUNT_ID` | Worker secret or non-secret var | `bd353c0d62cd43930be9dc17ff43396b` for the current account (account id is not a credential, but values are never printed/logged by the app) |

If either is missing, sync records `status="not_configured"` with a specific reason message, dashboard shows an honest amber banner naming the required env vars, and **app DB size alerting still runs** from live `meta.size_after` in the same D1 batch.

**Optional scope/config vars (comma-separated or JSON array):**

| Name | Defaults if unset | Recommended production values (set at Phase 12) |
|---|---|---|
| `QUOTA_APP_D1_IDS` | `["485938c6-e696-4358-8d73-dc7edc8f4b6b"]` (staging D1) | `<production D1 id>` — **must be set for production** |
| `QUOTA_APP_SCRIPTS` | `["indtec-expo","indtec-expo-staging"]` | `indtec-expo` (or include staging while kept) |
| `QUOTA_APP_BUCKETS` | `["movox-indtecexpo","indtec-expo-opennext-cache","indtec-expo-opennext-cache-staging"]` | `movox-indtecexpo,indtec-expo-opennext-cache` |
| `QUOTA_BILLING_CYCLE_DAY` | `1` | 1–31 (day of month R2 cycle resets); `31` clamps to Feb 28/29 |

**Notification vars** are documented in `QUOTA_ALERTS_SETUP.md`: `RESEND_API_KEY`, `NOTIFICATION_FROM`, `ALERT_EMAIL_TO`, `NOTIFICATION_WEBHOOK_URL`, `NOTIFICATION_WEBHOOK_TOKEN`, `ADMIN_DASHBOARD_URL`.

**Do NOT set on staging:** `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_COOKIE_DOMAIN` (not an env var — constant in `src/config/hosts.ts`).

**Setting secrets safely:** use `wrangler secret bulk --env staging` / `--env production` with JSON piped on stdin from Node (`spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "secret", "bulk", "--env", "staging"], { shell: false })`) — never on argv, never printed, never committed. On staging 7 secrets were uploaded this way; analytics token was intentionally not set.

---

## 5. GraphQL contract & measurement details (verified)

- **Query:** `QUOTA_SNAPSHOT_QUERY` — **16 nodes = 16 GraphQL queries per sync**; account/user budget 300 queries / 5 min; 15-min cron = 4 syncs/hour = 64 queries/hour. One HTTP `fetch` with `AbortSignal.timeout(15000)` to `https://api.cloudflare.com/client/v4/graphql`.
- **Filters:** always `_geq` + `_lt`/`_leq` bounds; `orderBy` only on selected dimensions. If a node returns `length >= configured limit`, a `truncatedNodes` warning is added to `warnings`; if any required node is missing, sync fails (never stored as zero).
- **D1 (`d1AnalyticsAdaptiveGroups`):** sampling cliff — `sampleInterval` 1 for ≤14-day spans, ~10 for ≥15-day spans. Queries split into 3 disjoint ≤12-day chunks `p1/p2/p3` covering the last 30-day trend and both cycle/calendar windows (≤32-day span); `p1To === p2From`, `p2To === p3From`, `p3To === nowIso` verified for every day of 2027 and every `QUOTA_BILLING_CYCLE_DAY` 1–31. `maxSampleInterval` shown on dashboard. `PRAGMA page_count` fails on D1 (`SQLITE_AUTH`) so exact live app DB size comes from `meta.size_after` returned on `DB` reads (0 extra queries).
- **D1 storage (`d1StorageAdaptiveGroups`):** max `databaseSizeBytes` per `databaseId` in the last 3 hours; treated as lagging; app DB live size overrides.
- **Workers (`workersInvocationsAdaptive`):** CPU fields `cpuTimeUs`, `cpuTimeP50`, `cpuTimeP99`, `cpuTime` are **microseconds** (÷1000 → ms). Adaptive Group `sum` is already sampling-weighted — never multiply again; when `avg.sampleInterval > 1` numbers are labelled sampling-weighted estimates. `exceededResources` = sum `requests` where status is `exceededResources`. Per-script rows limited to top/bounded list; UI shows avg/p50/p99/max CPU against the 10 ms Free per-invocation ceiling (not a pooled budget), avg subrequests vs 50/invocation cap, memory max, cron/fetch counts. Account `sampleInterval` observed live 1.3668.
- **R2 ops (`r2OperationsAdaptiveGroups`):** dimensions `date, bucketName, actionType, storageClass`, sum `requests` (no `avg` available on this dataset; `actionStatus` is not queried). Verbs classified into exact **15 Class A**, **8 Class B** (including `GetObject, HeadObject, HeadBucket, UsageSummary, GetBucketLocation, GetBucketCors, GetBucketEncryption, GetBucketLifecycleConfiguration`), **3 Free** (`DeleteObject`, `DeleteBucket`, `AbortMultipartUpload`); unlisted verbs reported raw under `other` and listed in `unclassifiedVerbs` — never folded. `Standard` vs `InfrequentAccess` tracked separately (`iaClassA`, `iaClassB`, `iaBytes`); IA has no free tier. Cycle window from `QUOTA_BILLING_CYCLE_DAY` plus calendar month-to-date; app-bucket subsets also shown.
- **R2 storage (`r2StorageAdaptiveGroups`):** latest per-bucket/class snapshot within last 3 hours; daily peaks from month start to today. GB-month math: GB = 10⁹ bytes; GB-month = average of daily peak Standard storage over 30 days; Cloudflare rounds UP before free tier (`ceil` with epsilon guard: exact 10.0 → 10 → 0 billable; 10.1 → 11 → 1). Dashboard shows current bytes, observed days, avg daily peak, run-rate GB-month, rounded GB-month, billable above 10 GB, accrued GB-month so far, object count, per-bucket rows, and formula note. Live measured: 357,558,986 B → 0.357559 GB-mo → rounded 1 → billable 0.
- **Live GraphQL verification:** run locally with Wrangler OAuth token (never a Worker secret): 1 fetch HTTP 200, `errors:null`, 16 nodes complete, 0 warnings, parsed snapshot persisted via 1 batch, envelope 20,458–20,474 bytes.

---

## 6. Persistence & subrequest budget

Schema in `database/migrations/0002_monitoring_and_cache.sql`:

- `quota_daily_metrics` (`period_key` UTC YYYY-MM-DD, `metric_key`, `scope`, `used`, `peak_used`, `quota`, `unit`, `window_start`, `window_end`, `details_json`, `updated_at`; PK `(period_key, metric_key, scope)`) — upsert with `peak_used = MAX(quota_daily_metrics.peak_used, excluded.peak_used)`.
- `quota_sync_state` singleton `id=1` (`last_attempt_at`, `last_success_at`, `data_as_of`, `window_start`, `window_end`, `source`, `status`, `error_message`, `details_json`). `details_json` envelope `{ version: 1, trigger, cronExpression, graphqlNodes, appDbSizeSource, appDbSizeMeasuredAt, warnings, snapshot }` capped with shallow list bounds; measured ~20.5 KB (cap <45 KB).
- `quota_thresholds` (9 seeds `INSERT OR IGNORE` on first sync; `workers_errors_daily` seeded `enabled=0`).
- `quota_alerts` (25 cols incl. dedupe/resolution/delivery) + `quota_alert_events`.

**One sync = ≤5 D1 calls + 1 GraphQL fetch + ≤7 outbound notification requests worst case, of which writes are ONE `db.batch()`:**

1. `SELECT quota_sync_state` (also reads live `meta.size_after` from statement result metadata); non-forced runs skip if last attempt <60 s old (`MIN_CHECK_INTERVAL_MS`).
2. `SELECT quota_thresholds` + prepare `INSERT OR IGNORE` seed statements.
3. One GraphQL `fetch` (only if configured; 15 s timeout).
4. Bounded `SELECT quota_alerts` (unresolved or resolved within last 24 h, `LIMIT 500`).
5. **ONE `db.batch([...])`** (via `executeStatements`): sync-state upsert + metric/day upserts + seeds + alert/event transitions. If a binding has no `batch`, sequential `.run()` fallback (atomic rollback only claimed when batch used).
6. External delivery (Resend/webhook, 8 s timeout each) **only after batch commit succeeds**, max 1 summary email + 1 webhook POST per sync, then best-effort `recordDeliveryOutcomes` batch for `delivery_json` + notification events.

Failure behavior: `d1_write_failed` on batch failure makes **zero** outbound notifications and leaves no partial DB commits (verified with injected failure: 0 metric rows, 0 thresholds, 0 alerts, 0 outbound; after fault cleared next run commits 9 seeds + data); `graphql_error` records `status='error'` with redacted message while preserving last-good `details_json`/`last_success_at`/`data_as_of` and never auto-recovers alerts; `not_configured` preserves prior details and still evaluates `d1_app_db_size_bytes` from `meta.size_after`; all paths return structured results and never throw unhandled.

---

## 7. Dashboard & live size behavior

- `getUsageSnapshot({ env })` performs **zero GraphQL/network calls** (verified by test fetch-throws guard): reads `quota_sync_state`, `quota_thresholds`, daily metrics history, bounded unresolved alerts, and a `DB` read whose `meta.size_after` gives the exact live app DB size on each page load.
- If no sync has ever run (or `not_configured`), cards still render with live `d1_app_db_size_bytes` card (`windowLabel: "Live size at page load (this exact D1 database)"`, `sourceLabel: "Live meta.size_after (this page load)"`), and honest "Cloudflare Analytics API credentials are not set" banner naming `CLOUDFLARE_ANALYTICS_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- On Vercel/Neon or without a D1 binding/schema, the pages render an honest "monitoring not active in this runtime" card (d1Bound/schemaMissing/analyticsConfigured flags + Vercel/Neon note) instead of attempting cross-provider queries.
- Manual **Refresh from Cloudflare** calls `POST /api/admin/system-usage/refresh` (rate-limited) → `runQuotaChecks(env, { force: true, trigger: "manual" })`; route returns HTTP 200 with the operational result (including `not_configured`/`graphql_error`) so the UI toasts the exact message, 503 only if D1 binding missing.
- Superadmin threshold editor (`ThresholdEditor.tsx`): edits all 9 alertable metrics' 50/70/85/95/100 levels + enabled switches; client-side validates numbers 1–1000 and non-decreasing order; server re-validates atomically (decreasing → 400); persists to D1 and refreshes. Non-superadmins see a restricted note. Verified edit persisted t70=72/t85=86 and restored defaults on staging.
- **Workers-with-Static-Assets attribution note:** live GraphQL shows our staging Worker's invocations under `scriptName="__unknown__"` (version IDs match staging deploys). Account totals include them; app-only `QUOTA_APP_SCRIPTS` rows read 0 and the UI labels `__unknown__` as unattributed (Workers with Static Assets). Documented; no incorrect claims are made about per-app Workers CPU.

---

## 8. Setup checklist

1. Create a Cloudflare API token with **Account → Account Analytics → Read** (least privilege; no Zone/Workers Scripts write scopes needed).
2. Store on the Worker (never in repo/chat/argv):
   - `CLOUDFLARE_ANALYTICS_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
3. Optionally set `QUOTA_APP_D1_IDS`, `QUOTA_APP_SCRIPTS`, `QUOTA_APP_BUCKETS`, `QUOTA_BILLING_CYCLE_DAY` (for production set `QUOTA_APP_D1_IDS` to the production D1 UUID; defaults contain the staging D1 id and are not production-appropriate).
4. Ensure `database/migrations/0002_monitoring_and_cache.sql` is applied (already applied to staging and local test DB).
5. Trigger one manual Refresh as superadmin (or wait for the production 15-min cron) and verify `GET /api/admin/system-usage` returns `sync.status="ok"`, `analyticsConfigured=true`, 10 cards, and `/api/admin/system-alerts` returns 200.
6. Optional: configure alert delivery env vars per `QUOTA_ALERTS_SETUP.md` and send a superadmin test alert.

**If credentials are missing:** exact secure env var names required are `CLOUDFLARE_ANALYTICS_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (both on the Worker); email delivery additionally needs `RESEND_API_KEY` + `NOTIFICATION_FROM`; webhook needs `NOTIFICATION_WEBHOOK_URL` (+ optional `NOTIFICATION_WEBHOOK_TOKEN`). Provide them via Cloudflare dashboard/Wrangler secrets — never paste secret values into chat or commit them.

---

## 9. Verification evidence

- `node scripts/verify-quota.mjs` (**16/16 PASS**): R2 verb classification 15/8/3/other, window math all 2027 + cycleDays 1–31, parser exact sums/storage/trend/R2 IA/GB-month/Workers µs-sampling-exceededResources, refusals/truncation/redaction, `not_configured` app DB alerting, 1-batch sync + envelope <45 KB + TTL skip + peak_used MAX, full hysteresis lifecycle, threshold validation, failure modes preserving last-good, recipient fallback privacy, atomic rollback + sequential fallback honesty, `getUsageSnapshot` live-size zero-network/schema-missing/no-D1, `createTestAlert` + `getAlerts` pagination/filters/injection safety.
- Staging remote tests: snapshot API/props, refresh `not_configured` path with live app DB size 491,520 B persisted, 9 thresholds seeded, rate limit 6×200+2×429, thresholds edit/restore, alerts ack/resolve/idempotency, role guards, public-host 404.
- Local workerd scheduled cron: `__scheduled` 200, fresh attempt timestamp, app DB metric 483,328 B persisted.
- Live GraphQL local run: 1 fetch HTTP 200, 0 warnings, real account metrics captured (see `MIGRATION_RESULTS.md` §5).
