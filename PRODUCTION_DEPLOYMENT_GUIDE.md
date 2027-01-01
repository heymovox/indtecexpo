# Production Deployment Guide — Phase 12 Cutover (COMPLETE + post-cutover owner actions executed)

**Date:** 2027-01-01 (updated after post-cutover owner actions)
**Status:** **Phase 12 cutover COMPLETE and production monitoring active.** Both Approval #1 and explicit Approval #2 were granted by the owner and executed. Production traffic for `indtecexpo.com`, `www.indtecexpo.com`, `secure.indtecexpo.com`, `app.indtecexpo.com` is served by the production Cloudflare Worker `indtec-expo` (version from latest post-cutover deploy with `workers_dev:false`; prior cutover version `a3cf8d9a-7c55-4ae5-a6c0-2c29db3bb0eb`) backed by D1 `indtec-expo-production` and R2 cache bucket `indtec-expo-opennext-cache`; maintenance is OFF on production D1; production smoke tests passed and the first real post-cutover exhibitor enquiry was encrypted/persisted on D1 (`EXH-MYDBUQHRNRA2`, records now 195). A least-privilege Account Analytics token (`indtec-expo-analytics-read-20270101`, Account Analytics Read only) is set on the production Worker; production manual sync at `18:59:11Z` / `19:00:36Z` returned **`status:"ok"`** with 0 warnings, 10 cards, 9 thresholds seeded, 0 alerts. `ADMIN_SESSION_SECRET` and `UNSUBSCRIBE_SECRET` were rotated on production+staging Workers and local `.env`; the over-privileged `indtecexpoadmin` account token was revoked; `vercel-env-vars.txt` was moved to an ACL-restricted external backup; `workers_dev:false` was deployed for production (`workers.dev` now 404); `main` is merged/pushed to `origin` (`heymovox/indtecexpo`), secondary `bit` remote untouched. Neon remains live (untouched except the approved maintenance row captured in the final backup) for rollback until the owner explicitly authorizes deletion.

**Hard rule:** obtain **explicit owner approval** before each of: production DB config change, disabling production writes, production cutover, DNS change, resource deletion, activating paid services, deploying/creating production D1 or the production R2 cache bucket, and merging/pushing `main`. Never commit/paste secrets; never auto-upgrade billing or touch spending limits.

---

## 0. Approval #1 execution record (2027-01-01)

Owner answered an explicit confirmation ("Yes — execute Approval #1 now") covering: enable production maintenance to stop public writes, take final Neon `pg_dump`, create production D1 + production R2 cache bucket, migrate/import, and integrity-verify. Approval #2 (prod Worker deploy, DNS, main merge) was explicitly excluded and has not been performed.

- **Maintenance ON (public writes stopped):** `saveMaintenanceSettings` called against Neon at `2027-01-01T17:51:54.150Z` with `enabled:true` (existing empty headline/message preserved). Propagation observed within ~5 s (edge TTL 30 s):
  - `https://www.indtecexpo.com/` (Accept text/html) → `307 /maintenance?from=%2F`
  - `https://www.indtecexpo.com/events` (Accept application/json) → `503 Site is temporarily under maintenance.`
  - `https://www.indtecexpo.com/maintenance` → `200` maintenance page
  - `https://indtecexpo.com/` → `308 https://www.indtecexpo.com/`
  - public `https://www.indtecexpo.com/admin` → `404`; admin hosts exempt: `https://app.indtecexpo.com/api/admin/me` → `401`, `https://secure.indtecexpo.com/admin/login` → `200`
- **Post-freeze admin maintenance edit reconciled:** at `2027-01-01T17:54:22.434Z` an authenticated admin (existing session, admin host exempt) saved maintenance settings in Neon, changing only the single `siteSettings/maintenance` row (`enabled:true`, `resumeAt: "2027-01-01T22:30:00.000Z"`, `updatedAt: 2027-01-01T17:54:22.434Z`). The first final backup (`final-cutover-2027-01-01T17-52-11-703Z`, allRecordsSha256 `d4adb9ab…`) was therefore superseded. A fresh atomic verified backup was taken after confirming Neon was stable; production D1 was re-upserted and re-verified against it. Neon did not change otherwise (counts 194 / 3 / 161; admin_users/admin_sessions hashes identical to pre-freeze backup).
- **Final verified canonical backup:** `D:\Movox\Backups\indtecexpo\final-cutover-2027-01-01T17-55-44-665Z`
  - Single `pg_dump --format=custom` archive 84 KB (22,580 ms), restored/verified on vanilla PG18 (all checks passed incl. `--schema=public`)
  - Counts: `records` 194, `admin_users` 3, `admin_sessions` 161 (allThreeTables 358)
  - `allRecordsSha256`: `1c6f9f8a3ac05111268d9571a1fdbb796201fc4329ce796f82d96b03cb33c499`
  - `siteSettings` collection SHA-256: `24ad6219902d56fc33633807e56f23d7bd3c24156418b04b279161d53acd6d85`
  - `adminUsersSha256`: `5c81ee2eaab7e93c643667803baa32594091650c52c5629ea265c1f68702552e`
  - `adminSessionsSha256`: `64cae5fc05e8ddbaa0d06353a5d11ddb8c2e61e4296bfbb99e1566cc5982b202`
