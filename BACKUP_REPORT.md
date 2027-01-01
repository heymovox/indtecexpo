# Backup Report — Neon → D1 Migration

**Date:** 2027-01-01
**Canonical backup (outside repo, ACL-locked):** `D:\Movox\Backups\indtecexpo\canonical-2027-01-01T15-23-11-271Z`
**Pointer file (local temp only):** `C:\Users\srina\AppData\Local\Temp\opencode\latest-backup-dir.txt`

No dump, JSONL export, PII, password hash or session row is stored in the repository (`heymovox/indtecexpo` is public). All backups live outside the repo under `D:\Movox\Backups\indtecexpo\` with restricted ACLs.

---

## 1. Neon baseline captured

The canonical backup was taken while Neon remained live and authoritative (no production writes were frozen; no Neon data was changed or deleted).

- **Single atomic `pg_dump` custom archive** (`pg_dump -Fc`) — one consistent relational snapshot of the `public` schema rather than separately timed table exports, eliminating cross-table skew between `records`, `admin_users` and `admin_sessions`.
- Structured JSON exports + `manifest.json` with per-collection counts and SHA-256 hashes (using `scripts/lib/canonical-hash.mjs`).
- **Canonical row counts:**
  - `records`: **194** — `articles` 1, `contactMessages` 3, `events` 4, `exhibitorEnquiries` 11, `gallery` 22, `siteSettings` 1, `sponsors` 3, `visitorRegistrations` 149
  - `admin_users`: **3**
  - `admin_sessions`: **161**
- **Canonical `allRecordsSha256`:** `e919e5068ba0581a240cc083e975d1745a5c4dc64e047d05fc24d4946df847dc`

---

## 2. Restore drill (vanilla PostgreSQL 18)

The `pg_dump` archive was restored into a clean vanilla PostgreSQL 18 instance and verified with:

```bash
pg_restore --schema=public --no-owner --no-privileges --exit-on-error <archive>
```

**Finding:** `--schema=public` is required when restoring this Neon dump into vanilla PostgreSQL because the Neon dump contains objects outside `public` (notably the `pg_session_jwt` schema/extension). Restricting to `--schema=public` restores only the application tables (`records`, `admin_users`, `admin_sessions`) cleanly; `pg_session_jwt` is a Neon-specific auth helper and is not used by this application's own schema. Without the schema filter, restore fails on a vanilla server that does not have Neon's `pg_session_jwt` objects.

Restored rows reproduced the canonical counts and hashes above.

---

## 3. Schema differences observed in the dump

- `records.data` is PostgreSQL `jsonb`; D1 stores it as JSON `TEXT`. `canonical-hash.mjs` parses `records.data` before hashing so PG `jsonb` and D1 `TEXT` rows hash identically.
- `records` has **0 RLS policies** in Neon; SQLite/D1 has no row-level security. D1 access is only via the Worker's server-side `DB` binding (no direct client credentials).
- `admin_users.role` default in Neon was legacy `'editor'`, which is **not** a valid application role (`staff|admin|superadmin`); the app maps unknown roles to `staff`. The SQLite schema defaults to `'staff'`. The new `scripts/admin-user-d1.mjs` defaults to `staff`; the legacy `scripts/admin-user.mjs` defaulted to `'editor'`.
- `pg_session_jwt` schema/extension is Neon-specific and excluded by `--schema=public`.

---

## 4. Staging D1 import & integrity verification

Remote staging D1 `indtec-expo-staging` (`485938c6-e696-4358-8d73-dc7edc8f4b6b`, APAC) was migrated with `database/migrations/0001_init.sql` and `0002_monitoring_and_cache.sql`, then imported from the verified canonical backup via `scripts/import-d1.mjs --env staging --remote`.

Verification command (prints only counts/hashes, never PII):

```bash
node scripts/verify-d1-backup.mjs \
  --backup-dir "D:\Movox\Backups\indtecexpo\canonical-2027-01-01T15-23-11-271Z" \
  --env staging --remote
