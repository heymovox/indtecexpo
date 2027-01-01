# INDTEC EXPO — Neon PostgreSQL → Cloudflare D1 Migration Audit

**Date:** 2027-01-01
**Branch:** `migration/cloudflare-d1` (local-only; based on `main` commit `7403633` — nothing committed/pushed/merged to `main` yet)
**Status:** **Phase 12 cutover COMPLETE + post-cutover actions executed (2027-01-01).** Both owner approvals were granted and executed. Production traffic is served by Cloudflare Worker `indtec-expo` across `indtecexpo.com`, `www`, `secure`, `app` (custom domains + exact-host routes; `workers_dev:false` deployed) with D1 `indtec-expo-production` and R2 cache bucket `indtec-expo-opennext-cache`; maintenance OFF at `18:27:13.497Z`; smoke 38/38 passed; live encrypted exhibitor enquiry persisted (records 195); least-privilege `CLOUDFLARE_ANALYTICS_API_TOKEN` set and production manual sync **`status:"ok"`** at `18:59:11Z`/`19:00:36Z` (0 warnings; D1 16,077 read / 4,219 written; Workers 19,454 req; R2 0.408 GB-mo → 1 rounded → 0 billable; 9 thresholds; 0 alerts); privileged old account token revoked; `ADMIN_SESSION_SECRET` + `UNSUBSCRIBE_SECRET` rotated; authenticated prod admin smoke 15/15 passed twice (temp superadmin cleaned up, 3 users / 161 sessions restored); `vercel-env-vars.txt` moved out of repo; `main` merged/pushed to `origin` (`heymovox/indtecexpo`). **Neon remains live for rollback until the owner explicitly authorizes deletion.**

---

## 1. Objective & hard constraints

Migrate INDTEC EXPO from Neon PostgreSQL to **Cloudflare D1 (SQLite) on Cloudflare Workers** while:

- staying within **Cloudflare Free-plan budgets / ₹0 incremental spend** on the existing Workers Paid (`standard`) account while never auto-upgrading or touching account spending limits;
- preserving UI, auth, encryption (`enc:v1:` AES-256-GCM), maintenance mode behavior, admin host isolation, static-fallback resilience and every existing feature;
- keeping **Neon live and authoritative for rollback** until the owner explicitly authorizes deletion after production validation;
- never printing/committing secrets or database credentials, never accepting secrets pasted in chat;
- never fabricating tests/migrations or claiming zero data loss without demonstrated validation;
- requesting **explicit owner approval** before: production DB config change, disabling production writes, production cutover, DNS change, resource deletion, activating paid services, deploying/creating production D1 or the production R2 cache bucket, or merging/pushing `main`.

**Public repository warning:** `heymovox/indtecexpo` is public. `.env`, `.dev.vars*`, `*.dump`, PII `.jsonl` files and `vercel-env-vars.txt` must never be staged. Previously exposed Resend/R2/admin/session/encryption/Neon/Cloudflare credentials remain compromised until the owner rotates them.

---

## 2. Application surface audited

