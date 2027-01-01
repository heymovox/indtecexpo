# Cloudflare Free-Plan Limits (Verified) & Account Context

**Verified:** 2027-01-01 against official Cloudflare documentation snapshots kept outside the repo (`C:\Users\srina\AppData\Local\Temp\opencode\cf-docs\` and `%TEMP%\r2-limits.md`). Limits were **not assumed** from memory.

**Account:** `bd353c0d62cd43930be9dc17ff43396b` — Workers Paid **`standard`** (`usageModel: "standard"`, shared with unrelated projects). Nothing in this migration upgrades billing or changes account spending limits. Monitoring shows **Free-equivalent budgets as the primary alert targets** alongside Paid monthly inclusions because the account is shared and on Paid `standard`.

**Unit convention used everywhere in code (`src/lib/quota-catalog.ts`):** GB = 10⁹ bytes (decimal), MB = 10⁶ bytes.

---

## 1. D1 (SQLite)

| Limit | Free | Paid (`standard`) |
|---|---|---|
| Rows read | **5,000,000 / day** — hard error when exceeded; resets 00:00 UTC | 25B/month included (per Cloudflare docs), overage billed **$0.001 / M reads** |
| Rows written | **100,000 / day** — hard error when exceeded; resets 00:00 UTC | 50M/month included, overage billed **$1.00 / M writes** |
| Total storage | **5 GB** (`5,000,000,000 B`) | 5 GB included; max DB size 10 GB |
| Max database size | **500 MB** (`500,000,000 B`) per database | **10 GB** per database |
| SQL statement length | **100 KB** (`100,000 B`) | same |
| Bound parameters per query | **100** | same |
| Max row size | **2 MB** (`2,000,000 B`) | same |
| Max columns per table | **100** | same |

Verification notes:
- `PRAGMA page_count` fails on real D1 (`SQLITE_AUTH`) — exact live app DB size is read from **`meta.size_after`** on `env.DB` `.all()` reads (0 extra queries). Verified: staging `meta.size_after` = **491,520 B**, matching the live GraphQL `d1StorageAdaptiveGroups` app DB size 491,520 B.
- `d1StorageAdaptiveGroups` lags recent writes; live `meta.size_after` is always preferred on the admin dashboard.
- D1 analytics sampling cliff: `sampleInterval` is 1 for filter spans ≤14 days and ~10 for spans ≥15 days. Our queries split the 30-day trend into three disjoint ≤12-day windows (`p1/p2/p3`) so D1 rows read/written stay exact (`sampleInterval=1`) across every day of 2027 and every billing-cycle day setting.
- Test shim (`scripts/verify-quota.mjs`) enforces 100 bound params, 100,000 SQL bytes, and 2 MB bound payload; boolean/object/undefined bindings are rejected like D1.

---

## 2. Workers

| Limit | Free | Paid (`standard`) |
|---|---|---|
| Requests | **100,000 / day** — blocked with **Error 1027**; **static asset requests are free & unlimited** | 10,000,000 / month included (billed overage on Paid) |
| CPU | **10 ms per invocation** (per-request ceiling, not a pooled daily budget) | 30,000,000 CPU-ms/month included |
| Subrequests | **50 per invocation** (includes D1/R2 binding calls) | 50 per invocation cap on `standard` |
| Simultaneous open connections | **6 per invocation** | same |
| Cron Triggers | **5 per account** (account currently uses 3 for `movox-admin-api` → **2 free**; production uses **1**: `*/15 * * * *`) | up to 5 crons/account |
| Cron wall-clock duration | **15 minutes** | 15 minutes |
| `waitUntil` grace | **30 s** | 30 s |
| Environment variables | **64 per Worker, 5 KB max total** | same |
| Worker script size (compressed) | **3 MiB compressed** | 10 MiB compressed (observed staging bundle ~3.54 MiB gzip — see §5) |

Verification notes:
- Workers CPU fields in GraphQL are `cpuTimeUs` / `cpuTimeP50` / `cpuTimeP99` / `cpuTime` in **microseconds** (÷1000 → ms). Adaptive Groups sums are already sampling-weighted — we never multiply by `sampleInterval`; when `avg.sampleInterval > 1` the UI labels numbers as sampling-weighted estimates.
- `exceededResources` counts requests whose status is `exceededResources` (CPU/memory/resource-limit terminations).
- Cron handler (`worker.ts`) runs `runQuotaChecks(env, { force: false, trigger: "cron", cronExpression: event.cron })` inside `ctx.waitUntil(...).catch(...)` and never throws. Because OpenNext's request AsyncLocalStorage (`__cloudflare-context__`) is `undefined` in `scheduled` and `process.env` is populated from `env` only on the first `fetch` per isolate, quota modules read **`env.X` first, `process.env.X` fallback**, use only `env.DB` + `fetch`, and never import `lib/db`, `server-only`, `email.ts`, the Resend SDK, `admin-auth`, `next/*`, or `node:*`.
- Fire-and-forget cron checks are skipped if the previous attempt ran <60 s ago (`MIN_CHECK_INTERVAL_MS = 60_000`, only when `force: false`).

---

## 3. R2

| Limit / rule | Value |
|---|---|
| Free Standard storage | **10 GB-month** (`10,000,000,000` byte-months) |
| Free Class A operations | **1,000,000 / month** |
| Free Class B operations | **10,000,000 / month** |
| Free egress | Free |
| Infrequent Access (IA) | **No free tier** (tracked separately: `iaClassA`, `iaClassB`, `iaBytes`) |
| GB definition | **10⁹ bytes** |
| GB-month formula | Average of **daily PEAK** Standard storage over a 30-day period |
| Rounding | Cloudflare rounds GB-month **UP to the next whole GB BEFORE applying the free tier**. Code uses `Math.ceil` with an epsilon guard: exact `10.0` → 10 → 0 billable; `10.1` → 11 → 1 billable GB-month |
| New PAYG pricing from **2027-01-01** | Storage **$0.0185 / GB-month** (pre-2027 subscriptions keep $0.015 until 2027-03-15); Class A **$4.50 / M**; Class B **$0.36 / M** |
| Operation verbs | **15 Class A**, **8 Class B**, **3 Free** (`DeleteObject`, `DeleteBucket`, `AbortMultipartUpload`). Unlisted verbs are reported raw under `other` — never folded into Class A/B. Tracked separately for `Standard` vs `InfrequentAccess`. |
| Telemetry dimensions verified | `r2OperationsAdaptiveGroups`: `date, bucketName, actionType, storageClass`, sum `requests` (`avg` is not available on this dataset; `actionStatus` is not queried — all recorded requests are counted by `actionType`/`storageClass`). `r2StorageAdaptiveGroups`: latest snapshot filtered to last 3 hours; historical daily peaks from month start to today. |
| Storage telemetry lag | `r2StorageAdaptiveGroups` lags recent uploads/deletes; the dashboard displays the latest snapshot timestamp per bucket. |

R2 billing-cycle windows: calendar month-to-date **and** billing cycle-to-date using `QUOTA_BILLING_CYCLE_DAY` (1–31, default 1; `31` clamps to Feb 28/29 in shorter months). Both windows are computed and shown.

---

## 4. GraphQL analytics API budget

- Endpoint: `https://api.cloudflare.com/client/v4/graphql` (verified live HTTP 200, `errors: null`).
- Filter contract: use `_geq` + `_lt`/`_leq` bounds; `orderBy` only on selected dimensions.
- **16 nodes = 16 GraphQL queries per sync** against the account/user budget of **300 queries / 5 minutes** (scheduled every 15 min = 4 syncs/hour = 64 queries/hour, comfortably within budget; manual Refresh is rate-limited to 6/min per admin+IP).
- Limit truncation check: if a node returns `length >= limit`, a `truncatedNodes` warning is surfaced in `warnings` (never silently dropped).
- Missing node → sync fails (never stored as zero); failed syncs preserve last-good `details_json`, `last_success_at` and `data_as_of` and never auto-recover alerts.
- Verified live staging/account sync (2027-01-01T17:31:42Z and 17:33:59Z): 1 fetch, HTTP 200 in ~1.7–2.9 s, 16 nodes complete, **0 warnings**, `details_json` envelope **20,458–20,474 bytes** (< 45 KB cap), **1 `db.batch()`** write.

---

## 5. Measured usage & compliance on the shared account

**Free-equivalent card snapshot (2027-01-01T17:31:42Z, local live GraphQL sync):**

| Metric | Used | Free-equivalent quota | % | Status |
|---|---|---|---|---|
| D1 rows read today (account) | 5,229 | 5,000,000 | 0.10% | normal |
| D1 rows written today (account) | 1,821 | 100,000 | 1.82% | normal |
| D1 account storage | 503,808 B | 5,000,000,000 B | 0.01% | normal |
| App DB size (live `meta.size_after`) | 491,520 B | 500,000,000 B | 0.10% | normal |
| Workers requests today (account) | 16,552 | 100,000 | 16.55% | normal |
| Workers errors today (opt-in, disabled) | 23 | 100,000 ref | 0.02% | normal |
| R2 storage GB-month run-rate | 0.3576 GB-mo | 10 GB-mo | 3.58% | normal |
| R2 Class A ops (cycle) | 236 | 1,000,000 | 0.02% | normal |
| R2 Class B ops (cycle) | 272 | 10,000,000 | 0.00% | normal |
| R2 stored bytes (non-alertable) | 357,558,986 B | 10,000,000,000 B | 3.58% | normal |

Second live sample at 17:33:59Z: D1 read 5,310 / written 1,841; Workers requests 16,656; R2 Class A 269 / Class B 272 / free 4 / other 0; Workers avg CPU 4.127 ms, p50 0.709 ms, p99 38.581 ms, max 1,070.41 ms (sampling `avg.sampleInterval` 1.3668 → sampling-weighted estimate); avg subrequests 1.411; exceededResources 11; cron requests 22 (other account scripts).

- **R2 GB-month math (measured):** Standard account storage 357,558,986 B (35.8% of 1 GB) → avg daily peak 357,558,986 B → run-rate 0.357559 GB-month → rounded UP to **1 GB-month** → billable above 10 GB = **0**; accrued GB-month so far = 0.011919 (1 observed day).
- **Staging D1 account storage measured:** staging 491,520 B + untouched `dreamresort` 12,288 B = 503,808 B.
- **R2 app bucket `movox-indtecexpo`:** 29,659,863 B payload + 878 B metadata, 30 objects (sampled 2027-01-01T16:50Z); staging cache bucket `indtec-expo-opennext-cache-staging` bound and used (not in top-8 largest buckets by size).
- **Worker bundle size caveat (honest):** the latest staging deploy uploaded `14831 KiB` raw / **`3628.84 KiB` gzip (~3.54 MiB compressed)** with Worker startup ~268 ms (first deploy). This fits the account's Workers Paid `standard` script limit (10 MiB compressed) but **exceeds the Workers Free 3 MiB compressed script-size limit**. The app runs on the account's paid standard plan today; if the account were ever downgraded to Workers Free, the Worker bundle would need reduction, or the app should remain on Vercel/Neon (the supported zero-change rollback path). No paid features/overages are being incurred by the staging usage above.
- **Attribution quirk observed live:** Cloudflare `workersInvocationsAdaptive` reports invocations of Workers with Static Assets (our staging Worker) under `scriptName = "__unknown__"` even though scriptVersion IDs match our staging deployments (e.g. `a5f1ce84-1c4e-49da-9d2e-b9dbc2896332`). Account-wide totals include these requests (so the 100,000/day Free-equivalent alert is accurate), but app-only `QUOTA_APP_SCRIPTS` rows read 0. The dashboard labels `__unknown__` as unattributed (documented in `MONITORING_SETUP.md`).

---

## 6. Account-shared resource guardrails

- D1 `dreamresort` (`254df8d7-1caa-4197-a572-f87b2d5c065c`) — untouched; excluded from any migration/deletion.
- 11 pre-existing Standard R2 buckets — untouched.
- Other Workers/custom domains and `movox-admin-api`'s 3 cron triggers — untouched.
- Production D1 `indtec-expo-production` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`, APAC) and production R2 Standard cache bucket `indtec-expo-opennext-cache` (APAC) were created under explicit owner **Phase 12 Approval #1** (2027-01-01), migrated/imported from the final verified backup and integrity-verified exact canonical SHA-256 match. Under explicit **Approval #2**, production Worker `indtec-expo` (version `a3cf8d9a-7c55-4ae5-a6c0-2c29db3bb0eb`) was deployed, four custom domains attached (with exact-host routes overriding the pre-existing `blue-union-7eba` wildcard route), maintenance turned OFF (`18:27:13.497Z`), and production traffic cut over. First production cron at `18:30:18.389Z` seeded 9 thresholds and persisted live app DB size `491,520 B / 500,000,000 B` (status `not_configured` before analytics token existed). A least-privilege Account Analytics Read token was then configured on the production Worker (`CLOUDFLARE_ACCOUNT_ID` set; old over-privileged account token revoked); production manual sync at `18:59:11Z`/`19:00:36Z` returned `status:"ok"`, 0 warnings, 0 alerts with live production metrics: D1 today rows read **16,077 (0.32%)** / written **4,219 (4.22%)**; D1 storage account 995,328 B (0.02%), live app DB 512,000 B (0.10%); Workers account requests **19,454 (19.45%)**, errors 380, avg CPU 6.73 ms, p99 132.99 ms, avg subrequests 1.356, exceededResources 22, sampleInterval 1.3213; R2 cycle Class A 786 (0.08%) / Class B 788 (0.01%) / free 4 / other 0, Standard storage 407,774,080 B → run-rate 0.407774 GB-mo → rounded UP 1 GB-mo → billable 0. `workers_dev:false` deployed (custom domains only; workers.dev 404); `ADMIN_SESSION_SECRET`/`UNSUBSCRIBE_SECRET` rotated. Production has accepted a real encrypted exhibitor enquiry (`EXH-MYDBUQHRNRA2`, records now 195). Account plan/spending limits were not changed; `dreamresort`, 11 pre-existing R2 buckets and `blue-union-7eba`/its route remain untouched.
