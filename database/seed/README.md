# `database/seed/` — No PII, no credentials, no dumps

This repository (`heymovox/indtecexpo`) is **public**.

- **Never** place `records.jsonl`, `admin_users.jsonl`, `admin_sessions.jsonl`,
  `*.dump`, `*.sql` data exports, decrypted PII, password hashes or session rows
  in this directory or anywhere tracked by git.
- Real data migrations read exclusively from verified backup directories stored
  **outside** the repository (default backup root: `D:\Movox\Backups\indtecexpo\`
  on the operator machine, locked down with `icacls`).
- Import with:

  ```bash
  node scripts/import-d1.mjs \
    --backup-dir "D:\Movox\Backups\indtecexpo\canonical-<timestamp>" \
    --env staging --remote
  ```

  Then reconcile without printing PII:

  ```bash
  node scripts/verify-d1-backup.mjs \
    --backup-dir "D:\Movox\Backups\indtecexpo\canonical-<timestamp>" \
    --env staging --remote
  ```

- For local/offline development, apply the DDL only and let the app seed its own
  local admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD` (only when `admin_users` is
  empty), or run `node scripts/admin-user-d1.mjs` against a local database.
- Non-sensitive static site content (`events`, floor plan catalogue, stall price
  options) lives in typed code under `src/data/` and `src/config/` and is merged
  with `records` overrides at runtime, exactly as on Neon. Nothing needs to be
  seeded into `database/seed/` for a fresh staging database once imported from a
  verified backup.