```

**Results:**

- Initial remote staging import: **PASSED** exact canonical SHA-256 match — 194 records / 3 admin_users / 161 admin_sessions; D1 `meta.size_after` = 491,520 bytes.
- After all staging functional tests (3 public form writes + cleanup, auth/session activity on temporary QA admins, maintenance ON/OFF row restore, CRUD temp event create/update/delete, unsubscribe test record cleanup, temporary QA admin users/sessions deleted):
  - `Counts actual: records=194, admin_users=3, admin_sessions=161`
  - `Expected: records=194, admin_users=3, admin_sessions=161`
  - **`ALL D1 RECONCILIATION CHECKS PASSED (exact canonical SHA-256 match).`**
  - Collection counts restored: `articles` 1, `contactMessages` 3, `events` 4, `exhibitorEnquiries` 11, `gallery` 22, `siteSettings` 1, `sponsors` 3, `visitorRegistrations` 149 (total 194).

---

## 5. Phase 12 Approval #1 — final cutover backups & production D1 (2027-01-01)

Production maintenance was turned ON (`enabled:true`) at `2027-01-01T17:51:54.150Z` (public writes stopped; verified public 307 `/maintenance` HTML / 503 non-HTML, admin hosts exempt). Two final verified backups were taken outside the repo via `scripts/backup-neon.mjs --label final-cutover`:

1. **`final-cutover-2027-01-01T17-52-11-703Z`** (superseded) — single atomic `pg_dump -Fc` 84 KB (22,989 ms), counts 194 / 3 / 161, `allRecordsSha256 = d4adb9ab3324380df2883dc51f4c39de54ff45d4d1cbd5d9ef8d25a5a570287a`. After this backup, an authenticated admin updated maintenance settings in Neon at `17:54:22.434Z` (`siteSettings/maintenance`: `enabled:true`, `resumeAt:"2027-01-01T22:30:00.000Z"`, `updatedAt` updated) — the only post-backup Neon change; all other collection hashes and admin users/sessions were unchanged.
2. **`final-cutover-2027-01-01T17-55-44-665Z`** (final, current) — taken after confirming Neon stable; single atomic `pg_dump -Fc` 84 KB (22,580 ms), verified restore on vanilla PG18 (custom archive, plain SQL, data-only inserts, `pg_restore --schema=public`, JSONL round-trip all exact), counts:
   - `records=194` (`articles` 1, `contactMessages` 3, `events` 4, `exhibitorEnquiries` 11, `gallery` 22, `siteSettings` 1, `sponsors` 3, `visitorRegistrations` 149), `admin_users=3`, `admin_sessions=161`
   - `allRecordsSha256`: `1c6f9f8a3ac05111268d9571a1fdbb796201fc4329ce796f82d96b03cb33c499`
   - `siteSettings` collection SHA-256: `24ad6219902d56fc33633807e56f23d7bd3c24156418b04b279161d53acd6d85`
   - `adminUsersSha256`: `5c81ee2eaab7e93c643667803baa32594091650c52c5629ea265c1f68702552e`
   - `adminSessionsSha256`: `64cae5fc05e8ddbaa0d06353a5d11ddb8c2e61e4296bfbb99e1566cc5982b202`
   - Verified Neon current canonical hash equals this backup after import (no drift; stable over repeated checks).

**Production D1 imported from final backup:** `indtec-expo-production` (`c8e1631f-c924-4dfe-8418-8317d55e2a0f`, APAC, created `17:53:37.950Z`) — migrations `0001`+`0002` applied, final backup imported (38 statements, 1 chunk, 267 KB, `replace=false`, no errors), then:

```text
Reconciling D1 target: indtec-expo-production (REMOTE, env=production)
Counts actual: records=194, admin_users=3, admin_sessions=161
Expected:      records=194, admin_users=3, admin_sessions=161
ALL D1 RECONCILIATION CHECKS PASSED (exact canonical SHA-256 match).
```

Imported maintenance row: `enabled:true`, `resumeAt:"2027-01-01T22:30:00.000Z"`, `updatedAt:"2027-01-01T17:54:22.434Z"`. Production D1 receives no traffic; public production remains in maintenance mode on Vercel/Neon pending Approval #2.

---

## 6. Handling rules & current safety state (after Approval #2 cutover, 2027-01-01)

- **Neon has not been deleted, truncated, or overwritten.** It remains live with the pre-cutover state (maintenance row `enabled:true` captured in the final backup) for rollback; only the approved maintenance settings row was toggled/updated (and captured in the final backup).
- **Production D1 `indtec-expo-production` is now serving live production traffic** via Worker `indtec-expo` (`a3cf8d9a-7c55-4ae5-a6c0-2c29db3bb0eb`) across its four custom domains, maintenance OFF (`18:27:13.497Z`). The pre-cutover backup `final-cutover-2027-01-01T17-55-44-665Z` remains the exact verified rollback reference; after cutover a real exhibitor enquiry was persisted (`EXH-MYDBUQHRNRA2`, `18:29:39.615Z`, PII encrypted `enc:v1:`) so production D1 counts are now `records=195` (`exhibitorEnquiries` 12), `admin_users=3`, `admin_sessions=161`. Any rollback to Neon must preserve this post-cutover delta (see `ROLLBACK_GUIDE.md` §3 Scenario B).
- Production R2 cache bucket `indtec-expo-opennext-cache` (Standard, APAC) active; production D1 monitoring tables populated by first cron (`18:30:18.389Z`): 9 thresholds seeded, `d1_app_db_size_bytes` 491,520 B / 500,000,000 B, `quota_sync_state.not_configured` pending owner `CLOUDFLARE_ANALYTICS_API_TOKEN`, 0 alerts.
- Backups and PII exports must stay outside the repo; `.gitignore` excludes `*.dump`, `*.dump.gz`, `/backups/`, `.env*`, `.dev.vars*`, and private seed data. `database/seed/` contains only a README (no PII). Both `final-cutover-*` backup directories live under `D:\Movox\Backups\indtecexpo\` (ACL-restricted); the canonical pre-cutover backup `canonical-2027-01-01T15-23-11-271Z` is also retained.
- Never delete the `final-cutover-2027-01-01T17-55-44-665Z` backup, canonical backup, or Neon until production validation and explicit owner authorization.
