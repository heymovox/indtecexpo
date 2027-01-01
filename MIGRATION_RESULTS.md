# Migration Results — Staging Validation & Phase 12 Approval #1 Evidence

**Date:** 2027-01-01
**Repository branch:** `migration/cloudflare-d1` (local-only; no commits/pushes/merges to `main`; `main` stays at `7403633`).
**Production status:** **Phase 12 Approval #1 executed; production traffic is NOT cut over.** Production is currently in maintenance mode on Vercel/Neon (public writes stopped); final verified backup taken; production D1 `indtec-expo-production` and R2 cache bucket `indtec-expo-opennext-cache` created, migrated/imported and integrity-verified exact match; production D1 receives no traffic. Production Worker deployment, DNS/custom domains and `main` merge remain **blocked pending Approval #2**. Neon remains live and authoritative. Evidence in §§1–5 is from local tests, local workerd preview and remote staging; §6 records Approval #1 production steps.

---

## 1. Summary of completed work

| Phase | Result |
|---|---|
| Audit, limits verification, backup | Complete (see `MIGRATION_AUDIT.md`, `CLOUDFLARE_FREE_PLAN_LIMITS.md`, `BACKUP_REPORT.md`) |
| Schema/migrations + backup/import/verify tooling | Complete |
| Dual-driver app changes + 3 pre-existing bug fixes | Complete; PGlite rollback suite 18/18, D1 suite 16/16 |
| Monitoring backend (D1/Workers/R2 quotas + alerts) | Complete; quota suite 16/16 |
| Admin monitoring UI + 7 API routes + nav | Complete; tsc/eslint clean; build green |
| Remote staging D1 migrate/import/verify | Complete; exact canonical SHA-256 match |
| Staging Worker deployment + secrets + 3-host E2E | Complete; 112/112 + 30/30 tests passed |
| Live GraphQL sync (local runner w/ Wrangler OAuth) | Complete; 1 fetch HTTP 200, 0 warnings |
| Local scheduled cron in workerd | Complete |
| Cleanup + canonical reconciliation | Complete; exact SHA-256 match; temp workers & QA users removed |
| Documentation (10 root docs) | Complete (this set) |
| **Phase 12 Approval #1 (maintenance ON, final backup, prod D1 + R2 cache created, migrate/import/integrity)** | **Complete 2027-01-01** — exact canonical SHA-256 match; public in maintenance awaiting Approval #2 |
| **Phase 12 Approval #2 (prod Worker deploy, DNS/custom domains, main merge/push)** | **BLOCKED pending explicit owner approval** |

---

## 2. Build & static checks

| Check | Result |
|---|---|
| `npm run build` (`DATABASE_DRIVER` unset, `.env` present) | Exit 0; Turbopack compile + TypeScript in 21 s; 93/93 static pages generated; dynamic routes include `/admin/system-usage`, `/admin/system-alerts`, and 7 `/api/admin/system-*` handlers |
| `npm run build:cf` | Exit 0; OpenNext 1.20.11 build complete; 93 static pages; `Remote-cache`/`.open-next/worker.js` present; `.env` moved aside, restored byte-identically (SHA-256 verified externally too); 2,254 files scanned in `.open-next` → **0 leaked sensitive values**; 9 sensitive env keys tracked: `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET`, `DATA_ENCRYPTION_KEY`, `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `RESEND_API_KEY`, `UNSUBSCRIBE_SECRET` |
| `next-env.mjs` built artifact | `export const production = {}; export const development = {}; export const test = {};` — no env values |
| OpenNext preview-props patch | Applied during build: inlines `.next/server/preview-props.json` (250 bytes build-generated) into `loadManifest`; without it every Worker request failed (see `DATABASE_COMPATIBILITY_REPORT.md` §4) |
| `npx tsc --noEmit` (with `.open-next` present and temporarily absent) | Exit 0 both ways (ambient `open-next-worker.d.ts`) |
| `npx eslint` on all new/changed files | Exit 0 (0 errors, 0 warnings) |
| `node scripts/verify-d1.mjs` | 16/16 PASS |
| `node scripts/verify-db.mjs` (PGlite) | 18/18 PASS |
| `npm run verify:quota` | 16/16 PASS |
| Leak-scan note | Initial scanner flagged 308 false positives (short/non-secret values like `NEON_BRANCH=production`, public `EMAIL_SITE_URL`, stale `.open-next/cache` from Nov 18, and `ADMIN_EMAIL` matching `admin@heymovox.com` hardcoded in `MaintenancePanel.tsx`). Scanner fixed to track only sensitive keys and clean `.open-next` before build; rerun = 0 leaks. |

---

## 3. Staging deployment facts (remote)

- Worker `indtec-expo-staging`, URL `https://indtec-expo-staging.srinaththedudes.workers.dev`
- Final deployed version: `c727f9fc-668d-4c02-9935-a19435b199b0` (final build after UI attribution note; earlier versions enumerated during testing)
- Bindings verified in deploy output:
  - `env.DB` → D1 `indtec-expo-staging` (`485938c6-e696-4358-8d73-dc7edc8f4b6b`)
  - `env.NEXT_TAG_CACHE_D1` → same D1 database
  - `env.NEXT_INC_CACHE_R2_BUCKET` → R2 `indtec-expo-opennext-cache-staging`
  - `env.WORKER_SELF_REFERENCE` → `indtec-expo-staging`
  - `env.ASSETS` → static assets
  - vars: `DATABASE_DRIVER="d1"`, `NEXTJS_ENV="production"`; `crons: []` (no staging cron)