- **Production D1:** `indtec-expo-production`, UUID `c8e1631f-c924-4dfe-8418-8317d55e2a0f`, location hint APAC, created `2027-01-01T17:53:37.950Z`.
  - `node scripts/migrate-d1.mjs --env production --remote --allow-production` applied `0001_init.sql` + `0002_monitoring_and_cache.sql` (schema versions 1, 2).
  - `node scripts/import-d1.mjs --backup-dir ... --env production --remote --allow-production`: verified backup integrity, 38 statements, 1 chunk (267 KB), longest statement 15,904 B, `replace=false`, no SQL errors.
  - `node scripts/verify-d1-backup.mjs --backup-dir "D:\Movox\Backups\indtecexpo\final-cutover-2027-01-01T17-55-44-665Z" --env production --remote` → **`ALL D1 RECONCILIATION CHECKS PASSED (exact canonical SHA-256 match)`** (194 / 3 / 161).
  - Tables present: `records`, `admin_users`, `admin_sessions`, `revalidations`, `quota_daily_metrics`, `quota_sync_state` (`id=1`, `status='never_run'`), `quota_thresholds`, `quota_alerts`, `quota_alert_events`, `schema_migrations`. Imported maintenance row: `enabled:true`, `resumeAt:"2027-01-01T22:30:00.000Z"`, `updatedAt:"2027-01-01T17:54:22.434Z"`. `revalidations` rows: 0 (no Worker deployed yet).
  - Neon current canonical SHA-256 verified equal to the final backup manifest immediately after import (no post-backup drift; stable over repeated checks).
