# Production Deployment Guide — Phase 12 Cutover (NOT YET EXECUTED)

**Date:** 2027-01-01
**Status:** **BLOCKED AT PHASE 12 APPROVAL GATE.** Nothing in this guide has been executed against production. Neon is live and authoritative. `wrangler.jsonc` `env.production` contains placeholder all-zero D1 IDs (`00000000-0000-0000-0000-000000000000`) and **must not be deployed as-is**.

**Hard rule:** obtain **explicit owner approval** before each of: production DB config change, disabling production writes, production cutover, DNS change, resource deletion, activating paid services, deploying/creating production D1 or the production R2 cache bucket, and merging/pushing `main`. Never commit/paste secrets; never auto-upgrade billing or touch spending limits.

---

## 1. Phase 12 ordered runbook

| Step | Action | Status / gate |
|---|---|---|
| 1 | Migrate staging D1 + import canonical backup | ✅ Done (remote staging, exact SHA match) |
| 2 | Data + feature tests on staging (public forms, encryption, auth/revocation/password change, role guards, maintenance ON/OFF, CRUD + revalidation tags, R2 SigV4, unsubscribe HMAC, monitoring dashboard/APIs/alerts, rate limits, local scheduled cron, live GraphQL parser) | ✅ Done — 112/112 host E2E, 30/30 data E2E, local cron PASS, live GraphQL PASS |
| 3 | **Owner approval #1** + choose maintenance window | ⛔ **WAITING FOR OWNER** |
| 4 | Announce maintenance window; turn maintenance **ON** on the current Neon/Vercel admin (`/admin` superadmin toggle or `PUT /api/admin/maintenance` with `{enabled:true, headline, message, resumeAt}`); confirm public returns maintenance redirect/503 and admin hosts are exempt | ⛔ Pending approval |
| 5 | **Stop writes**: confirm maintenance is ON across all public hosts; no form/admin writes after this point; do not change Neon config or delete anything | ⛔ Pending |
| 6 | **Final `pg_dump`**: run `npm run backup:neon` to create a new timestamped external backup dir (single atomic `pg_dump -Fc` + JSON exports + manifest SHA-256). Confirm counts: `records` 194, `admin_users` 3, `admin_sessions` 161 (or current frozen values), canonical hashes recorded outside repo | ⛔ Pending |
| 7 | **Final delta transfer**: create production D1 `indtec-expo-production` (APAC) [approval], apply migrations with `node scripts/migrate-d1.mjs --env production --remote --allow-production`, import the final backup with `node scripts/import-d1.mjs --backup-dir <final-backup-dir> --env production --remote --allow-production` | ⛔ Pending approval |
| 8 | **Integrity re-check**: `node scripts/verify-d1-backup.mjs --backup-dir <final-backup-dir> --env production --remote` — require exact canonical SHA-256 match, 0 FK orphans, roles valid, 4 canonical event records exact, maintenance row raw JSON valid. Note: because maintenance was ON at dump time, imported `siteSettings/maintenance.enabled` will be `true` (keeps Worker in maintenance during smoke tests until explicitly turned OFF via prod admin) | ⛔ Pending |
| 9 | **Owner approval #2**: explicit production cutover approval (switch DB config/deploy prod Worker/DNS/routes) | ⛔ **WAITING FOR OWNER** |
| 10 | **Switch DB config / deploy production**: replace `env.production` D1 placeholders with real `indtec-expo-production` UUID in **both** `DB` and `NEXT_TAG_CACHE_D1` (same database id); create production Standard R2 bucket `indtec-expo-opennext-cache` and bind `NEXT_INC_CACHE_R2_BUCKET`; ensure `WORKER_SELF_REFERENCE.service="indtec-expo"`; set production vars `QUOTA_APP_D1_IDS=<prod D1 id>`, `QUOTA_APP_SCRIPTS="indtec-expo"`, `QUOTA_APP_BUCKETS="movox-indtecexpo,indtec-expo-opennext-cache"`; build `npm run build:cf`; upload production Worker secrets (§2); deploy `node node_modules/@opennextjs/cloudflare/dist/cli/index.js deploy --env production`; configure custom domains/routes (`indtecexpo.com`, `www.indtecexpo.com`, `secure.indtecexpo.com`, `app.indtecexpo.com`) only with DNS-change approval (note `workers_dev` currently `true` in prod config — decide/approve desired behavior) | ⛔ Pending approval |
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
    { "binding": "DB", "database_name": "indtec-expo-production", "database_id": "<REAL_PROD_D1_UUID>" },
    { "binding": "NEXT_TAG_CACHE_D1", "database_name": "indtec-expo-production", "database_id": "<REAL_PROD_D1_UUID>" }
  ],
  "r2_buckets": [
    { "binding": "NEXT_INC_CACHE_R2_BUCKET", "bucket_name": "indtec-expo-opennext-cache" }
  ],
  "services": [{ "binding": "WORKER_SELF_REFERENCE", "service": "indtec-expo" }],
  "vars": {
    "DATABASE_DRIVER": "d1",
    "NEXTJS_ENV": "production",
    "QUOTA_APP_D1_IDS": "<REAL_PROD_D1_UUID>",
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

Attach these as Worker custom domains/routes only at the approved cutover step (this guide does not change DNS). **Check which Vercel project currently owns `www.indtecexpo.com`** before moving hosts. Also confirm `info@indtecexpo.com` mailbox/MX setup separately (not part of this codebase). `workers_dev` is `true` in the placeholder production config — decide with owner whether to disable public `workers.dev` exposure in production.

---

## 5. Post-deploy ISR warm-up & known caveats

- **Build-time prerender uses static fallback** (build isolates `.env`, `DATABASE_DRIVER` unset): first production request to prerendered routes may serve build-time HTML (e.g. static fallback display) with `x-nextjs-cache: STALE`; background `HEAD x-isr` revalidation reads D1 and updates cache. Verified on staging: `/events/hosur` showed `26–29 Mar 2027` after revalidation. Proactively warm `/`, `/events`, `/events/hosur`, `/visitors/register`, `/gallery`, `/blog` and confirm `/events/hosur` shows `26–29 Mar 2027` (DB value preserved; static fallback says `12–15 Mar 2027` — do not alter DB).
- **OpenNext `preview-props.json` patch** is applied automatically by `npm run build:cf` / `scripts/build-cloudflare.mjs`; do not deploy a raw `opennextjs-cloudflare build` without the wrapper.
- **Secret isolation/leak scan** runs in `scripts/build-cloudflare.mjs`; verify exit 0 and 0 leaked values before every deploy; confirm `.env` restored byte-identically.
- **Worker bundle size** ~3.54 MiB gzip fits Workers Paid `standard` (10 MiB compressed) but exceeds Workers Free 3 MiB compressed limit; account is currently Paid standard.
- **Cloudflare Analytics attribution caveat:** Workers with Static Assets invocations are reported as `scriptName="__unknown__"`; account-wide 100k/day Free-equivalent alerts count them correctly, app-only `QUOTA_APP_SCRIPTS` rows may read 0. Documented in `MONITORING_SETUP.md`.
- **Maintenance state during cutover:** because maintenance is turned ON in Neon before the final dump, production D1 imports `enabled:true`; public shows maintenance until a superadmin toggles it OFF on the production admin host after smoke tests. Edge cache TTL is 30 s; verify public returns 200 after toggling OFF.
- **`staging` vs `production` env**: never put `ADMIN_PASSWORD`/`ADMIN_EMAIL`/Resend secrets on staging; never deploy `env.production` with placeholder UUIDs.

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

## 7. Approval request template (what to ask the owner; do not proceed until answered)

> Staging D1 migration and validation are complete (evidence in `MIGRATION_RESULTS.md`: 112/112 + 30/30 staging tests, exact canonical SHA-256 reconciliation, live GraphQL sync 1 fetch/0 warnings, local scheduled cron pass). Requesting explicit approval for:
> 1. Phase 12 maintenance window (date/time) and permission to disable public writes via maintenance mode, take the final `pg_dump`, create production D1 `indtec-expo-production` + production R2 bucket `indtec-expo-opennext-cache`, run migrations/import and integrity verification;
> 2. Separate explicit approval after integrity verification to deploy the production Worker and switch DNS/custom domains (`indtecexpo.com`, `www`, `secure`, `app`) and merge/push `main`.
> Also confirm you have rotated exposed secrets, created `CLOUDFLARE_ANALYTICS_API_TOKEN`, and will keep Neon live until production validation.

**What is needed from you now (just approval + env var names, never secret values in chat):** explicit approval to proceed with Phase 12 steps, chosen maintenance window, acknowledgment of the Worker bundle-size / `__unknown__` analytics caveats, and owner completion of secret rotation, `CLOUDFLARE_ANALYTICS_API_TOKEN` creation, `www.indtecexpo.com` project confirmation, `info@indtecexpo.com` MX setup, and `vercel-env-vars.txt` removal.
