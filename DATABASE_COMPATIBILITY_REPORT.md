# Database Compatibility Report — PostgreSQL (Neon) → Cloudflare D1 (SQLite)

**Date:** 2027-01-01
**Scope:** schema compatibility, query translation, driver selection, encryption, concurrency/idempotency, behavioral differences, and verified results.

---

## 1. Schema mapping

SQLite DDL lives in:

- `database/migrations/0001_init.sql` — application tables (`records`, `admin_users`, `admin_sessions`, `schema_migrations`).
- `database/migrations/0002_monitoring_and_cache.sql` — OpenNext D1 tag cache (`revalidations`) and quota monitoring tables (`quota_daily_metrics`, `quota_sync_state`, `quota_thresholds`, `quota_alerts`, `quota_alert_events`).
- `database/schema.sql` — full combined reference schema.
- `database/seed/README.md` — documents that no PII/secrets/dumps are stored in the public repo; migrations read from verified external backups only.

| PostgreSQL (Neon) | D1 (SQLite) | Notes |
|---|---|---|
| `records` (`collection text, id text, created_at timestamptz, updated_at timestamptz, stage text, data jsonb`, PK `(collection,id)`) | `records` (`collection TEXT, id TEXT, created_at TEXT, updated_at TEXT, stage TEXT, data TEXT`, PK `(collection,id)`) | `data` stored as JSON text; canonical hash parses it so hashes match PG `jsonb` exactly |
| `admin_users` (`role TEXT DEFAULT 'editor'` in Neon) | `admin_users` (`role TEXT NOT NULL DEFAULT 'staff'`) | Valid app roles: `staff|admin|superadmin`; app maps unknown roles to `staff`; `disabled_at` column (no `status` column) |
| `admin_sessions` (`admin_id` FK) | `admin_sessions` (`admin_id` FK with cascade) | Session rows revoked on logout / password change; canonical hash includes all columns |
| `pg_session_jwt` schema/extension (Neon-specific) | not present | Excluded from `pg_restore` via `--schema=public`; not used by application schema |
| RLS on `records`: **0 policies** | SQLite/D1 has no RLS | Worker-only server-side access through the `DB` binding; no direct client DB credentials |
| `jsonb` operators (`->>`) | JSON functions | Mechanical translation safety net `pgToD1Sql` handles `col ->> 'key'` → `json_extract(col, '$.key')`, `$n` → `?n`, drops `::jsonb`/`::int`; primary D1 queries use native SQLite syntax directly |
| Booleans | INTEGER `0/1` | `toD1Params` converts booleans; D1 rejects booleans/objects/undefined otherwise |
| Timestamps | ISO-8601 `TEXT` UTC | Same string format used by canonical hash and both drivers |

**Indexes added for D1 performance/cost:** `records(collection, updated_at DESC)` lookup support, `records(collection, stage)`, `records(updated_at)`, `admin_sessions(admin_id)`, `admin_sessions(expires_at)`, `admin_sessions(revoked_at)`, `quota_daily_metrics(metric_key, period_key)`, `quota_alerts(resolution_status, last_triggered_at)`, `quota_alerts(dedupe_key)`, `quota_alerts(service, status)`, `quota_alert_events(alert_id, created_at)`, `revalidations` unique tag index (matches OpenNext DDL verbatim). See `0001_init.sql`/`0002_monitoring_and_cache.sql` for exact statements.

---

## 2. Driver selection & request-time behavior

- `DATABASE_DRIVER`:
  - unset / `neon` on Vercel → `src/lib/db-queries.ts` + Neon path (unchanged; `npm run build`/Vercel/Neon builds keep working);
  - `"d1"` set only in `wrangler.jsonc` `env.staging.vars` and `env.production.vars` → `src/lib/db-queries-d1.ts`.