- **Production R2 cache bucket:** `indtec-expo-opennext-cache`, created `2027-01-01T17:53:40.865Z`, location hint APAC, default storage class Standard. Pre-existing 11 R2 buckets and `indtec-expo-opennext-cache-staging` untouched.
- **Config updated locally:** `wrangler.jsonc` `env.production` now has the real D1 UUID in both `DB` and `NEXT_TAG_CACHE_D1` (same physical DB) and non-secret `QUOTA_APP_D1_IDS="c8e1631f-c924-4dfe-8418-8317d55e2a0f"`, `QUOTA_APP_SCRIPTS="indtec-expo"`, `QUOTA_APP_BUCKETS="movox-indtecexpo,indtec-expo-opennext-cache"`. Committed only locally on `migration/cloudflare-d1`; **not pushed or merged to `main`**.
- **Not done (awaiting Approval #2):** production Worker build/deploy, production Worker secrets upload, production cron activation (config only until deployed), custom domains/DNS, Vercel cutover, `main` merge/push, Neon deletion. **Production public site remains in maintenance mode until Approval #2 cutover completes.**

---

## 0.1 Approval #2 execution record (2027-01-01) — production cutover

Owner granted explicit Approval #2 ("Approval #2 granted — proceed with cutover").

- **Production Worker deployed:** `indtec-expo` (current version `a3cf8d9a-7c55-4ae5-a6c0-2c29db3bb0eb`, created `18:26:43.102Z`; initial deploy `f2e50310-b8e9-4508-881d-6aa5c7334648` at `18:08:40Z`). Bindings verified: `DB`→`indtec-expo-production`, `NEXT_TAG_CACHE_D1`→same D1, `NEXT_INC_CACHE_R2_BUCKET`→`indtec-expo-opennext-cache`, `WORKER_SELF_REFERENCE`→`indtec-expo`, `ASSETS`, vars `DATABASE_DRIVER=d1`, `NEXTJS_ENV=production`, `QUOTA_APP_D1_IDS=c8e1631f-c924-4dfe-8418-8317d55e2a0f`, `QUOTA_APP_SCRIPTS=indtec-expo`, `QUOTA_APP_BUCKETS=movox-indtecexpo,indtec-expo-opennext-cache`; trigger `*/15 * * * *` (1 cron). Bundle `Total Upload: 14832.04 KiB / gzip: 3629.04 KiB`; `https://indtec-expo.srinaththedudes.workers.dev` also live (maintenance OFF → 200 public).
- **Production Worker secrets uploaded via stdin bulk (names only):** `DATA_ENCRYPTION_KEY`, `ADMIN_SESSION_SECRET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `UNSUBSCRIBE_SECRET`, `RESEND_API_KEY`, `NOTIFICATION_FROM`, `EMAIL_SITE_URL`, `CLOUDFLARE_ACCOUNT_ID`. Not set: `CLOUDFLARE_ANALYTICS_API_TOKEN` (owner action pending), `ADMIN_EMAIL`/`ADMIN_PASSWORD`/`DATABASE_URL*` (deliberately excluded).
- **DNS / custom domains:** the first custom-domain attach failed with Cloudflare `100117` because existing Vercel DNS records for `indtecexpo.com`/`www`/`app`/`secure` were externally managed; the Wrangler OAuth token has no DNS write scope (403) and the owner-provided account token (`cfat_…`) lacked Zone DNS permissions (only Account DNS Settings). Owner manually deleted the existing A/CNAME records for the four hostnames; `wrangler deploy --env production` then attached custom domains successfully. Cloudflare created managed proxied DNS records + certificates (all four custom domain records `enabled:true` with cert IDs; public DNS resolves to Cloudflare proxy IPs `104.21.3.98` / `172.67.153.126`).
- **Wildcard route conflict resolved without touching the other Worker:** an existing zone route `*.indtecexpo.com/*` → `blue-union-7eba` (no `fetch()` handler, threw 500) intercepted `www/secure/app` ahead of custom domains (apex worked because wildcard does not match apex). Added more specific exact-host routes in `wrangler.jsonc` `env.production.routes` → `indtec-expo`: `indtecexpo.com/*`, `www.indtecexpo.com/*`, `secure.indtecexpo.com/*`, `app.indtecexpo.com/*` (alongside the 4 `custom_domain` entries). The pre-existing `blue-union-7eba` Worker/route was left untouched. Redeploy succeeded with routes + custom domains + cron.
- **Custom-host verification while maintenance ON:** all four hosts served by Worker (`cf-ray`, no `x-vercel-id`): `www`/apex `/` HTML → `307 /maintenance?from=%2F`, non-HTML `/events` → `503`, `/maintenance` → `200`, public `/admin` & `/api/admin/*` → `404`; `secure` `/admin/login` → `200`, `/api/admin/system-usage` → `404`; `app` `/api/admin/me` → `401`, `/admin/system-usage` HTML → `307 https://secure.indtecexpo.com/admin/login?next=...`.
- **Maintenance turned OFF on production D1:** `2027-01-01T18:27:13.497Z` (normalised row update preserving `headline`, `message`, `resumeAt:"2027-01-01T22:30:00.000Z"`, `createdAt`, `created_at`, `stage`; `enabled:false`, updated `updatedAt`/`updated_at`). Public `www /` returned `200` via Worker immediately after propagation.
- **Production smoke tests:** all core checks passed — `www` `/` 200 + security headers (DENY/nosniff/CSP/HSTS); `/events`, `/gallery`, `/blog`, `/visitors/register`, `/floor-plan`, `/about`, `/contact`, `/exhibitors` 200 via Worker; Next static asset 200; `/robots.txt` 200; `/events/hosur` shows D1 dates **`26–29 Mar 2027`** (not static `12–15`); `/maintenance` while off redirects `/`; public `/admin*` and `/api/admin/*` 404 on `www` and apex; apex `/` 200 directly (no Vercel 308); `secure` login 200, `/admin` redirects `/admin/login`; `secure POST /api/admin/login` bad Origin → 403; `app` `/api/admin/me`, `/api/admin/system-usage`, `/api/admin/system-alerts` unauth → 401; `app` `/admin`, `/admin/system-usage`, `/admin/login` redirect to `https://secure.indtecexpo.com/admin/login`; `www GET /api/unsubscribe` → 405.
- **Live write observed:** a real exhibitor enquiry (`EXH-MYDBUQHRNRA2`) was submitted at `18:29:39.615Z` after reopening and persisted on production D1 with `contactPerson`, `designation`, `phone`, `email` as `enc:v1:` ciphertext and no plaintext PII-like fields. Production D1 counts after cutover: `records` 195 (`exhibitorEnquiries` 12, others unchanged), `admin_users` 3, `admin_sessions` 161. The enquiry was **not** deleted.
- **Production monitoring/cron verified:** first cron tick at `2027-01-01T18:30:18.389Z` wrote `quota_sync_state.status='not_configured'` with message `CLOUDFLARE_ANALYTICS_API_TOKEN secret is not set on this Worker (needs Account Analytics: Read).`, seeded **9** `quota_thresholds`, persisted `quota_daily_metrics` `d1_app_db_size_bytes` (`used=491,520`, `quota=500,000,000`, `period_key=2027-01-01`), 0 alerts. Full GraphQL quota telemetry activates once the owner adds the analytics token secret.
- **Rollback posture:** Neon is untouched/live; final pre-cutover backup `final-cutover-2027-01-01T17-55-44-665Z` retained outside repo; production R2/D1 and custom domain records exist; old Vercel DNS record targets are documented in `ROLLBACK_GUIDE.md`. See `ROLLBACK_GUIDE.md` §3 for post-cutover rollback.
- **Pending owner cleanup:** add `CLOUDFLARE_ANALYTICS_API_TOKEN` (Account Analytics: Read; `CLOUDFLARE_ACCOUNT_ID` is already set), rotate previously exposed secrets and update them in Vercel + Worker secrets, remove/invalidate the unused `CLOUDFLARE_DNS_API_TOKEN` entry from local `.env` and revoke that account token, remove/securely store `vercel-env-vars.txt`, confirm `www.indtecexpo.com` Vercel project mapping (Vercel project `movo-x2/indtecexpo`, deployment `EdJqegsRdVmfbYs3NwTg8NNsfn5j`), set up `info@indtecexpo.com` + MX, decide whether to set `workers_dev:false`, and do not delete Neon until explicitly authorized after validation.

---

## 0.2 Post-cutover owner actions executed (2027-01-01, by agent on owner request)

- **Analytics token (least privilege):** created account-owned token `indtec-expo-analytics-read-20270101` (id `cd882b660a6b2bb3435362282d2f7320`, permission **Account Analytics Read** only), verified GraphQL HTTP 200 `errors:null`, uploaded to production Worker secret `CLOUDFLARE_ANALYTICS_API_TOKEN` via stdin bulk, saved to local `.env` (`CLOUDFLARE_ANALYTICS_API_TOKEN`). Old over-privileged token `indtecexpoadmin` (id `a77220cc9da76b3152efdbf90be90715`, had Account API Tokens Write/Read + Account DNS Settings Write/Read + Account Analytics Read) was **revoked** (`DELETE` 200; verify now 401) and removed from `.env`.
- **Production live monitoring verified:** manual superadmin refresh at `2027-01-01T18:59:11.931Z` and again after secret rotation at `19:00:36.138Z`: `ok:true, status:"ok", errors/warnings:[]`, 0 alerts, 0 notifications. Live production metrics (19:00:36Z): D1 today rows read **16,077** / written **4,219** (app rows read 9,569 / written 2,375; queries 1,677 read / 219 write); D1 storage account **995,328 B** (GraphQL app DB 491,520 B, live app DB size from `meta.size_after` **512,000 B** = 0.10%); Workers account requests **19,454** (19.45%), errors 380, avg CPU **6.734 ms**, p99 **132.994 ms**, avg subrequests **1.356**, `sampleInterval` 1.3213, exceededResources 22; R2 cycle Class A **786** / Class B **788** / free 4 / other 0 (app buckets 412 / 482 / 4 / 0), R2 Standard storage **407,774,080 B** → run-rate 0.407774 GB-month → rounded UP **1 GB-month** → billable above 10 GB = **0**; 9 thresholds seeded; all 10 cards `normal`.
- **Authenticated production admin smoke (15/15 PASS, run twice — before and after secret rotation):** temporary superadmin created via `admin-user-d1.mjs` (random password, non-deliverable email), gateway login `POST https://secure.indtecexpo.com/api/admin/login` → 200 superadmin redirect `https://app.indtecexpo.com/admin`, cookie has **`Domain=.indtecexpo.com`** + `Secure` + `HttpOnly` + `SameSite=Lax`; `app /api/admin/me` with shared cookie → 200 superadmin; `/api/admin/system-usage` 200 with `analyticsConfigured:true`, 10 cards; refresh 200 `status:"ok"`; `/admin/system-usage` + `/admin/system-alerts` HTML 200 with `isSuperadmin:true` + `analyticsConfigured:true`; `/api/admin/system-alerts` 200; `/api/admin/maintenance` 200 `enabled:false`; `/admin` 200; logout 200 + revoked cookie replay 401. Temp superadmin + its sessions deleted in `finally`; counts restored to `admin_users=3`, `admin_sessions=161`, 0 leftover temp users.
- **Secret rotation (Worker-managed scope):** `ADMIN_SESSION_SECRET` and `UNSUBSCRIBE_SECRET` regenerated (32 random bytes base64url each) and set on **production and staging Workers** + local `.env` (old sessions invalidated → admins must re-login; old unsubscribe links invalidated → new emails use new token). Local `ADMIN_PASSWORD` cleared (`ADMIN_PASSWORD=`). Re-ran production admin smoke after rotation (15/15 PASS) and all local suites (`verify-d1` 16/16, `verify-db` 18/18, `verify-quota` 16/16) — all green.
- **Local hygiene:** `vercel-env-vars.txt` moved from repo root to ACL-restricted `D:\Movox\Backups\indtecexpo\private\vercel-env-vars.2027-01-01T18-58-42-940Z.txt` (removed from working tree; gitignored).
- **Workers.dev disabled:** `wrangler.jsonc` `env.production.workers_dev = false`; deployed via `wrangler deploy --env production` exit 0 (custom domains/routes/cron intact). Verified `https://indtec-expo.srinaththedudes.workers.dev/` now returns **404**; all four custom hosts remain live via Worker (`cf-ray`, no Vercel).
- **Mail DNS already present:** `indtecexpo.com` MX = `mail.indtecexpo.com` priority 10 (A `69.57.172.147`) and 2 TXT records (Google site verification + SPF including `mysecurecloudhost.com`/mail IPs). DNS/mail records exist; mailbox provisioning for `info@indtecexpo.com` remains external to this codebase and cannot be verified without mail-host access.
- **Remaining rotations requiring external consoles / planned data work (NOT done automatically):** `DATA_ENCRYPTION_KEY` (requires controlled re-encryption of all `enc:v1:` PII in D1 and Neon + fresh backups; cannot rotate without data migration), `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` (create new R2 S3 credentials + update Vercel), `RESEND_API_KEY` (Resend dashboard), Neon `DATABASE_URL`/role password (Neon console + update Vercel/local), and Vercel environment variables (no Vercel CLI/token available locally; update Vercel env values for rotated `ADMIN_SESSION_SECRET`/`UNSUBSCRIBE_SECRET` and remove old secrets before any Vercel rollback). `CLOUDFLARE_ACCOUNT_ID` and analytics token are set on the Worker; Vercel dashboard remains owner-accessible for rollback config.

---

## 1. Phase 12 ordered runbook

| Step | Action | Status / gate |
|---|---|---|
| 1 | Migrate staging D1 + import canonical backup | ✅ Done (remote staging, exact SHA match) |
| 2 | Data + feature tests on staging (public forms, encryption, auth/revocation/password change, role guards, maintenance ON/OFF, CRUD + revalidation tags, R2 SigV4, unsubscribe HMAC, monitoring dashboard/APIs/alerts, rate limits, local scheduled cron, live GraphQL parser) | ✅ Done — 112/112 host E2E, 30/30 data E2E, local cron PASS, live GraphQL PASS |
| 3 | **Owner approval #1** + choose maintenance window | ✅ Done — owner approved execution of Approval #1; maintenance applied immediately (window approved) |
| 4 | Announce maintenance window; turn maintenance **ON** on the current Neon/Vercel admin (`/admin` superadmin toggle or `PUT /api/admin/maintenance` with `{enabled:true, headline, message, resumeAt}`); confirm public returns maintenance redirect/503 and admin hosts are exempt | ✅ Done 2027-01-01T17:51:54Z — public 307 `/maintenance` HTML / 503 non-HTML; admin hosts exempt (see §0) |
| 5 | **Stop writes**: confirm maintenance is ON across all public hosts; no form/admin writes after this point; do not change Neon config or delete anything | ✅ Done — only one post-freeze admin maintenance-settings save at 17:54:22Z was reconciled into a fresh final backup; no other Neon changes (hashes match) |
| 6 | **Final `pg_dump`**: run `npm run backup:neon` to create a new timestamped external backup dir (single atomic `pg_dump -Fc` + JSON exports + manifest SHA-256). Confirm counts: `records` 194, `admin_users` 3, `admin_sessions` 161 (or current frozen values), canonical hashes recorded outside repo | ✅ Done — final verified backup `final-cutover-2027-01-01T17-55-44-665Z` (supersedes `17-52-11-703Z` after the maintenance-row edit); all restore checks passed |
| 7 | **Final delta transfer**: create production D1 `indtec-expo-production` (APAC) [approval], apply migrations with `node scripts/migrate-d1.mjs --env production --remote --allow-production`, import the final backup with `node scripts/import-d1.mjs --backup-dir <final-backup-dir> --env production --remote --allow-production` | ✅ Done — D1 `c8e1631f-c924-4dfe-8418-8317d55e2a0f` created + migrated 0001/0002 + imported; R2 `indtec-expo-opennext-cache` created |
| 8 | **Integrity re-check**: `node scripts/verify-d1-backup.mjs --backup-dir <final-backup-dir> --env production --remote` — require exact canonical SHA-256 match, 0 FK orphans, roles valid, 4 canonical event records exact, maintenance row raw JSON valid. Note: because maintenance was ON at dump time, imported `siteSettings/maintenance.enabled` will be `true` (keeps Worker in maintenance during smoke tests until explicitly turned OFF via prod admin) | ✅ Done — exact canonical SHA-256 match (194 / 3 / 161); maintenance row imported `enabled:true`, `resumeAt:2027-01-01T22:30:00Z` |
| 9 | **Owner approval #2**: explicit production cutover approval (switch DB config/deploy prod Worker/DNS/routes) | ✅ Done — owner granted Approval #2 |
| 10 | **Switch DB config / deploy production**: `env.production` D1 UUID in **both** `DB` and `NEXT_TAG_CACHE_D1` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`); production Standard R2 bucket `indtec-expo-opennext-cache` created and bound; `WORKER_SELF_REFERENCE.service="indtec-expo"`; production vars set in `wrangler.jsonc`; `npm run build:cf`; production Worker secrets uploaded via stdin; production Worker deployed (`a3cf8d9a-7c55-4ae5-a6c0-2c29db3bb0eb`); custom domains attached + exact-host routes added to override pre-existing wildcard route `*.indtecexpo.com/*` → `blue-union-7eba` (left untouched) | ✅ Done (see §0.1) |
| 11 | **Smoke tests**: public pages 200; `/events/hosur` shows `26–29 Mar 2027` after ISR warm; `/admin` + `/api/admin` 404 on public host; gateway login → redirect to `app.indtecexpo.com/admin`; admin cookie `Domain=.indtecexpo.com`; `/api/admin/me`, `/admin/system-usage`, `/admin/system-alerts` work; maintenance page shown while `enabled=true`; superadmin toggles maintenance **OFF** and public comes back online; no test PII left behind | ✅ Done — all core smoke checks passed; maintenance turned OFF `18:27:13.497Z`; real first exhibitor enquiry persisted encrypted at `18:29:39Z` (kept) |
| 12 | **Monitor**: confirm production cron `*/15 * * * *` ran; `/admin/system-usage` shows live app DB size + real GraphQL metrics once `CLOUDFLARE_ANALYTICS_API_TOKEN` is set; `/admin/system-alerts` shows 9 thresholds seeded; watch 24–48 h; review alerts | ✅ First cron ran `18:30:18.389Z`: `status=not_configured` (analytics token pending owner), 9 thresholds seeded, `d1_app_db_size_bytes=491,520/500,000,000` persisted; ongoing 24–48 h monitoring / owner token pending |
| 13 | **Validation window & sign-off**: keep Neon live + final backup + read-only/rollback readiness until owner explicitly validates production and separately authorizes any Neon deletion or staging cleanup. Never delete Neon automatically | ✅ Validation window active — Neon retained live; deletion requires explicit owner authorization; `main` merged/pushed to `origin` only |

---

## 2. Production Worker secrets & vars (exact names; set via Cloudflare dashboard/Wrangler stdin bulk — never chat/git/argv)

**Required secrets:**

- `DATA_ENCRYPTION_KEY` — must be the **same key** used by Neon today so imported `enc:v1:` PII decrypts; changing it breaks existing records.
- `ADMIN_SESSION_SECRET` — signing key for `indtec_admin_session`; using the current value keeps existing session tokens valid across the migration window (or choose rotation knowingly).
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (`movox-indtecexpo`) — media bucket access.
- `UNSUBSCRIBE_SECRET` — HMAC for unsubscribe tokens.
- `CLOUDFLARE_ANALYTICS_API_TOKEN` — least-privilege token: **Account → Account Analytics → Read** (needed for full quota monitoring/alerts).
- `CLOUDFLARE_ACCOUNT_ID` — `bd353c0d62cd43930be9dc17ff43396b`.

**Optional secrets / vars:**

- Email alerts: `RESEND_API_KEY` **and** `NOTIFICATION_FROM` (both required; never guess From); optional `ALERT_EMAIL_TO`, `ADMIN_DASHBOARD_URL`.
- Webhook alerts: `NOTIFICATION_WEBHOOK_URL`; optional `NOTIFICATION_WEBHOOK_TOKEN`.
- Monitoring scope/billing vars (can be `wrangler.jsonc` `env.production.vars` since non-secret, or Worker vars): `QUOTA_APP_D1_IDS` (production D1 UUID — defaults point at staging and must be overridden), `QUOTA_APP_SCRIPTS` (`indtec-expo`), `QUOTA_APP_BUCKETS` (`movox-indtecexpo,indtec-expo-opennext-cache`), `QUOTA_BILLING_CYCLE_DAY` (1–31, default 1).
- `R2_PUBLIC_URL` (optional; presigned URLs work without it).

**Do NOT set:** `ADMIN_EMAIL` / `ADMIN_PASSWORD` (first-run bootstrap only; production `admin_users` already exists — never set on staging either), `ADMIN_COOKIE_DOMAIN` (not an env var; `src/config/hosts.ts` hardcodes `ADMIN_COOKIE_DOMAIN = ".indtecexpo.com"` for production hosts).

Upload example (safe stdin pipe from local `.env` via Node `spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "secret", "bulk", "--env", "production"], { shell: false })` with JSON on stdin; never print values).

---

## 3. Production bindings & `wrangler.jsonc` changes needed at Phase 12 (with approval)

```jsonc
"production": {
  "name": "indtec-expo",
  "d1_databases": [
    { "binding": "DB", "database_name": "indtec-expo-production", "database_id": "c8e1631f-c924-4dfe-8418-8317d55e2a0f" },
    { "binding": "NEXT_TAG_CACHE_D1", "database_name": "indtec-expo-production", "database_id": "c8e1631f-c924-4dfe-8418-8317d55e2a0f" }
  ],
  "r2_buckets": [
    { "binding": "NEXT_INC_CACHE_R2_BUCKET", "bucket_name": "indtec-expo-opennext-cache" }
  ],
  "services": [{ "binding": "WORKER_SELF_REFERENCE", "service": "indtec-expo" }],
  "vars": {
    "DATABASE_DRIVER": "d1",
    "NEXTJS_ENV": "production",
    "QUOTA_APP_D1_IDS": "c8e1631f-c924-4dfe-8418-8317d55e2a0f",
    "QUOTA_APP_SCRIPTS": "indtec-expo",
    "QUOTA_APP_BUCKETS": "movox-indtecexpo,indtec-expo-opennext-cache"
  },
  "routes": [
    { "pattern": "indtecexpo.com", "custom_domain": true, "zone_name": "indtecexpo.com" },
    { "pattern": "www.indtecexpo.com", "custom_domain": true, "zone_name": "indtecexpo.com" },
    { "pattern": "secure.indtecexpo.com", "custom_domain": true, "zone_name": "indtecexpo.com" },
    { "pattern": "app.indtecexpo.com", "custom_domain": true, "zone_name": "indtecexpo.com" },
    { "pattern": "indtecexpo.com/*", "zone_name": "indtecexpo.com" },
    { "pattern": "www.indtecexpo.com/*", "zone_name": "indtecexpo.com" },
    { "pattern": "secure.indtecexpo.com/*", "zone_name": "indtecexpo.com" },
    { "pattern": "app.indtecexpo.com/*", "zone_name": "indtecexpo.com" }
  ],
  "triggers": { "crons": ["*/15 * * * *"] }
}
```

- `DB` and `NEXT_TAG_CACHE_D1` **must point to the same physical D1 database** (tag cache `revalidations` table).
- `WORKER_SELF_REFERENCE` is required by OpenNext `memoryQueue`.
- Production cron `*/15 * * * *` = **1 trigger**; account limit 5, 3 used by `movox-admin-api`, 2 free.
- Never touch D1 `dreamresort` (`254df8d7-1caa-4197-a572-f87b2d5c065c`), pre-existing R2 buckets, or other Workers/custom domains.

---

## 4. Custom domains / routing & host behavior (owner approval required for DNS/routes)

Code expects three production hosts (see `src/config/hosts.ts`, `src/proxy.ts`):

- `indtecexpo.com` (and `www.indtecexpo.com`) → public site only; `/admin*` and `/api/admin*` return **404**; no admin footer link.
- `secure.indtecexpo.com` → login gateway only; `/admin/login` + `/api/admin/login`; other paths redirect/refuse.
- `app.indtecexpo.com` → admin dashboard only; unauthenticated redirected to gateway login; cookies use `Domain=.indtecexpo.com`.

These four hosts are now attached as Worker custom domains + exact-host zone routes to `indtec-expo` (cutover executed under Approval #2); old Vercel DNS records were deleted by the owner and Cloudflare-managed custom domain DNS records/certs were created. The owner-confirmed Vercel project is `movo-x2/indtecexpo` (deployment `EdJqegsRdVmfbYs3NwTg8NNsfn5j`); the pre-existing wildcard route `*.indtecexpo.com/*` → `blue-union-7eba` was left untouched and is overridden for our four hosts by the more specific exact-host routes. `info@indtecexpo.com` mailbox/MX setup is separate (not part of this codebase; pending owner). `workers_dev` is still `true` in production config — owner may disable it later if desired.

---

## 5. Post-deploy ISR warm-up & known caveats

- **Build-time prerender uses static fallback** (build isolates `.env`, `DATABASE_DRIVER` unset): first production request to prerendered routes may serve build-time HTML (e.g. static fallback display) with `x-nextjs-cache: STALE`; background `HEAD x-isr` revalidation reads D1 and updates cache. Verified on staging: `/events/hosur` showed `26–29 Mar 2027` after revalidation. Proactively warm `/`, `/events`, `/events/hosur`, `/visitors/register`, `/gallery`, `/blog` and confirm `/events/hosur` shows `26–29 Mar 2027` (DB value preserved; static fallback says `12–15 Mar 2027` — do not alter DB).
- **OpenNext `preview-props.json` patch** is applied automatically by `npm run build:cf` / `scripts/build-cloudflare.mjs`; do not deploy a raw `opennextjs-cloudflare build` without the wrapper.
- **Secret isolation/leak scan** runs in `scripts/build-cloudflare.mjs`; verify exit 0 and 0 leaked values before every deploy; confirm `.env` restored byte-identically.
- **Worker bundle size** ~3.54 MiB gzip fits Workers Paid `standard` (10 MiB compressed) but exceeds Workers Free 3 MiB compressed limit; account is currently Paid standard.
- **Cloudflare Analytics attribution caveat:** Workers with Static Assets invocations are reported as `scriptName="__unknown__"`; account-wide 100k/day Free-equivalent alerts count them correctly, app-only `QUOTA_APP_SCRIPTS` rows may read 0. Documented in `MONITORING_SETUP.md`.
- **Maintenance state after cutover:** production D1 maintenance row was imported `enabled:true` (with `resumeAt:"2027-01-01T22:30:00.000Z"`) and was turned **OFF** on `2027-01-01T18:27:13.497Z` after custom-domain/smoke checks; public production is live (`www` / `apex` 200). The Neon maintenance row still retains `enabled:true` (captured in final backup), which is useful for rollback safety; remember to turn maintenance off on Neon only if rolling back to Vercel.
- **Pre-existing wildcard route conflict:** the zone contains `*.indtecexpo.com/*` → `blue-union-7eba` (a Worker without a `fetch()` handler). That wildcard intercepts subdomains ahead of Worker custom domains. `wrangler.jsonc` now defines exact-host routes for `indtecexpo.com/*`, `www.indtecexpo.com/*`, `secure.indtecexpo.com/*`, `app.indtecexpo.com/*` → `indtec-expo` (more specific than the wildcard) alongside the four `custom_domain` entries. `blue-union-7eba` and its route were left untouched. Future deploys via `wrangler deploy --env production` (or `opennextjs-cloudflare deploy --env production`) must keep these exact-host routes in config or subdomains will fall back to the broken wildcard Worker.
- **Production Worker version / DNS:** latest production version is from the `workers_dev:false` deploy (check `wrangler deployments list --env production`); custom domains all `enabled:true` with Cloudflare certificates; DNS records are Cloudflare-managed proxied custom-domain records (all four hosts resolve to Cloudflare proxy IPs `104.21.3.98` / `172.67.153.126`). `workers_dev:false` is deployed → `indtec-expo.srinaththedudes.workers.dev` returns 404; only the four custom domains are public. Production Worker secrets include the least-privilege `CLOUDFLARE_ANALYTICS_API_TOKEN` plus rotated `ADMIN_SESSION_SECRET`/`UNSUBSCRIBE_SECRET`.
- **`staging` vs `production` env**: never put `ADMIN_PASSWORD`/`ADMIN_EMAIL`/Resend secrets on staging; production Worker is deployed under Approval #2 with real D1 UUID + quota vars in `wrangler.jsonc`.

---

## 6. Owner security & account checklist (status after cutover)

- [x] Rotate Cloudflare account token: old over-privileged `indtecexpoadmin` revoked; new least-privilege `indtec-expo-analytics-read-20270101` (Account Analytics Read only) set as production Worker `CLOUDFLARE_ANALYTICS_API_TOKEN`.
- [x] Rotate `ADMIN_SESSION_SECRET` + `UNSUBSCRIBE_SECRET` on production+staging Workers and local `.env`; local `ADMIN_PASSWORD` cleared. (Still owner/external: rotate `DATA_ENCRYPTION_KEY` with planned re-encryption, `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`, `RESEND_API_KEY`, Neon credentials, and update Vercel env vars externally.)
- [x] Remove/securely store `vercel-env-vars.txt` → moved to ACL-restricted `D:\Movox\Backups\indtecexpo\private\vercel-env-vars.2027-01-01T18-58-42-940Z.txt`; removed from repo root.
- [x] Create `CLOUDFLARE_ANALYTICS_API_TOKEN` (Account Analytics Read) and set on production Worker; `CLOUDFLARE_ACCOUNT_ID` set; production sync verified `status:"ok"` at `18:59:11Z`/`19:00:36Z` with 0 warnings.
- [x] Confirm `quota` scope vars for production (`QUOTA_APP_D1_IDS`, `QUOTA_APP_SCRIPTS`, `QUOTA_APP_BUCKETS` set in `wrangler.jsonc` `env.production.vars`; optional `QUOTA_BILLING_CYCLE_DAY` defaults 1).
- [x] Vercel project confirmed by owner: `movo-x2/indtecexpo` (deployment `EdJqegsRdVmfbYs3NwTg8NNsfn5j`); GitHub `heymovox/indtecexpo` `main` matched local `7403633` before merge.
- [x] MX records present: `indtecexpo.com` MX `mail.indtecexpo.com` priority 10 (A `69.57.172.147`), 2 TXT records incl. SPF. Mailbox provisioning for `info@indtecexpo.com` remains on the external mail host.
- [x] Disabled production `workers_dev` (`workers_dev:false` deployed; `indtec-expo.srinaththedudes.workers.dev` returns 404; custom domains live).
- [x] Explicit approvals received and executed (#1 freeze/final dump/prod D1+R2; #2 Worker deploy/DNS/cutover/smoke/maintenance OFF/main merge & push).
- [x] Rollback readiness documented (`ROLLBACK_GUIDE.md`); Neon retained live until explicit deletion authorization.

---

## 7. Approval status — BOTH approvals granted and cutover executed

Approval #1 was granted and executed (see §0): maintenance ON / writes stopped, final verified backup `final-cutover-2027-01-01T17-55-44-665Z`, production D1 `indtec-expo-production` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`) + R2 `indtec-expo-opennext-cache` created, migrated/imported, canonical integrity verified exact match.

Approval #2 was granted and executed (see §0.1): production Worker deployed with secrets, custom domains attached + exact-host routes added, maintenance OFF, production smoke tests passed (including live encrypted exhibitor enquiry), production cron ran at `18:30:18.389Z`, and `migration/cloudflare-d1` is merged/pushed to `origin` (`heymovox/indtecexpo`) `main` (not pushed to the secondary `bit` remote).

**Post-cutover actions completed by agent on owner request (see §0.2):**
- `CLOUDFLARE_ANALYTICS_API_TOKEN` created (least-privilege Account Analytics Read), set on production Worker; old over-privileged account token revoked/removed from `.env`; production monitoring `sync.status="ok"` with live metrics and 0 warnings.
- `ADMIN_SESSION_SECRET` + `UNSUBSCRIBE_SECRET` rotated on production/staging Workers and local `.env`; local `ADMIN_PASSWORD` cleared; production authenticated admin smoke 15/15 passed before and after rotation; temp superadmin removed (3 users / 161 sessions restored).
- `vercel-env-vars.txt` moved to ACL-restricted external backup; `workers_dev:false` deployed for production (`workers.dev` now 404); MX `mail.indtecexpo.com` + SPF/TXT already present.
- Vercel project confirmed `movo-x2/indtecexpo` (deployment `EdJqegsRdVmfbYs3NwTg8NNsfn5j`).

**Still owner/external work (not safely automatable from here):**
- Rotate `DATA_ENCRYPTION_KEY` (requires controlled re-encryption of all `enc:v1:` PII across D1 + Neon + backups), `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`, `RESEND_API_KEY`, Neon credentials (`DATABASE_URL*`) via their consoles, and update Vercel environment variables (old rotated session/unsubscribe values remain in Vercel env because no Vercel CLI/token is available locally).
- Optional alerting vars on Worker: `ALERT_EMAIL_TO`, `NOTIFICATION_WEBHOOK_URL`, `NOTIFICATION_WEBHOOK_TOKEN`, `ADMIN_DASHBOARD_URL` (`RESEND_API_KEY` + `NOTIFICATION_FROM` are already set on production Worker).
- Mailbox provisioning for `info@indtecexpo.com` on the external mail host (`mail.indtecexpo.com`); DNS MX/SPF already present.
- Keep Neon live for rollback; deletion requires separate explicit owner authorization after production validation.

**Current production state:** live on Cloudflare Worker `indtec-expo` across all four custom domains (`workers.dev` disabled), maintenance OFF, D1 `indtec-expo-production` receiving real traffic (first live exhibitor enquiry persisted encrypted at `18:29:39Z`, `records`=195, `admin_users`=3, `admin_sessions`=161), monitoring `sync.status="ok"` with least-privilege analytics token, production metrics all normal (Workers 19,454 req / 19.45%, D1 write 4,219 / 4.22%, R2 0.408 GB-mo → 1 rounded → 0 billable), Neon retained untouched/live as rollback.
