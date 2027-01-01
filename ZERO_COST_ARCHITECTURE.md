# Zero-Cost Architecture (Cloudflare Free-Equivalent Budgets)

**Goal:** run INDTEC EXPO on Cloudflare D1/Workers/R2 with **₹0 incremental spend** on the existing Workers Paid (`standard`) account while never auto-upgrading billing or touching account spending limits. Staging live validation shows every Free-equivalent card normal (≤16.55% of 100k Workers requests/day, ≤1.82% D1 rows written/day, ≤0.10% D1 rows read/day, ≤3.58% R2 storage, negligible R2 ops). Neon remains the zero-change rollback.

---

## 1. Architecture at a glance

```text
Browser ──HTTPS──▶ Cloudflare edge (workers.dev staging / planned indtecexpo.com hosts)
                        │
                        ▼
             Worker: worker.ts (custom entry)
              ├─ fetch     → .open-next/worker.js (OpenNext Next.js 16 handler)
              │                ├─ D1 binding DB                 (records, admin_users, admin_sessions)
              │                ├─ D1 binding NEXT_TAG_CACHE_D1  (revalidations; same physical DB)
              │                ├─ R2 binding NEXT_INC_CACHE_R2_BUCKET (ISR incremental cache)
              │                ├─ service binding WORKER_SELF_REFERENCE (memoryQueue revalidation)
              │                └─ ASSETS (static files)
              │             → R2 media bucket `movox-indtecexpo` via SigV4 S3 API (admin uploads/previews)
              │             → Resend (email) / optional webhook / optional WhatsApp — only when configured
              └─ scheduled (cron, production only: */15 * * * *) → runQuotaChecks(env)
                               ├─ Cloudflare GraphQL Analytics API (1 fetch, 16 nodes, only when token configured)
                               └─ D1 quota_* tables (ONE db.batch() per sync)
```

**No** paid-only primitives are used: no Durable Objects, no KV, no Cloudflare Images binding, no paid cache-purge API, no Smart Placement, no external cron service, no Vercel KV/Analytics.

---

## 2. Resource inventory & cost surface

| Resource | Staging | Production | Cost posture |
|---|---|---|---|
| D1 database `indtec-expo-staging` (`485938c6-...`) | Created, migrated, imported, verified | — | Free-equivalent: 5M reads/day, 100k writes/day, 5 GB storage, 500 MB/DB |
| D1 `indtec-expo-production` (`c8e1631f-...`) | — | **Live** (APAC) — serving production traffic since Approval #2 cutover 2027-01-01; `records` 195 after first real encrypted enquiry; first cron persisted app DB size 491,520 B / 500,000,000 B | Same budgets; account Paid overage billed only if exceeded (monitors alert at 50/70/85/95/100%) |
| R2 cache bucket `indtec-expo-opennext-cache-staging` | Created (Standard) | — | Free tier: 10 GB-month Standard (account-wide) |
| R2 cache bucket `indtec-expo-opennext-cache` | — | **Live** (Standard, APAC) — bound to production Worker `indtec-expo` | Same |
| R2 media bucket `movox-indtecexpo` | Pre-existing, reused (only isolated test key uploaded+deleted) | Same | Existing object storage (~29.7 MB / 30 objects); untouched otherwise |
| R2 other 11 buckets | Pre-existing | Untouched | Included in account-wide R2 storage/ops budgets |
| D1 `dreamresort` | Pre-existing, untouched | Untouched | Included in account-wide D1 budgets |
| Cron triggers | `[]` (off) | **1 trigger `*/15 * * * *` live** — first run `2027-01-01T18:30:18.389Z` seeded 9 thresholds + app DB size (`not_configured`); after least-privilege analytics token was set, production manual sync at `18:59:11Z`/`19:00:36Z` returned **`status:"ok"`**, 0 warnings, 0 alerts | Free account limit 5/account; 3 used by `movox-admin-api`, 2 free; uses 1 |
| Worker | `indtec-expo-staging` | **`indtec-expo` live** across 4 custom domains with `workers_dev:false` (workers.dev 404); bundle ~3.54 MiB gzip fits Paid `standard` (Free 3 MiB compressed exceeded — caveat) | Free requests 100k/day; account Paid standard currently (no new spend created) |
| Cloudflare GraphQL Analytics | Read-only (owner token) | Same | Free API; 300 queries/5 min/user budget; we use 16 queries per 15-min sync = 64/hour max |
| Resend email | Off | Optional (owner decision) | Only on alert transitions/test (max 1 summary email per sync); free tier subject to Resend account |
| Webhook | Off | Optional owner URL | Only on alert transitions/test, max 1 POST per sync |
| Monitoring storage | D1 `quota_*` tables | Same | Tiny: ~10–15 upserted metric rows/day + 1 sync row; alerts/events only on transitions; `details_json` measured 20.5 KB (<45 KB cap) |