| Area | Finding | Migration treatment |
|---|---|---|
| Primary datastore | Single key-value `records` table (`collection`, `id`, `created_at`, `updated_at`, `stage`, `data` JSON) + `admin_users` + `admin_sessions` | Mirrored 1:1 in SQLite (`0001_init.sql`); `records.data` stored as JSON `TEXT` |
| Canonical data | `records` = **194** rows (`articles` 1, `contactMessages` 3, `events` 4, `exhibitorEnquiries` 11, `gallery` 22, `siteSettings` 1, `sponsors` 3, `visitorRegistrations` 149), `admin_users` = **3**, `admin_sessions` = **161** | Verified exact SHA-256 match after remote staging import and after all staging tests/cleanup |
| PII at rest | `encryptPii` AES-256-GCM `enc:v1:` for `email, phone, contactPerson, fullName, designation, website, message, machinery, branding` (existing `PII_FIELDS`). Note: `companyName` and contact-form `name` are not in `PII_FIELDS` (existing behavior preserved). `siteSettings/maintenance` is intentionally stored raw so the edge reader can read it without decrypting | Verified on staging Worker: public form writes encrypted the existing PII fields and never stored plaintext email/phone/name/message; maintenance row kept raw |
| Admin auth | `admin_users.role` ∈ `staff|admin|superadmin`; scrypt hashes; session cookie `indtec_admin_session` signed HMAC-SHA256 using `ADMIN_SESSION_SECRET`; sessions persisted in `admin_sessions` and revoked on logout/password change | `session-cookie.ts` extracted edge-safe; `admin-db.ts`/`admin-auth.ts` dual-driver; verified login, logout, revocation replay 401, password change invalidates old sessions, role guards |
| Host split | `indtecexpo.com` public only; `secure.indtecexpo.com` login gateway only; `app.indtecexpo.com` dashboard only; `ADMIN_COOKIE_DOMAIN` constant `.indtecexpo.com`; public host hides admin with 404 | Preserved in `src/proxy.ts`/`src/config/hosts.ts`; staging 3-host test used `STAGING_PUBLIC_HOST`/`STAGING_GATEWAY_HOST`/`STAGING_ADMIN_HOST` on distinct `workers.dev` hosts (now removed/restored) |
| Maintenance | `siteSettings`/`maintenance` toggled by superadmin; edge reader cache TTL 30s with fallback to `MAINTENANCE_OFF`; admin hosts exempt; `getMaintenanceSettings()` throws on DB failure for `/api/admin/maintenance` GET | Raw row preserved; edge reader uses D1; verified ON/OFF propagation within 30s TTL, public 307 to `/maintenance` for HTML / 503 + `retry-after: 3600` for non-HTML fetch, admin exempt, exact row restore |
| Public forms | `/api/visitor-registration`, `/api/exhibitor-enquiry`, `/api/contact` — origin check, in-memory rate limit 8/min/IP, validation via zod, DB write with email/WhatsApp fallback behavior | Verified on staging D1 with encrypted rows; test rows deleted and counts restored to 194 |
| Email / webhook / WhatsApp | Resend via `RESEND_API_KEY` + `NOTIFICATION_FROM`; optional fallback webhook; WhatsApp optional; absent credentials degrade to logs/skip | Staging deliberately has no Resend/webhook secrets; quota alert delivery returns explicit reason codes (`missing_resend_api_key`, `not_configured`) and never calls providers without credentials |
| R2 media | S3-compatible SigV4 signed requests with `node:crypto` (`src/lib/r2.ts`); admin upload/object/storage routes; `R2_PUBLIC_URL` optional with presigned fallback | Verified on staging Worker: upload isolated 110-byte SVG → serve byte-identical via SigV4 GET → delete |
| ISR / caching | Next `revalidate = 60` on public pages; admin writes call `revalidatePath("/", "layout")` | OpenNext config uses R2 incremental cache (`withRegionalCache`, `long-lived`), D1 tag cache (`NEXT_TAG_CACHE_D1`, `revalidations` table), memory queue + `WORKER_SELF_REFERENCE` (no DO/KV/Images binding). Verified `x-nextjs-cache: HIT/STALE`, background `HEAD x-isr` revalidation, D1 `revalidations` upsert |
| Admin routes/nav | New sections `system-usage` and `system-alerts` added to `system` nav group for `admin`/`superadmin`; excluded from `[section]` catch-all `generateStaticParams`/resolver | Verified static route precedence and nav config; staff receive notFound for pages (RSC streamed 404 fallback, no protected props) and 403 on APIs |
| Rate limiting | In-memory sliding window in `protection.ts` (no global timers — workerd-safe lazy sweep) | New admin mutation routes rate-limited per admin+IP; burst test 8 refresh POSTs → 6×200 + 2×429 |
| Static fallback | Public data helpers catch DB failures and fall back to static seed data | Preserved on both drivers; build-time prerender on Cloudflare intentionally has no DB and falls back to static, then ISR revalidation fills D1 data |

---