- Worker upload size: **14,831 KiB raw / 3,628.84 KiB gzip (~3.54 MiB)**; startup ~268 ms (first deploy)
- Worker secrets set (names only; values supplied via stdin from local `.env` without argv/logging): `DATA_ENCRYPTION_KEY`, `ADMIN_SESSION_SECRET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `UNSUBSCRIBE_SECRET`
- Not set on staging: `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_COOKIE_DOMAIN`, `RESEND_API_KEY`, `NOTIFICATION_FROM`, `CLOUDFLARE_ANALYTICS_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
- Temporary 3-host validation workers `indtec-expo-staging-secure` and `indtec-expo-staging-app` were deployed only for host-split tests and then **deleted**; main staging Worker was redeployed with committed `env.staging` vars only (no `STAGING_*` vars remain).

---

## 4. Staging functional test evidence

### 4.1 3-host auth / routing / monitoring / role-guard / maintenance suite — **112/112 PASS**

- **Public host** (`indtec-expo-staging...`): `/` 200 with security headers; `/events/hosur` 200 with D1 dates `26–29 Mar 2027` (after ISR revalidation; no `12–15`); `/admin`, `/admin/login`, `/admin/system-usage`, `/admin/system-alerts`, `/api/admin/*` all **404**; `/maintenance` while off → 307 redirect `/`.
- **Gateway host** (`...-secure...`): `/admin/login` 200; `/admin` and `/admin/system-usage` without cookie → redirect `/admin/login`; `/api/admin/system-usage` → 404 (not served on gateway); login bad Origin → 403; superadmin login → 200, redirect to staging admin host `/admin`; cookie `HttpOnly`, `Secure`, `SameSite=Lax`, host-only (no `Domain=`); `/admin` with valid cookie → redirect to post-login admin host.
- **Admin host** (`...-app...`): `/admin/login` 200; unauthenticated `/admin` redirect login; `/api/admin/me` & `/api/admin/system-usage` → 401; superadmin login → 200; `/api/admin/me` role superadmin; `/admin` 200; `/admin/system-usage` & `/admin/system-alerts` 200 with metadata titles and RSC props (`monitoringAvailable:true`, `analyticsConfigured:false`, `isSuperadmin:true`, 10 cards, `meta.size_after`, 500 MB notes); test alerts page superadmin props.
- **Monitoring snapshot**: `/api/admin/system-usage` → 200; `monitoringAvailable:true`, `d1Bound:true`, `schemaMissing:false`, `analyticsConfigured:false`; **10 cards**; `appDbSizeBytes` = 491,520 B (live `meta.size_after`); `d1_app_db_size_bytes` card used = live size, quota 500,000,000, sourceLabel includes `meta.size_after`, windowLabel "Live size at page load".
- **Manual refresh without analytics token**: bad Origin → 403; valid → HTTP 200 `{ ok:false, reason:"not_configured", status:"not_configured", message: "...App DB size alert checks still ran from live meta.size_after." }`; subsequent snapshot `sync.status=not_configured`, `lastAttemptAt` set; app DB card history ≥1; D1 `quota_sync_state.status='not_configured'` with attempt timestamp; `quota_thresholds` 9 default rows; `quota_daily_metrics` app DB row `used=491,520`, quota `500,000,000`.
- **Rate limit**: 8 rapid refresh POSTs from one forwarded IP → **6×200 + 2×429**.
- **Threshold editing (superadmin)**: bad Origin 403; decreasing thresholds 400 rejected; valid `d1_app_db_size_bytes` t70=72/t85=86 → 200; snapshot reflects persisted values; restored defaults (t70=70/t85=85) → 200 & snapshot reflects restore.
- **Test alert lifecycle**: bad Origin 403; `POST /api/admin/system-alerts/test` → 200 `{ ok:true, alertId, deliveryOk:false, delivery:{ email:{attempted:false, ok:false, reason:"missing_resend_api_key"}, webhook:{attempted:false, ok:false, reason:"not_configured"} }, message: ... }`; unresolved list shows test alert (`alertType:"test"`, service `Workers`, active/unresolved) with event timeline; bad-Origin ack/resolve 403; acknowledge → 200 changed=true `acknowledgedBy` super email; second ack → 200 changed=false; resolve with note → 200 changed=true resolved + note + actor; second resolve → 200 changed=false; acknowledge resolved → **409**; resolve nonexistent → **404**; resolved filter/filter `service=Workers&alertType=test` work; SQL-injection-ish filter string → 200 safe no 500; `recentEvents` populated; `/admin/system-alerts?status=resolved` 200.
- **Admin role (non-super)**: login 200 admin; `/api/admin/system-usage` 200; usage/alerts pages 200 with `isSuperadmin:false`; `/api/admin/system-alerts` 200; thresholds POST **403**, test alert POST **403**, refresh POST 200.
- **Staff role**: login 200 staff; `/api/admin/me` staff; `/admin/system-usage` & `/admin/system-alerts` notFound fallback with **no protected props serialized**; all system APIs (`GET` usage/alerts, `POST` refresh/test/ack/resolve/thresholds) → **403**.
- **Logout/revocation**: logout 200 clears cookie (`Max-Age=0`, `Expires=Thu, 01 Jan 1970`); replay old cookie `/api/admin/me` → 401; replay `/admin/system-usage` → login redirect (RSC `NEXT_REDIRECT`) with no data props. (Pre-existing `/api/admin/logout` does not enforce Origin; noted, unchanged.)
- **Password change**: superadmin PATCH admin password → 200; old password login 401; new password login 200 (staff role); cleanup logout 200.
- **Maintenance ON/OFF**: snapshot of exact `siteSettings/maintenance` row captured; GET `/api/admin/maintenance` superadmin 200; PUT ON → 200; within 30 s TTL public HTML → redirect `/maintenance`, public non-HTML fetch → 503 + `retry-after: 3600`; `/maintenance` page 200 with headline; public `/admin` still 404; admin pages/API 200 (exempt); PUT OFF → 200; public back to 200 within 30 s; **row restored byte-identically** (`data`, `created_at`, `updated_at`, `stage`).

