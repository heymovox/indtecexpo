# Production Deployment Guide — Phase 12 Cutover (Approval #1 executed; Approval #2 pending)

**Date:** 2027-01-01 (updated after Approval #1)
**Status:** **Phase 12 Approval #1 EXECUTED.** Production maintenance is **ON** (public writes stopped), a fresh verified final Neon backup was taken, production D1 `indtec-expo-production` and R2 cache bucket `indtec-expo-opennext-cache` were created, migrations + import + exact canonical integrity verification **PASSED**, and `wrangler.jsonc` `env.production` now holds the real production D1 UUID (local branch commit only). **Approval #2 is still PENDING:** the production Worker has **not** been deployed, production Worker secrets have **not** been uploaded, DNS/custom domains have **not** changed (production traffic still serves from Vercel/Neon in maintenance mode), `main` has **not** been merged/pushed, and Neon has **not** been deleted or modified beyond the approved maintenance toggle. Neon remains live and authoritative.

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
| 9 | **Owner approval #2**: explicit production cutover approval (switch DB config/deploy prod Worker/DNS/routes) | ⛔ **WAITING FOR OWNER** |
| 10 | **Switch DB config / deploy production**: `env.production` D1 UUID in **both** `DB` and `NEXT_TAG_CACHE_D1` (already set locally to `c8e1631f-c924-4dfe-8418-8317d55e2a0f`); production Standard R2 bucket `indtec-expo-opennext-cache` created and bound `NEXT_INC_CACHE_R2_BUCKET`; `WORKER_SELF_REFERENCE.service="indtec-expo"`; production vars `QUOTA_APP_D1_IDS="c8e1631f-c924-4dfe-8418-8317d55e2a0f"`, `QUOTA_APP_SCRIPTS="indtec-expo"`, `QUOTA_APP_BUCKETS="movox-indtecexpo,indtec-expo-opennext-cache"` (all set locally in `wrangler.jsonc`); **remaining:** build `npm run build:cf`; upload production Worker secrets (§2); deploy `node node_modules/@opennextjs/cloudflare/dist/cli/index.js deploy --env production`; configure custom domains/routes (`indtecexpo.com`, `www.indtecexpo.com`, `secure.indtecexpo.com`, `app.indtecexpo.com`) only with DNS-change approval (note `workers_dev` currently `true` in prod config — decide/approve desired behavior) | ⛔ Pending Approval #2 |
| 11 | **Smoke tests**: public pages 200; `/events/hosur` shows `26–29 Mar 2027` after ISR warm (first stale request triggers revalidation within ~60 s; hit again after ~2 s); `/admin` + `/api/admin` 404 on public host; gateway login → redirect to `app.indtecexpo.com/admin`; admin cookie `Domain=.indtecexpo.com`; `/api/admin/me`, `/admin/system-usage`, `/admin/system-alerts` work; maintenance page shown while `enabled=true`; superadmin toggles maintenance **OFF** via prod admin and public comes back online; verify `/api/admin/maintenance` GET returns 500 on DB failure? (known `getMaintenanceSettings()` behavior); no test PII left behind | ⛔ Pending |
| 12 | **Monitor**: confirm production cron `*/15 * * * *` ran (`quota_sync_state.status='ok'`, `last_attempt_at` fresh within ~15–20 min); `/admin/system-usage` shows live app DB size + real GraphQL metrics once `CLOUDFLARE_ANALYTICS_API_TOKEN` is set; `/admin/system-alerts` shows 9 thresholds seeded; watch 24–48 h; review alerts | ⛔ Pending |
| 13 | **Validation window & sign-off**: keep Neon live + final backup + read-only/rollback readiness until owner explicitly validates production and separately authorizes any Neon deletion or staging cleanup. Never delete Neon automatically | ⛔ Pending |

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

Attach these as Worker custom domains/routes only at the approved cutover step (Approval #2 — this guide does not change DNS). **Check which Vercel project currently owns `www.indtecexpo.com`** before moving hosts. Also confirm `info@indtecexpo.com` mailbox/MX setup separately (not part of this codebase). `workers_dev` is `true` in the production config — decide with owner whether to disable public `workers.dev` exposure in production.

---

## 5. Post-deploy ISR warm-up & known caveats

- **Build-time prerender uses static fallback** (build isolates `.env`, `DATABASE_DRIVER` unset): first production request to prerendered routes may serve build-time HTML (e.g. static fallback display) with `x-nextjs-cache: STALE`; background `HEAD x-isr` revalidation reads D1 and updates cache. Verified on staging: `/events/hosur` showed `26–29 Mar 2027` after revalidation. Proactively warm `/`, `/events`, `/events/hosur`, `/visitors/register`, `/gallery`, `/blog` and confirm `/events/hosur` shows `26–29 Mar 2027` (DB value preserved; static fallback says `12–15 Mar 2027` — do not alter DB).
- **OpenNext `preview-props.json` patch** is applied automatically by `npm run build:cf` / `scripts/build-cloudflare.mjs`; do not deploy a raw `opennextjs-cloudflare build` without the wrapper.
- **Secret isolation/leak scan** runs in `scripts/build-cloudflare.mjs`; verify exit 0 and 0 leaked values before every deploy; confirm `.env` restored byte-identically.
- **Worker bundle size** ~3.54 MiB gzip fits Workers Paid `standard` (10 MiB compressed) but exceeds Workers Free 3 MiB compressed limit; account is currently Paid standard.
- **Cloudflare Analytics attribution caveat:** Workers with Static Assets invocations are reported as `scriptName="__unknown__"`; account-wide 100k/day Free-equivalent alerts count them correctly, app-only `QUOTA_APP_SCRIPTS` rows may read 0. Documented in `MONITORING_SETUP.md`.
- **Maintenance state during cutover:** maintenance is currently ON in Neon and was imported into production D1 as `enabled:true` with `resumeAt:"2027-01-01T22:30:00.000Z"` (an admin updated the settings at 17:54:22Z during the freeze; final backup is `final-cutover-2027-01-01T17-55-44-665Z`). Public production (Vercel/Neon) is serving maintenance right now; production D1 also has `enabled:true`, so the Worker will stay in maintenance until a superadmin toggles it OFF on the production admin host after smoke tests. Edge cache TTL is 30 s; verify public returns 200 after toggling OFF.
- **`staging` vs `production` env**: never put `ADMIN_PASSWORD`/`ADMIN_EMAIL`/Resend secrets on staging; never deploy `env.production` before Approval #2 (D1 UUID + quota vars are now real in `wrangler.jsonc`).

---

## 6. Owner pre-cutover security & account checklist

- [ ] Rotate every secret ever exposed (Resend, R2, admin bootstrap password, session secret, encryption key, Neon connection strings, Cloudflare keys); update local `.env`/Vercel/Worker secrets through secure channels — never chat.
- [ ] Remove/securely store `vercel-env-vars.txt` (local export containing live secrets).
- [ ] Create `CLOUDFLARE_ANALYTICS_API_TOKEN` (Account Analytics: Read) and set `CLOUDFLARE_ACCOUNT_ID`.
- [ ] Confirm `quota` scope vars for production (`QUOTA_APP_D1_IDS`, `QUOTA_APP_SCRIPTS`, `QUOTA_APP_BUCKETS`, optional `QUOTA_BILLING_CYCLE_DAY`).
- [ ] Confirm which Vercel project owns `www.indtecexpo.com`; prepare custom-domain mapping; verify `info@indtecexpo.com` + MX.
- [ ] Confirm maintenance window and explicit approvals (#1 before freeze/final dump; #2 before production cutover/DNS/deploy).
- [ ] Confirm rollback readiness (`ROLLBACK_GUIDE.md`), keep Neon live until explicit deletion authorization.

---

## 7. Approval status — Approval #1 done, Approval #2 requested

Approval #1 was granted and executed (see §0): production maintenance ON (public writes stopped), final verified backup `final-cutover-2027-01-01T17-55-44-665Z`, production D1 `indtec-expo-production` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`) + R2 `indtec-expo-opennext-cache` created, migrated/imported, and canonical integrity verified exact match.

**Approval #2 requested (NOT yet granted):** deploy the production Worker (`env.production` with real D1 UUID already in `wrangler.jsonc` locally), upload production Worker secrets, `npm run build:cf`, configure custom domains/DNS (`indtecexpo.com`, `www.indtecexpo.com`, `secure.indtecexpo.com`, `app.indtecexpo.com`), run production smoke tests, turn maintenance OFF on production after smoke tests, and merge/push `migration/cloudflare-d1` to `main` when validated. Also confirm whether to set `workers_dev: false` in production once custom domains are live.

Also required before/at Approval #2: owner confirmation that exposed secrets are rotated, `CLOUDFLARE_ANALYTICS_API_TOKEN` (+ `CLOUDFLARE_ACCOUNT_ID`) is ready, `RESEND_API_KEY`/`NOTIFICATION_FROM` (+ optional `ALERT_EMAIL_TO`) / `NOTIFICATION_WEBHOOK_URL` are ready if alert delivery is wanted, `www.indtecexpo.com` Vercel project ownership is confirmed, `info@indtecexpo.com` + MX is set up, and `vercel-env-vars.txt` is removed/secured. Keep Neon live until production is validated and deletion is explicitly approved.

**Current production state while awaiting Approval #2:** public site is intentionally in maintenance mode (writes stopped) on Neon/Vercel; Neon remains live and untouched except the approved maintenance settings row; production D1 holds an exact verified copy of the frozen final backup and is receiving no traffic; no production Worker deployed; no DNS changes.