- `isD1Driver()` is evaluated **at request time** (`src/lib/d1.ts` checks `env.DATABASE_DRIVER`/Cloudflare context then `process.env.DATABASE_DRIVER`).
- `src/lib/d1.ts` is edge-safe (no `server-only`, no Node, no Neon imports) and shared by `db.ts`, `admin-db.ts`, `admin-auth.ts`, `maintenance-edge.ts`, `src/proxy.ts` (via `session-cookie.ts`).
- **No silent fallback to Neon when `DATABASE_DRIVER === "d1"`**: a missing/failed D1 binding throws, and callers apply their own deliberate fallbacks (public data helpers → static seed; forms → email-only + flag; maintenance edge → `MAINTENANCE_OFF`/last-known cache).
- `db-queries.ts` was left untouched, preserving PG/PGlite rollback and the 18/18 `verify-db.mjs` PGlite suite.
- `db-queries-d1.ts` mirrors PG SQL with SQLite positional parameters `?1..?n` and adds `RETURNING` on every `UPDATE`/`DELETE` so row counts/returned rows behave like PG.
- Read cache in `db.ts`: 15 s TTL keyed with driver prefix (`d1|`/`neon|`); 60 s backoff when DB reads fail. **Pre-existing bug fixed:** `bumpCollectionVersion` previously only cleared `neon|` keys, leaving `d1|` reads stale; it now clears both prefixes.
- `session-cookie.ts` extracted as an edge-safe HMAC-SHA256 module; cookie format unchanged (`base64url(<sessionId>.<expiryMs>.<hmac>)`) so sessions issued by Neon-backed Vercel and D1-backed Workers are interchangeable given the same `ADMIN_SESSION_SECRET`.
- Host-scoped cookies: production `indtecexpo.com`/`*.indtecexpo.com` hosts get `Domain=.indtecexpo.com` (constant `ADMIN_COOKIE_DOMAIN` in `src/config/hosts.ts`); other hosts (`localhost`, `*.workers.dev` staging) get host-only cookies. Staging does **not** set `ADMIN_COOKIE_DOMAIN` or `ADMIN_PASSWORD`.

---

## 3. Feature compatibility & verified behavior

| Feature | Compatibility result | Evidence |
|---|---|---|
| Admin auth (scrypt hashes, sessions) | Fully compatible on workerd `nodejs_compat`; imported scrypt hashes verified login; logout revokes DB row; password change invalidates all sessions | Staging 3-host E2E: login superadmin/admin/staff, logout cookie clear + revoked cookie replay 401, password change old password 401 / new password 200 |
| PII encryption (`enc:v1:` AES-256-GCM) | Compatible; same `DATA_ENCRYPTION_KEY` must be provisioned on the production Worker to read imported encrypted rows | Staging form writes verified `enc:v1:` on `fullName`, `designation`, `email`, `phone`, `contactPerson`, `message`; plaintext absent |
| Maintenance mode | Compatible; `siteSettings/maintenance` kept raw/unencrypted for edge reader; `getMaintenanceSettings()` throws on DB failure for `/api/admin/maintenance` GET; `/maintenance` and edge reader catch and fall back to `MAINTENANCE_OFF`/last-known cache; 30 s edge cache TTL | Staging maintenance ON/OFF test: public HTML 307 → `/maintenance`; public non-HTML fetch 503 + `retry-after: 3600`; `/maintenance` page 200 with headline; admin pages/APIs exempt; exact row restored byte-identically (`data`, `created_at`, `updated_at`, `stage`); TTL ≤30 s observed |
| Public forms + static fallback | Compatible; DB failure path still falls back to email-only/flag; read helpers fall back to static seed on DB error | Staging visitor/contact/exhibitor POST 200, rows in D1, rows deleted, counts restored |
| Admin CRUD + revalidation | Compatible; UPDATE/DELETE `RETURNING` verified; `revalidatePath` writes D1 `revalidations` tag row | Staging temp event create (5 rows) → update persisted → delete (4 rows) → second delete 404; tag `.../_N_T_/layout` upserted with fresh timestamp |
| R2 media via SigV4 | Compatible on workerd (`node:crypto`); admin upload/serve/delete verified byte-identical | Staging upload 110 B SVG → `/api/admin/object` 200 same bytes/content-type → `DELETE /api/admin/storage` → object gone |
| Unsubscribe HMAC | Compatible; forged token 400, valid token 200, suppression row created | Staging test with synthetic email; row removed afterward |
| ISR / incremental cache / tag cache | Compatible with OpenNext `withRegionalCache(r2IncrementalCache, {mode:"long-lived"})` + `d1NextTagCache` + `memoryQueue` (`WORKER_SELF_REFERENCE`); no DO/KV/Images | Staging: `/` `/events` `/gallery` 200 with `x-nextjs-cache: HIT`; `/events/hosur` STALE → background `HEAD x-isr` → HIT with DB dates `26–29 Mar 2027` |
| Stored event data | Preserved exactly as stored in DB; static fallback mismatch documented (not mutated) | Hosur DB `evt-mvcmm1z2` `26–29 Mar 2027` served after ISR; static fallback `evt-hosur-2027` `12–15 Mar 2027` not copied into DB |
| Rate limiting | Compatible; `protection.ts` uses lazy sweep instead of `setInterval` (workerd forbids timers in global scope); admin mutation routes rate-limited | Staging refresh burst 8 → 6×200 + 2×429; bad Origin 403 on all new mutation routes |