---

## 3. Zero-cost protections implemented in code

### 3.1 Query/index/read efficiency

- Indexes on `records` (`collection, updated_at`; `collection, stage`; `updated_at`), `admin_sessions` (`admin_id`, `expires_at`, `revoked_at`), and all quota tables (`metric_key, period_key`, `dedupe_key`, `resolution_status, last_triggered_at`, `service, status`, `alert_id, created_at`).
- In-memory read cache in `db.ts` (15 s TTL, bounded size, 60 s failure backoff) and `bumpCollectionVersion` invalidation (fixed to clear `d1|` keys too).
- Maintenance edge reader cache (30 s TTL + 60 s backoff) instead of DB read per request.
- Pagination everywhere: `getAlerts` clamps `pageSize` to 1–100 (default 25), caps `recentEvents` at 40 and per-alert events at 12 with bounded `IN (?1..?n)` params (≤100 params); admin tables/list pages query bounded sets; R2 storage/ops queries use limit caps with truncation warnings.
- Monitoring dashboard does **0 GraphQL calls on page render**: `getUsageSnapshot` reads only stored D1 rows + free `meta.size_after` from a single `DB` query; no client `setInterval`/polling anywhere (user actions refresh via POST → `router.refresh()` or one client fetch on filter/action).
- ISR/revalidation: public pages cached via R2 incremental cache + regional Cache API (`long-lived`), tag invalidation via D1 `revalidations` (no paid purge API).

### 3.2 Rate limiting & abuse controls

| Route | Limit (in-memory sliding window) |
|---|---|
| Public forms (visitor/contact/exhibitor) | 8/min per IP |
| Admin login | 5/min per IP |
| `POST /api/admin/system-usage/refresh` | 6/min per admin+IP (verified 6×200 + 2×429 on burst of 8) |
| `POST /api/admin/system-usage/thresholds` | 12/min per admin+IP |
| `POST /api/admin/system-alerts/[id]/acknowledge` & `resolve` | 30/min per admin+IP |
| `POST /api/admin/system-alerts/test` | 4/min per admin+IP |
| All new admin mutations | same-origin check (`isSameOrigin`) rejecting cross-origin with 403 |

Rate limiter uses lazy sweep once per 30 s inside `rateLimit()` — no global `setInterval` (workerd disallows timers in global scope).

### 3.3 Idempotency & safe retries on critical writes