## 3. Preserved stored event data (do not mutate to match static seed)

Flags/dates/slugs/IDs are preserved **exactly as stored in the database**:

| DB id | Slug | Published | Stored dates | Static fallback note |
|---|---|---|---|---|
| `evt-mvcmm1z2` | `hosur` | `true` | `startDate: 2027-03-26`, `endDate: 2027-03-29`, `dateRangeShort: "26–29 Mar 2027"` | `src/data/events.ts:228` (`evt-hosur-2027`) says `12–15 Mar 2027` — mismatch documented, **DB value preserved**; staging `/events/hosur` renders `26–29 Mar 2027` after ISR revalidation |
| `evt-mvcns6h1` | `bengaluru` | `false` | `2026-12-24` → `2026-12-26` | — |
| `evt-mvcmkuc5` | `coimbatore` | `false` | `2027-02-12` → `2027-02-14` | — |
| `evt-mvf3lgam` | `indtecbelgaum` | `false` | `2027-04-22` → `2027-04-24` | — |

---

## 4. Pre-existing bugs found and fixed during the audit

1. **`bumpCollectionVersion` cache key prefix mismatch** (`src/lib/db.ts`): cache keys are `${d1|neon}|${collection}|...`, but invalidation only matched `neon|...`; fixed to clear both `d1|${collection}|` and `neon|${collection}|` entries.
2. **`maintenance-edge.ts` stuck `inflight` promise**: if the synchronous `prepare()` call threw, the in-flight promise remained cached; fixed to clear/avoid retaining the failed promise and fall back to last-known cache / `MAINTENANCE_OFF`.
3. **`admin-auth.ts` bootstrap env credential check**: `ADMIN_EMAIL`/`ADMIN_PASSWORD` bootstrap path now verifies `ADMIN_PASSWORD` with constant-time `safeEqual`.

No other pre-existing application bugs were silently changed.

---

## 5. Cross-cutting implementation summary

- **Dual driver (`DATABASE_DRIVER`)**:
  - unset / `neon` → existing `src/lib/db-queries.ts` + Neon path is unchanged (Vercel builds keep working; `package.json` build remains `next build`);
  - `"d1"` → set only in Wrangler `env.staging.vars` / `env.production.vars`; `isD1Driver()` is evaluated per request; `src/lib/d1.ts` never silently falls back to Neon when `DATABASE_DRIVER === "d1"`;
  - `src/lib/db-queries-d1.ts` mirrors PG queries with SQLite `?1..?n` placeholders and `RETURNING` on every `UPDATE`/`DELETE`; `db-queries.ts` untouched for rollback;
  - `src/lib/session-cookie.ts` is edge-safe HMAC cookie signing/verification shared by proxy and routes.
- **D1 edge-safe helpers**: `src/lib/d1.ts` has no `server-only`/Node imports; supports optional `batch?` on `D1DatabaseLike`; converts `undefined`→`null`, booleans→`1/0`, and provides `pgToD1Sql` safety net.
- **Cloudflare staging resources** (account `bd353c0d62cd43930be9dc17ff43396b`, APAC):
  - D1 `indtec-expo-staging` (`485938c6-e696-4358-8d73-dc7edc8f4b6b`);
  - Standard R2 bucket `indtec-expo-opennext-cache-staging`;
  - untouched: D1 `dreamresort` (`254df8d7-1caa-4197-a572-f87b2d5c065c`), 11 pre-existing R2 buckets (incl. `movox-indtecexpo`), other Workers/custom domains, `movox-admin-api`'s 3 cron triggers.
