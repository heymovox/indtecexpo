# Rollback Guide — Cloudflare D1 Cutover

**Date:** 2027-01-01
**Current safety posture (2027-01-01 after Phase 12 Approval #2 cutover + post-cutover actions):** **Production traffic is served by Cloudflare Worker `indtec-expo` backed by D1 `indtec-expo-production` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`) and R2 cache bucket `indtec-expo-opennext-cache`** across `indtecexpo.com`, `www.indtecexpo.com`, `secure.indtecexpo.com`, `app.indtecexpo.com`; `workers_dev:false` deployed (`workers.dev` returns 404); maintenance is OFF on production D1 (`18:27:13.497Z`); production is receiving real writes (first live exhibitor enquiry `EXH-MYDBUQHRNRA2` at `18:29:39.615Z`, PII encrypted; `records` 195). Production monitoring is active with least-privilege `CLOUDFLARE_ANALYTICS_API_TOKEN` (manual sync `status:"ok"` at `18:59:11Z`/`19:00:36Z`, 0 warnings, 0 alerts); old over-privileged account token revoked. `ADMIN_SESSION_SECRET` + `UNSUBSCRIBE_SECRET` rotated on production+staging Workers and local `.env`; `vercel-env-vars.txt` moved out of repo to ACL-restricted backup. `main` is merged/pushed to `origin` (`heymovox/indtecexpo`). **Neon remains live and untouched/live for rollback** (maintenance row `enabled:true` captured in final backup `final-cutover-2027-01-01T17-55-44-665Z`); Neon has **not** been deleted. Old Vercel DNS records for the four hosts were deleted by the owner and replaced by Cloudflare-managed custom-domain records; no working DNS write token remains in local `.env` (DNS changes via Cloudflare dashboard or a fresh User API token with Zone DNS Edit). `blue-union-7eba` wildcard route/Worker was left untouched; our Worker also has exact-host routes for all four hosts.

---

## 1. Rollback before/if cutover is reverted (current production is ON Worker/D1)

Production was cut over to Worker/D1 under Approval #2; to roll back to Vercel/Neon use §3 Scenario A/B below (DNS/custom domain reversion + Neon maintenance OFF + D1 delta if preserving post-cutover writes). Details of the pre-cutover DNS targets observed during cutover:
- `www.indtecexpo.com`, `app.indtecexpo.com`, `secure.indtecexpo.com` previously **CNAME** → `93f17c4c6bc393b2.vercel-dns-017.com` (DNS-only, not proxied — proxying would hit the existing wildcard route `*.indtecexpo.com/*` → `blue-union-7eba` which lacks a fetch handler).
- `indtecexpo.com` apex previously **A** → Vercel apex addresses observed `64.29.17.1`/`216.198.79.1` (and earlier `64.29.17.65`/`216.198.79.65`); confirm current Vercel project domain targets in the Vercel dashboard before recreating.

- **Vercel/Neon path**: `.env`/Vercel have `DATABASE_DRIVER` unset → app uses Neon (`db.ts` + untouched `db-queries.ts`). `npm run build` remains `next build`; Vercel project `movo-x2/indtecexpo` remains available; `main` now contains the migration branch (Vercel builds still default to Neon when `DATABASE_DRIVER` is unset).
- **Staging Worker issue**: redeploy/rollback the staging Worker version:
  ```bash
  node node_modules/wrangler/bin/wrangler.js rollback --env staging
  # or rebuild + deploy current branch: npm run deploy:staging
  ```
- **Staging D1 data**: restore from the external verified canonical backup (`D:\Movox\Backups\indtecexpo\canonical-2027-01-01T15-23-11-271Z`) with `scripts/import-d1.mjs` or re-verify with `scripts/verify-d1-backup.mjs`; the canonical backup is never inside the public repo.
- **Do not delete Neon**, staging D1 or R2 buckets unless the owner explicitly approves deletion.

---

## 2. `DATABASE_DRIVER` rollback mechanics

| Runtime | Normal value | Rollback value | Notes |
|---|---|---|---|
| Vercel / local Neon | unset (defaults to `neon`) | unset / `neon` | Set `DATABASE_DRIVER=d1` on Vercel would fail (no D1 binding) — never do that; Vercel must stay unset/`neon` |
| Cloudflare Worker staging/prod | `"d1"` in `wrangler.jsonc` `env.<env>.vars` | (no Neon fallback in Worker) | Worker cannot speak Neon in this codebase; rollback means routing traffic back to the Vercel/Neon deployment |

`isD1Driver()` is evaluated per request in `src/lib/d1.ts`; `src/lib/db.ts` selects `db-queries-d1.ts` vs `db-queries.ts` at call time. `db-queries.ts` and the PGlite suite were deliberately left untouched (18/18 `verify-db.mjs` PASS).

---

## 3. Production rollback after cutover

**Important current-state note:** the four hosts currently use Cloudflare Worker custom domains + exact-host routes, and the old Vercel DNS records were deleted. Rolling back requires recreating DNS records (DNS-only to avoid the `blue-union-7eba` wildcard route) or detaching the custom domains/routes first. The Wrangler OAuth token / `cfat_` token in local `.env` do not have working Zone DNS write permissions; DNS changes can be done via the Cloudflare dashboard (or a fresh User API token with Zone DNS Edit). DNS changes require the owner's explicit approval/action.

### Scenario A — preserve minimal/no post-cutover writes (current cutover has at least one real enquiry `EXH-MYDBUQHRNRA2`, so read Scenario B before discarding data)

1. Stop writes on production D1: enable maintenance ON on production D1 (`siteSettings/maintenance.enabled=true`) or via production admin; admin hosts are exempt.
2. Detach Worker traffic / switch DNS back to Vercel (owner approval required):
   - In Cloudflare dashboard → Workers Routes / Custom Domains: remove/disconnect `indtec-expo` custom domains and the four exact-host routes (`indtecexpo.com/*`, `www.indtecexpo.com/*`, `secure.indtecexpo.com/*`, `app.indtecexpo.com/*`) — leave `*.indtecexpo.com/*` → `blue-union-7eba` untouched.
   - Recreate DNS records for the four hosts pointing back to Vercel **DNS-only** (not proxied): `www`/`app`/`secure` CNAME → `93f17c4c6bc393b2.vercel-dns-017.com` (or what Vercel project `movo-x2/indtecexpo` currently shows in Domains); apex `indtecexpo.com` A → Vercel apex targets (confirm in Vercel dashboard; observed `64.29.17.1`/`216.198.79.1`). Do not proxy them while the blue-union wildcard route exists, or subdomains will hit `blue-union-7eba` (500).
   - Alternatively keep Cloudflare-proxied records and remove proxy only if the conflicting wildcard route is removed with owner approval.
3. **Vercel env caveat:** production Worker now uses rotated `ADMIN_SESSION_SECRET`/`UNSUBSCRIBE_SECRET` and a least-privilege analytics token; Vercel env vars were not updated (no Vercel CLI/token locally). Before reopening on Vercel, update Vercel env values accordingly so sessions/unsubscribe tokens behave consistently (old Vercel env still has pre-rotation secrets; old sessions are invalidated either way).
4. On the Neon-backed Vercel admin, the maintenance row in Neon is currently `enabled:true` (from the freeze); once traffic resolves to Vercel, superadmin can toggle maintenance OFF via `/admin` or `PUT /api/admin/maintenance`.
5. Verify `/`, `/events/hosur`, `/visitors/register`, admin login on Vercel + form persistence into Neon; if preserving post-cutover D1 writes (at least `EXH-MYDBUQHRNRA2` at `18:29:39Z`, plus any later writes), merge them into Neon via §3 Scenario B before reopening, then verify counts/hashes. If not merging, canonical pre-cutover backup `final-cutover-2027-01-01T17-55-44-665Z` matches Neon state (except Neon maintenance row still `enabled:true`).
6. Keep D1 export as an archive; do not delete Neon or D1.

### Scenario B — production writes occurred on D1 and must be preserved back into Neon

Neon was never dropped, so first freeze writes on the Worker (maintenance ON) and keep the site in maintenance during the delta reconcile. The pre-built `scripts/import-d1.mjs` is one-way **Neon → D1**; for D1 → Neon use this conservative delta procedure (write a local script outside the repo; never print PII/hashes/secrets):

1. **Freeze writes:** ensure maintenance ON (or block public forms/admin writes); confirm no active writers.
2. **Export D1 (outside repo, ACL-restricted):** use `wrangler d1 export indtec-expo-production --remote --output <private-temp>\d1-export.sql` and/or JSON queries via `wrangler d1 execute indtec-expo-production --remote --json --command "SELECT collection,id,created_at,updated_at,stage,data FROM records"` (repeat for `admin_users` — handle `password_hash` as a credential, `admin_sessions` optional, plus any new collections such as `emailSuppressions`). Keep the export outside the public repo and delete temp files securely afterward.
3. **Prepare target row set:** compare exported rows against the pre-cutover canonical backup manifest by `(collection, id)`:
   - rows present on D1 and new/changed vs Neon → upsert into Neon;
   - rows deleted on D1 that existed in Neon (only if an intentional admin delete happened) → delete on Neon by key;
   - `data` is JSON text from D1 → insert as `data::jsonb`; timestamps are ISO strings; `enc:v1:` ciphertext is copied **verbatim** (same `DATA_ENCRYPTION_KEY` decrypts both) — never decrypt/re-encrypt;
   - `admin_users`: upsert new/changed users (role/name/password_hash/disabled_at/last_login_at/timestamps), preserving scrypt hashes; never log hashes;
   - `admin_sessions`: optional — sessions are valid across drivers if `ADMIN_SESSION_SECRET` matches, or users simply re-login;
   - new collections (e.g. `emailSuppressions`) insert as new rows.
4. **Integrity verify:** compute canonical row hashes on Neon with the same `scripts/lib/canonical-hash.mjs` algorithm (records/admin_users/admin_sessions) and compare Neon row counts/collections with the D1 export; confirm the 4 canonical event ids/slugs/dates and maintenance raw row.
5. **Cut traffic back:** point hosts back to Vercel/Neon (owner-approved), toggle maintenance OFF, run smoke tests (login, readings, one controlled form write if needed), monitor.
6. **Keep both:** retain Neon + D1 export until the owner signs off; never delete Neon automatically.

### Scenario C — D1 data corruption / bad import before prod traffic

- Restore D1 from the verified external canonical backup via `scripts/import-d1.mjs` (migrate first if needed), then re-run `scripts/verify-d1-backup.mjs --env production --remote` and require exact canonical SHA-256 match before any traffic switch.
- Do not overwrite Neon during this; Neon remains the source of truth for the restore.

---

## 4. Worker code rollback

- Roll back to a previous deployed version: `wrangler rollback --env production` (or `--env staging`).
- Or rebuild from a known-good commit on the local branch: `npm run build:cf` then deploy the desired version with owner approval.
- Schema migration `0002_monitoring_and_cache.sql` only **adds** tables (`revalidations`, `quota_*`); rolling back app code does not require dropping these tables. `0001_init.sql` mirrors Neon schema.
- R2 incremental cache entries can be refreshed by normal ISR/revalidation; if clearing the app cache bucket is desired, that is a cache-only operation (still confirm with owner before bulk deletion).

---

## 5. Rollback decision criteria & checklist

Trigger rollback if any of the following cannot be fixed quickly during/after cutover:
- canonical integrity mismatch on D1, or form writes not persisting;
- admin auth/login broken across hosts or cookies not shared on `.indtecexpo.com`;
- severe error rate/500s or Worker quota exhaustion affecting public availability;
- wrong event data served in production (e.g. Hosur dates) after ISR warm-up.

Post-rollback validation:
- [ ] `indtecexpo.com` public pages 200; `/admin` and `/api/admin` 404 on public host;
- [ ] `secure.indtecexpo.com` login works and redirects to `app.indtecexpo.com/admin`;
- [ ] `app.indtecexpo.com/admin` admin pages load; `/admin/system-usage` shows live app DB size / monitoring state honestly;
- [ ] read/write path targets Neon (`DATABASE_DRIVER` unset on Vercel); a controlled form write persists to Neon and test row cleanup verified;
- [ ] canonical row counts / hashes match expected state;
- [ ] maintenance OFF (site live) and alerts/monitoring not producing false emergencies.

---

## 6. Never do during rollback

- Never delete or truncate Neon automatically; deletion requires explicit owner authorization after production validation.
- Never commit dumps, `.env*`, `.dev.vars*`, PII exports, `vercel-env-vars.txt` or print secrets/PII in logs/output.
- Never push/merge `main` or change DNS without the owner's explicit approval.
- Never disable account spending limits or activate paid services.