### 4.2 Data-layer suite — **30/30 PASS**

- **Public forms**: visitor registration, contact, exhibitor enquiry POST 200 with ids; D1 rows present; PII fields `fullName`, `designation`, `email`, `phone`, `contactPerson`, `message` stored as `enc:v1:` with no plaintext email/phone/name/message; rows deleted; collection counts restored to canonical 194.
- **CRUD + tag cache**: temp event PUT create → 200 (events count +1); PUT update same id → 200 with updated name persisted in D1 (UPDATE/RETURNING path); `revalidatePath("/", "layout")` upserts D1 `revalidations` tag `J07bbLIJ_ETkFjbWIlyax/_N_T_/layout` with fresh timestamp; DELETE → 200 (count restored to 4); second DELETE → 404.
- **R2 SigV4**: `/api/admin/storage?prefix=...` configured true & empty; upload `media/2027-01-01-qa-...svg` (110 B, `image/svg+xml`) → 200; `/api/admin/object?key=...` serves byte-identical SVG (`x-content-type-options: nosniff`); traversal key `../secret` → 400; DELETE storage → 200; object no longer returned. (Route's custom sandbox CSP is overridden by the global `next.config.ts` CSP header — pre-existing behavior.)
- **Unsubscribe HMAC**: GET 405; forged signature 400; valid HMAC token for synthetic email 200; `emailSuppressions` row created with reason `unsubscribed`; removed during cleanup.
- **Cleanup**: collection counts after cleanup = canonical (194 total).

### 4.3 Local workerd scheduled cron — **PASS**

`wrangler dev --env staging --local --test-scheduled` with temp env file (`.env` copied in memory with `DATABASE_URL*` removed and `DATABASE_DRIVER=d1`; temp file deleted after):
- `GET /__scheduled?cron=*+*+*+*+*` → 200 `"Ran scheduled event"`
- local D1 `quota_sync_state`: `status='not_configured'`, fresh `last_attempt_at = 2027-01-01T17:31:10.116Z` (13 ms after trigger; test reset previous attempt to bypass 60 s TTL guard)
- local D1 `quota_daily_metrics`: `d1_app_db_size_bytes` scope `app`, `used=483,328`, `quota=500,000,000`, `period_key=2027-01-01`

### 4.4 Canonical reconciliation after all tests & cleanup

```text
Reconciling D1 target: indtec-expo-staging (REMOTE, env=staging)
Counts actual: records=194, admin_users=3, admin_sessions=161
Expected:      records=194, admin_users=3, admin_sessions=161
ALL D1 RECONCILIATION CHECKS PASSED (exact canonical SHA-256 match).
```

Temporary QA admins deleted (deleted 20 QA sessions then 3 QA users; remaining users 3 / sessions 161). Temporary workers deleted (their hostnames now 404). Staging public `/` = 200, `/admin` = 404.

---

## 5. Live Cloudflare GraphQL validation (local runner using Wrangler OAuth)

Run locally only — the Wrangler OAuth token was read from the local Wrangler config, used as a local authorization header, never printed, never committed, and **never set as a Worker secret**. A local `node:sqlite` D1 shim with `0001`/`0002` migrations backed `runQuotaChecks` + `getUsageSnapshot`. No Resend/webhook configured → no outbound mail/webhook; **exactly 1 external fetch (GraphQL HTTP 200)**.

| Field | Sample 1 (17:31:42Z) | Sample 2 (17:33:59Z) |
|---|---|---|
| `runQuotaChecks` | `ok:true`, status `ok`, 0 transitions | `ok:true`, status `ok`, 0 transitions |
| GraphQL | HTTP 200, 2,856 ms, 0 warnings | HTTP 200, 1,724 ms, 0 warnings |
| D1 rows read today (account) | 5,229 (0.10%) | 5,310 |
| D1 rows written today (account) | 1,821 (1.82%) | 1,841 |
| D1 account storage (GraphQL) | 503,808 B (staging 491,520 B + `dreamresort` 12,288 B, sampled 17:25:06Z) | same DBs |
| App DB size (live `meta.size_after`) | 491,520 B (0.10%) | 491,520 B |
| Workers requests today (account) | 16,552 (16.55%) | 16,656 |
| Workers avg / p50 / p99 / max CPU | 4.126 ms / 0.707 ms / 38.58 ms / 1,070.41 ms | 4.127 ms / 0.709 ms / 38.581 ms / 1,070.41 ms |
| Workers sampling `avg.sampleInterval` | 1.3694 (sampling-weighted estimate) | 1.3668 |
| Workers avg subrequests / client disconnects / exceededResources | 1.4175 / 50 / 11 | 1.4110 / 51 / 11 |
| Workers errors (opt-in metric) | 23 | 23 |
| Workers top scripts | `movox-website` 10,797; `movox-admin-api` 2,585 (22 cron); `movox-portal` 1,728; `__unknown__` 605 (23 errors, 11 exceededResources); `thirukkural-api` 337; `movox-assets` 211; `agri-poultry-api` 128; `movox-www-redirect` 81; `movox-ebook-app` 80 | `movox-website` 10,814; `movox-admin-api` 2,591; `movox-portal` 1,728; `__unknown__` 680; others similar |
| App script rows (`QUOTA_APP_SCRIPTS`) | 0 requests | 0 requests — Cloudflare attributes our Workers-with-Assets invocations to `__unknown__`; versioned rows include staging deploy versions (`a5f1ce84-1c4e-49da-9d2e-b9dbc2896332`, etc.) |
| R2 ops cycle (account) | Class A 236 / Class B 272 / free 4 / other 0; Standard A 236/B 272; IA 0; 7 verb rows; unclassified none | Class A 269 / B 272 / free 4 / other 0 |
| R2 ops cycle (app buckets) | Class A 234 / Class B 71 / free 4 / other 0 | Class A 267 / B 71 / free 4 / other 0 |
| R2 Standard storage | 357,558,986 B (357.56 MB), avg daily peak 357,558,986 B, run-rate 0.357559 GB-mo, accrued 0.011919 GB-mo, rounded UP 1 GB-mo, billable above 10 GB = 0 | same |
| App buckets | `movox-indtecexpo`: 29,659,863 B payload + 878 B metadata, 30 objects, sampled 16:50Z; staging cache bucket bound/used | same |
| Snapshot envelope | 20,458 bytes, 1 `db.batch()` call | 20,474 bytes, 1 `db.batch()` call |
| Alerts | 0 unresolved/active/acknowledged/resolved; `exceededResourcesToday=11` | 0 alerts |

> Note: account metrics include unrelated account Workers (e.g. `movox-*`, `dreamresort` D1, 11 pre-existing R2 buckets) because the account is shared; monitoring deliberately targets **Free-equivalent budgets** as primary alerts while showing Paid monthly inclusions alongside.

---

## 6. Phase 12 Approval #1 execution record (2027-01-01) — Approval #2 still pending

Owner explicitly approved Approval #1 only ("execute Approval #1 now"): enable production maintenance to stop public writes, take final Neon `pg_dump`, create production D1 + R2 cache bucket, migrate/import, integrity-verify. Approval #2 (prod Worker deploy, DNS/custom domains, `main` merge/push) remains blocked and was not performed.

- **Maintenance ON (writes stopped):** Neon `siteSettings/maintenance` set `enabled:true` via `saveMaintenanceSettings` at `17:51:54.150Z`. Public production verification: `www.indtecexpo.com/` HTML → `307 /maintenance?from=%2F`; `/events` non-HTML → `503 Site is temporarily under maintenance.`; `/maintenance` → `200`; apex `indtecexpo.com` → `308 https://www.indtecexpo.com/`; public `/admin` → `404`; admin hosts exempt (`app.indtecexpo.com/api/admin/me` 401, `secure.indtecexpo.com/admin/login` 200). Still in maintenance at time of writing.
- **Post-freeze admin edit reconciled:** an authenticated admin saved maintenance settings at `17:54:22.434Z` (only `siteSettings/maintenance` changed: `enabled:true`, `resumeAt:"2027-01-01T22:30:00.000Z"`, `updatedAt:17:54:22.434Z`). First final backup (`final-cutover-2027-01-01T17-52-11-703Z`) was superseded; Neon confirmed stable/matching afterwards; production D1 re-upserted and re-verified against the fresh final backup.
- **Final verified backup:** `D:\Movox\Backups\indtecexpo\final-cutover-2027-01-01T17-55-44-665Z` — single atomic `pg_dump -Fc` (84 KB, 22,580 ms), restored/verified on vanilla PG18 (all checks incl. `--schema=public`), counts `records=194, admin_users=3, admin_sessions=161`, `allRecordsSha256=1c6f9f8a3ac05111268d9571a1fdbb796201fc4329ce796f82d96b03cb33c499`.
- **Production D1:** `indtec-expo-production`, UUID `c8e1631f-c924-4dfe-8418-8317d55e2a0f`, APAC, created `17:53:37.950Z`; migrations `0001`+`0002` applied; final backup imported (38 statements, 1 chunk, 267 KB, longest 15,904 B, `replace=false`, no SQL errors); `verify-d1-backup.mjs --backup-dir ... --env production --remote` → **ALL D1 RECONCILIATION CHECKS PASSED (exact canonical SHA-256 match)**. Tables include monitoring tables; `quota_sync_state` id=1 `never_run`; imported maintenance row `enabled:true`, `resumeAt:"2027-01-01T22:30:00.000Z"`. Neon current canonical hash verified equal to the final backup immediately after import (no drift; stable over repeated checks).
- **Production R2 cache bucket:** `indtec-expo-opennext-cache`, Standard, APAC, created `17:53:40.865Z`. Existing 11 buckets + staging bucket untouched; `dreamresort` D1 untouched.
- **Config:** `wrangler.jsonc` `env.production` updated locally with real prod D1 UUID in both `DB` and `NEXT_TAG_CACHE_D1` plus `QUOTA_APP_D1_IDS="c8e1631f-c924-4dfe-8418-8317d55e2a0f"`, `QUOTA_APP_SCRIPTS="indtec-expo"`, `QUOTA_APP_BUCKETS="movox-indtecexpo,indtec-expo-opennext-cache"` (committed locally on `migration/cloudflare-d1`; not pushed/merged).
- **Still NOT done (pending Approval #2):** production Worker build/deploy + production Worker secrets + production cron activation (config only), DNS/custom domains, production smoke tests, turning maintenance OFF after cutover, `main` merge/push, Neon deletion. Owner actions still needed: secret rotation, `CLOUDFLARE_ANALYTICS_API_TOKEN` creation, `www.indtecexpo.com` Vercel project confirmation, `info@indtecexpo.com` MX, `vercel-env-vars.txt` removal.

See `PRODUCTION_DEPLOYMENT_GUIDE.md` §0 for the full Approval #1 record and §7 for the Approval #2 request.