- **Quota sync**: all writes (sync-state upsert, threshold seed `INSERT OR IGNORE`, metric/day upserts, alert/event inserts/updates) execute in **ONE `db.batch([...])`** (atomic; verified rollback leaves 0 metric rows, 0 threshold seeds, 0 alerts and sends 0 notifications on injected failure). If a binding lacks `batch`, falls back to sequential `.run()` with honest error messaging ("sequential", no rollback claim).
- **Daily metrics**: UPSERT on `(period_key = UTC YYYY-MM-DD, metric_key, scope)` with `peak_used = MAX(existing, excluded)` so retries never double-count or lose daily peaks.
- **Sync state**: singleton `id = 1` upserted in place; 60 s TTL guard on non-forced cron runs prevents accidental bursts; `force: true` only for explicit admin Refresh (rate-limited).
- **Alerts**: one open row per `dedupe_key = "${metricKey}:${scope}"`; trigger/escalate/step-down/recover transitions are deterministic and idempotent (verified full hysteresis matrix); `acknowledgeAlert`/`resolveAlert` are idempotent (`changed:false` on repeat; ack of resolved returns 409); external notifications are sent **only after the batch commit succeeds** (max 1 summary email + 1 webhook per sync), then delivery outcomes are written best-effort to `delivery_json` + notification events.
- **Admin CRUD**: D1 `UPDATE`/`DELETE` use `RETURNING`; CRUD round-trip verified; `revalidatePath` writes tag revalidations idempotently (`UNIQUE(tag) ON CONFLICT REPLACE`).
- **Public forms**: if DB write fails, registration/enquiry is not lost — falls back to email-only delivery and flags the desk copy; duplicate prevention via unique IDs/reference numbers and rate limits.

### 3.4 Quota-exhaustion & failure handling

- **D1 Free hard caps (5M reads / 100k writes per day)**: queries are small/bounded and indexed; on D1 errors, public data helpers fall back to static seed data, forms fall back to email-only with flags, maintenance edge falls back to `MAINTENANCE_OFF`/last-known cache, and `/api/admin/maintenance` GET surfaces DB failure honestly.
- **Workers Free 100k requests/day (Error 1027)**: static asset requests are free and served by `ASSETS`; dashboard avoids polling; alert cards warn at 50/70/85/95/100% of the account-wide Free-equivalent 100k/day budget before the cliff.
- **Monitoring blind spots**: when `CLOUDFLARE_ANALYTICS_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` are missing, sync status is `not_configured` (honest) while the app DB size 500 MB Free cap is still measured live from `meta.size_after` and alerted in the same batch. When GraphQL fails, last-good `details_json`/`last_success_at`/`data_as_of` are preserved (never zeros), open alerts are never auto-recovered, and errors are redacted.
- **R2**: overage is billed (not hard-blocked) if account storage/ops exceed Free; alerts target Free-equivalent thresholds early (10 GB-month, 1M Class A, 10M Class B); `InfrequentAccess` has no free tier and is tracked separately; rounding UP before free tier is modelled honestly.
- **Resend/webhook failure**: never blocks alert persistence; reason codes recorded without leaking recipient emails/tokens.

---

## 4. Why ₹0 incremental spend is credible (and its limits)

- The staging Worker, D1 database, R2 cache bucket and 3 test deployments all ran inside the account's existing plan; no paid add-ons, DOs, KV, Images or extra crons were added (cron slot usage 1-of-2-free planned for prod).
- Measured staging/account usage after a full day of testing is well under Free-equivalent budgets (max 16.55% Workers daily requests, 1.82% D1 written, 0.10% D1 read, 0.36 GB-month R2 run-rate → 1 rounded GB-month vs 10 free, 0 billable). Monitoring storage is a handful of rows and a ~20 KB sync snapshot.
- **Limits of the guarantee (honest):**
  - The account is on Workers Paid `standard` (shared with other projects); this migration does not change or claim to control that existing spend. Free-equivalent alerts are conservative early-warning targets for this app's share, not a billing hard cap.
  - R2 overage and Paid Workers/D1 overage are billed by Cloudflare if exceeded; only D1 Free/Workers Free hard caps block requests. Alerts are the protection.
  - The Worker bundle is ~3.54 MiB gzip — within Paid standard (10 MiB compressed) but above the Workers Free 3 MiB compressed script limit; if the account were downgraded to Workers Free, this bundle would need reduction or the app should stay on Vercel/Neon.
  - Resend email alerting depends on the owner's Resend plan/quota; monitoring caps notification sends (1 summary email + 1 webhook per sync, test alert 4/min admin+IP).
  - Any future production deployment must follow the approval gates in `PRODUCTION_DEPLOYMENT_GUIDE.md`; no prod resources have been created yet.