---

## 4. Cloudflare / OpenNext / Next 16.4.6 compatibility findings

1. **`.env` inlining by OpenNext**: `@opennextjs/cloudflare@1.20.11` reads `.env*` files and writes them into `next-env.mjs` bundled into the uploaded Worker script. `scripts/build-cloudflare.mjs` moves `.env*` aside before building, restores byte-identically with SHA-256 verification, and scans `.open-next` for sensitive values. Verified `next-env.mjs` = `export const production = {}; export const development = {}; export const test = {};` and **0 leaked sensitive values** across 2,254 files.
2. **`preview-props.json` manifest gap (OpenNext 1.20.11 + Next 16.4.6)**: OpenNext's `load-manifest` build patch inlines manifests matching `**/{*-manifest,required-server-files,prefetch-hints}.json` and throws `Unexpected loadManifest(...)` for others. Next 16.4.6's `NextNodeServer.getPreviewProps()` calls `loadManifest(".next/server/preview-props.json")` at startup, which is not matched → every Worker request failed with 500 "Worker threw exception". Fix: `scripts/build-cloudflare.mjs` post-build patch inlines `.next/server/preview-props.json` (build-generated random preview keys, not `.env` secrets) into the same `loadManifest` chain. Verified staging all pages/APIs serve normally after patch.
3. **`next.config.ts` top-level await**: an added dev-only `await import("@opennextjs/cloudflare")` block caused Next 16's config transpiler (`require()`) to fail with `ERR_REQUIRE_ASYNC_MODULE` on `npm run build`. Removed; Cloudflare local preview uses `wrangler dev` (`preview:cf`), so nothing depended on it.
4. **Build-time prerender uses static fallback**: the Cloudflare build isolates `.env` and unsets `DATABASE_DRIVER`, so static pages generated at build time log benign `[events]/[articles]/[industries] could not merge admin overrides Error: Missing required environment variable DATABASE_URL` and use static seed data. After deploy, the first request inside the 60 s ISR window may serve the build-time prerender; a STALE hit triggers background `HEAD x-isr` revalidation which reads D1 and updates the cache (verified: `/events/hosur` shows `26–29 Mar 2027` after revalidation). Plan to warm key pages after production cutover.
5. **Cron + `process.env` / AsyncLocalStorage**: OpenNext's `__cloudflare-context__` ALS is `undefined` in `scheduled`, and `process.env` is populated from `env` only on first `fetch` per isolate. `worker.ts` passes `env` directly to `runQuotaChecks`, which reads `env.X` first and `process.env.X` as fallback, and only uses `env.DB` + `fetch` (no `server-only`, `lib/db`, Resend SDK, `next/*`, `node:*`). Verified in workerd via `wrangler dev --test-scheduled`: `/__scheduled?cron=*+*+*+*+*` returned 200 "Ran scheduled event", and local D1 recorded a fresh `not_configured` attempt 13 ms after trigger plus a `d1_app_db_size_bytes` row (483,328 B / 500,000,000 B quota).
6. **Real D1 `PRAGMA page_count`**: returns `SQLITE_AUTH` on D1; exact live DB size is taken from `meta.size_after` (0 extra queries), and `d1StorageAdaptiveGroups` is treated as lagging. Verified app DB size 491,520 B matches GraphQL app DB storage and remote staging canonical metadata.
7. **D1 analytics sampling cliff**: `sampleInterval` is 1 up to 14-day spans and ~10 for ≥15-day spans; D1 queries are split into three disjoint ≤12-day chunks (`p1/p2/p3`) covering the 30-day trend and both cycle/month windows; verified window math across all 365 days of 2027 and all `cycleDays` 1–31.
8. **GraphQL schema/behavior verified live**: `_geq` + `_lt`/`_leq` filters; `orderBy` only on selected dimensions; 1 node = 1 query (16 nodes = 16/300-per-5-min budget); Workers CPU in µs; Adaptive Group `sum` is already sampling-weighted (never multiplied); no `avg` on `r2OperationsAdaptiveGroups`; R2 verbs classified 15 Class A / 8 Class B / 3 free / `other`; IA tracked separately (no free tier); GB = 10⁹ B; GB-month = daily-peak average over 30 days, rounded up before free tier with epsilon guard.
9. **Workers with Static Assets analytics attribution**: live query showed staging Worker invocations (matching our deploy scriptVersion IDs) reported under `scriptName = "__unknown__"`. Account-scope totals (the primary Free-equivalent budget alerts) include them; `QUOTA_APP_SCRIPTS`-filtered app rows read 0. The admin UI labels `__unknown__` accordingly.

