# Rollback Guide — Cloudflare D1 Cutover

**Date:** 2027-01-01
**Current safety posture (2027-01-01 after Phase 12 Approval #1):** **Neon is live and authoritative for all production traffic.** Production public site is currently in maintenance mode on Vercel/Neon (writes stopped). Production D1 `indtec-expo-production` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`) contains an exact verified copy of the frozen final backup, and production R2 cache bucket `indtec-expo-opennext-cache` exists, but **no production Worker has been deployed**, **no production Worker secrets uploaded**, **no DNS/custom-domain changes** have occurred, **production traffic has NOT been cut over**, and `main` remains at `7403633` (migration work committed locally on `migration/cloudflare-d1` only; not pushed/merged). Neon has only the approved maintenance settings change captured in the final backup.

---

## 1. Rollback right now (pre-cutover / staging issues)

Production traffic has not moved off Vercel/Neon; the public site is intentionally in maintenance mode (Approval #1) until Approval #2. Nothing in production needs to be restored; to reopen on Neon/Vercel instead of proceeding, turn maintenance OFF via the Neon-backed admin (superadmin `/admin` on `app.indtecexpo.com` or `PUT /api/admin/maintenance` with `{enabled:false, ...}`), which resumes the pre-cutover Neon path. Production D1/R2 cache are unused copies/empties and can be left in place (or removed only with explicit owner approval).

- **Vercel/Neon path**: `.env`/Vercel have `DATABASE_DRIVER` unset → app uses Neon (`db.ts` + untouched `db-queries.ts`). `npm run build` remains `next build`; Vercel builds are unaffected (verified green).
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

### Scenario A — cutover just happened, little/no post-cutover writes on D1

1. Enable/keep maintenance ON on the production Worker (admin host is exempt) so no new writes land.
2. Switch production traffic (`indtecexpo.com`, `www.indtecexpo.com`, `secure.indtecexpo.com`, `app.indtecexpo.com` DNS/routes) back to the existing **Vercel/Neon** deployment. DNS changes require the owner's explicit approval/action.
3. On the Neon-backed Vercel admin, verify maintenance state: if the maintenance row in Neon was flipped ON before the freeze, an admin on `app.indtecexpo.com` (Vercel) can toggle maintenance OFF via `/admin` (superadmin) or `/api/admin/maintenance` PUT. If Neon maintenance row was never changed, it is already OFF.
4. Verify `/`, `/events/hosur`, `/visitors/register`, admin login on Vercel + form persistence into Neon; confirm canonical row counts/hashes match the pre-cutover Neon state.
5. Keep D1 export as an archive in case any post-cutover row existed; do not delete Neon.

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