- **Worker config**:
  - `wrangler.jsonc`: custom `main: "worker.ts"`; staging `workers_dev: true`, `preview_urls: false`, `crons: []`; production D1 id is `c8e1631f-c924-4dfe-8418-8317d55e2a0f` (`indtec-expo-production`, APAC) in both `DB` and `NEXT_TAG_CACHE_D1`, with `QUOTA_APP_D1_IDS`/`QUOTA_APP_SCRIPTS`/`QUOTA_APP_BUCKETS` set for production; production cron `*/15 * * * *` (1 of 2 free account slots) and R2 cache bucket `indtec-expo-opennext-cache` (APAC Standard) active; production Worker `indtec-expo` deployed (version `a3cf8d9a-7c55-4ae5-a6c0-2c29db3bb0eb`) with 4 custom domains (`indtecexpo.com`, `www`, `secure`, `app`) plus exact-host zone routes for those hosts (added to override the pre-existing wildcard route `*.indtecexpo.com/*` → `blue-union-7eba`, which was left untouched);
  - `open-next.config.ts`: `withRegionalCache(r2IncrementalCache, { mode: "long-lived" })`, `d1NextTagCache` (`NEXT_TAG_CACHE_D1` bound to the same staging/prod D1 database id as `DB`), `memoryQueue` (`WORKER_SELF_REFERENCE`); `bypassTagCacheOnCacheHit`/`cachePurge` omitted; no Durable Objects/KV/`IMAGES`.
- **Build wrapper (`scripts/build-cloudflare.mjs`)**: moves local `.env*` files to a private ACL temp directory, runs `opennextjs-cloudflare build` with `DATABASE_DRIVER` unset, restores `.env*` byte-identically with SHA-256 verification, cleans stale `.open-next` before building, patches OpenNext's `loadManifest` to inline `.next/server/preview-props.json` (missing from `@opennextjs/cloudflare@1.20.11` manifest glob; Next 16.4.6 loads it at server startup — without the patch every Worker request returned 500 "Worker threw exception"), verifies `.open-next/worker.js` exists, and scans all `.open-next` files for 9 sensitive `.env` values (0 found).
- **`next.config.ts` fix**: removed a dev-only top-level `await import("@opennextjs/cloudflare")` block that made Next 16's config loader fail with `ERR_REQUIRE_ASYNC_MODULE`; no effect on `npm run build` or Cloudflare previews (which use `wrangler dev`).
- **Monitoring**: added D1/Workers/R2 quota monitoring and alerts (see `MONITORING_SETUP.md`, `QUOTA_ALERTS_SETUP.md`, `ZERO_COST_ARCHITECTURE.md`).

---

## 6. Approval gates

**Completed under explicit owner Approval #1 (2027-01-01):**