---

## 5. Test suite evidence

| Suite | Command | Result |
|---|---|---|
| D1 query/schema parity | `node scripts/verify-d1.mjs` | **16/16 PASS** |
| PG/PGlite rollback parity | `node scripts/verify-db.mjs` | **18/18 PASS** |
| Quota monitoring/alerts | `npm run verify:quota` (`node scripts/verify-quota.mjs`) | **16/16 PASS** |
| TypeScript | `npx tsc --noEmit` (with and without `.open-next`) | **0 errors** |
| ESLint | `npx eslint` on all changed/new files | **0 errors, 0 warnings** |
| Next build (Vercel/Neon, `DATABASE_DRIVER` unset) | `npm run build` | **Green** — 93 static pages, 7 new system API routes, two dynamic system pages |
| OpenNext Cloudflare build | `npm run build:cf` | **Green** — `.open-next/worker.js` exists, `.env` SHA-256 restored, 0 leaked sensitive values |
| Remote staging canonical reconciliation | `verify-d1-backup.mjs --env staging --remote` | **Exact canonical SHA-256 match** (194 / 3 / 161) |

---

## 6. Known limitations / caveats (honest)

- Worker bundle currently ~3.54 MiB gzipped — fits Paid `standard` (10 MiB) but exceeds Workers Free 3 MiB compressed script limit (see `CLOUDFLARE_FREE_PLAN_LIMITS.md` §5).
- `workersInvocationsAdaptive` reports Workers-with-Assets invocations as `__unknown__`; app-only Workers rows can be 0 while account totals are correct.
- R2/D1 storage analytics lag recent writes; live D1 `meta.size_after` is exact on dashboard load, R2 shows latest sampled timestamp.
- `actionStatus` is not a dimension queried for R2 ops; counting is by `actionType` + `storageClass`.
- Build-time prerender uses static fallback until runtime ISR revalidation (≤60 s + first request) updates pages from D1.
- Admin page HTML streams a client loading shell (`AdminShell` fetches `/api/admin/me`), so role guard `notFound()`/`redirect()` under the streaming root layout can surface as HTTP 200 with RSC 404/redirect payload while never serializing protected page props; APIs return proper 401/403/404 statuses. This matches existing `[section]` admin behavior.
