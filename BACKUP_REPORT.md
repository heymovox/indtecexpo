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

## 5. Handling rules & current safety state

- **Neon has not been deleted, truncated, or overwritten.** It remains live and authoritative for rollback.
- Production D1 has **not** been created; no production data has been moved yet.
- No production write freeze / maintenance window has been initiated.
- Backups and PII exports must stay outside the repo; `.gitignore` excludes `*.dump`, `*.dump.gz`, `/backups/`, `.env*`, `.dev.vars*`, and private seed data. `database/seed/` contains only a README (no PII).
- Before Phase 12 cutover, a fresh final `pg_dump` + final delta transfer + integrity re-check must be run inside the approved maintenance window (see `PRODUCTION_DEPLOYMENT_GUIDE.md`).