- enabling production maintenance mode / stopping public writes (public production is currently in maintenance mode on Vercel/Neon);
- taking the final verified Neon `pg_dump` (`final-cutover-2027-01-01T17-55-44-665Z`);
- creating production D1 `indtec-expo-production` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`, APAC) and production R2 cache bucket `indtec-expo-opennext-cache` (APAC Standard);
- applying migrations + importing the final backup into production D1 + exact canonical integrity verification;
- updating `wrangler.jsonc` `env.production` with the real production D1 UUID and production quota scope vars (committed locally only; never pushed/merged).

**Completed under explicit owner Approval #2 (2027-01-01):**

- production Worker `indtec-expo` deployed with production secrets and cron `*/15 * * * *`;
- DNS/custom domains switched (`indtecexpo.com`, `www.indtecexpo.com`, `secure.indtecexpo.com`, `app.indtecexpo.com` custom domains + exact-host routes; old Vercel DNS records deleted by owner; `blue-union-7eba` wildcard route/Worker untouched);
- production smoke tests passed, maintenance turned OFF on production D1 (`18:27:13.497Z`); first real encrypted exhibitor enquiry persisted (`EXH-MYDBUQHRNRA2`, records now 195); production cron ran (`18:30:18.389Z`, status `not_configured` pending owner analytics token, 9 thresholds seeded, app DB size persisted);
- `migration/cloudflare-d1` merged fast-forward into `main` and pushed to `origin` (`heymovox/indtecexpo`) only; secondary `bit` remote untouched.

**Post-cutover actions done (2027-01-01, owner request):** least-privilege analytics token created + set on production Worker; old over-privileged account token revoked; `ADMIN_SESSION_SECRET` + `UNSUBSCRIBE_SECRET` rotated on production/staging Workers and `.env`; local `ADMIN_PASSWORD` cleared; `vercel-env-vars.txt` moved to ACL-restricted external backup; `workers_dev:false` deployed (`workers.dev` 404); authenticated prod admin smoke 15/15 (temp superadmin removed; 3 users/161 sessions); MX/TXT already present (`mail.indtecexpo.com` priority 10 + SPF).

**Still pending explicit owner authorization / external action (NOT performed):**

- deleting Neon (explicit authorization required), deleting/rotating pre-existing Cloudflare resources (`dreamresort`, 11 R2 buckets, `blue-union-7eba`), activating paid services, changing spending limits;
- external/planned rotations: `DATA_ENCRYPTION_KEY` (needs controlled re-encryption of D1+Neon PII + new backups), `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`, `RESEND_API_KEY`, Neon credentials (`DATABASE_URL*`), and updating Vercel env vars (no Vercel CLI/token available locally) to match rotated session/unsubscribe secrets before any rollback;
- optional alert vars (`ALERT_EMAIL_TO`/webhook), mailbox provisioning for `info@indtecexpo.com` on external mail host.

Neon remains live for rollback. Staging-only temporary Workers (`indtec-expo-staging-secure`, `indtec-expo-staging-app`) and temporary QA admin accounts were deleted; staging remains on `workers.dev`. See `PRODUCTION_DEPLOYMENT_GUIDE.md` §0/§0.1/§0.2 for execution records; `ROLLBACK_GUIDE.md` for post-cutover rollback.

---

## 7. Required credentials / env var names (never request secret values in chat)

**Staging Worker secrets currently set (names only):** `DATA_ENCRYPTION_KEY`, `ADMIN_SESSION_SECRET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `UNSUBSCRIBE_SECRET`. `R2_PUBLIC_URL` is optional (presigned fallback works).

**Not set on staging (intentional):** `ADMIN_EMAIL`, `ADMIN_PASSWORD` (bootstrap only; never on staging), `ADMIN_COOKIE_DOMAIN` (not an env var; hardcoded constant `.indtecexpo.com` for production hosts), `RESEND_API_KEY`/`NOTIFICATION_FROM` (kept off until a controlled delivery test), `CLOUDFLARE_ANALYTICS_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` (owner must create a least-privilege token: Account → Account Analytics → Read).

**Required for full monitoring/alerts (exact names, values via Cloudflare dashboard/Wrangler secrets only):**

- `CLOUDFLARE_ANALYTICS_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
- Optional: `QUOTA_APP_D1_IDS`, `QUOTA_APP_SCRIPTS`, `QUOTA_APP_BUCKETS`, `QUOTA_BILLING_CYCLE_DAY`
- Email alerts: `RESEND_API_KEY` + `NOTIFICATION_FROM` (+ optional `ALERT_EMAIL_TO`)
- Webhook alerts: `NOTIFICATION_WEBHOOK_URL` (+ optional `NOTIFICATION_WEBHOOK_TOKEN`)
- Optional: `ADMIN_DASHBOARD_URL`

**Staging-only host vars (used only during temporary 3-host validation; not committed in `wrangler.jsonc`):** `STAGING_PUBLIC_HOST`, `STAGING_GATEWAY_HOST`, `STAGING_ADMIN_HOST`, `STAGING_POST_LOGIN_URL` (only `https:` on the staging admin host).

---

## 8. Owner remediation reminders

- Rotate every previously exposed secret (Resend, R2, admin bootstrap, session, encryption, Neon, Cloudflare keys) — they remain compromised until rotated.
- Create `CLOUDFLARE_ANALYTICS_API_TOKEN` (Account → Account Analytics → Read) for production/staging monitoring.
- Confirm which Vercel project owns `www.indtecexpo.com`; set up `info@indtecexpo.com` + MX records (not yet verified).
- Remove/securely store `vercel-env-vars.txt` (ignored by git but exists locally with secrets).
- Do not delete Neon until production is validated on D1 and deletion is explicitly approved.
