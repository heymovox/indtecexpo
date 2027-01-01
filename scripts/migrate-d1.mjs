#!/usr/bin/env node
/**
 * Applies tracked SQLite migrations from `database/migrations/` to a Cloudflare
 * D1 database through Wrangler.
 *
 * Usage:
 *   node scripts/migrate-d1.mjs                         # local (wrangler --local, DB binding from wrangler.jsonc)
 *   node scripts/migrate-d1.mjs --env staging --local
 *   node scripts/migrate-d1.mjs --env staging --remote
 *   node scripts/migrate-d1.mjs --env staging --remote --database indtec-expo-staging
 *
 * Safety:
 *   - Defaults to `--local`. `--remote` must be passed explicitly.
 *   - Remote execution requires `--env <name>` unless `--database <name>` is
 *     explicitly given, so nobody accidentally migrates the top-level default DB.
 *   - Remote `--env production` additionally requires `--allow-production`.
 *   - Tracks applied versions in `schema_migrations` (created by 0001_init.sql).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REPO_ROOT,
  executeSqlFile,
  querySqlJson,
  resolveD1Target,
  restrictDirectoryAcl,
} from "./lib/d1-wrangler.mjs";

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { out._.push(arg); continue; }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const remote = Boolean(args.remote);
const envName = typeof args.env === "string" ? args.env : null;

if (remote && !envName && !args.database) {
  console.error("Refusing remote migration without --env <name> (or explicit --database <name>).");
  process.exit(1);
}
if (remote && envName === "production" && !args["allow-production"]) {
  console.error("Refusing remote production migration without explicit --allow-production (requires owner approval).");
  process.exit(1);
}

const migrationsDir = path.resolve(REPO_ROOT, args.dir || "database/migrations");
const files = fs.readdirSync(migrationsDir)
  .filter((f) => /^\d+_[^/\\]+\.sql$/.test(f))
  .sort();

if (!files.length) {
  console.error(`No migration files found in ${migrationsDir}`);
  process.exit(1);
}

const target = resolveD1Target({
  envName,
  remote,
  local: !remote,
  databaseName: args.database,
  configPath: args.config,
  bindingName: args.binding || "DB",
});

console.log(`Target: ${target.databaseName} (${target.remote ? "REMOTE" : "local"}${target.envName ? `, env=${target.envName}` : ""})`);

let appliedVersions = new Set();
try {
  const rows = querySqlJson(target, "SELECT version FROM schema_migrations;");
  for (const r of rows) appliedVersions.add(Number(r.version));
} catch {
  // schema_migrations table not created yet — all migrations pending.
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "indtec-d1-migrate-"));
restrictDirectoryAcl(tmpDir);

try {
  let appliedNow = 0;
  for (const file of files) {
    const version = Number(file.split("_")[0]);
    if (appliedVersions.has(version)) {
      console.log(`  skip ${file} (already applied)`);
      continue;
    }
    const fullPath = path.join(migrationsDir, file);
    // Copy to temp outside repo to avoid locking tracked files on Windows.
    const tmpFile = path.join(tmpDir, file);
    fs.copyFileSync(fullPath, tmpFile);
    console.log(`  applying ${file} ...`);
    executeSqlFile(target, tmpFile);
    appliedNow++;
    console.log(`  applied ${file}`);
  }

  const finalRows = querySqlJson(
    target,
    "SELECT version, name FROM schema_migrations ORDER BY version;",
  );
  console.log(`Done. Applied ${appliedNow} migration(s) this run. Schema versions now present: ${finalRows.map((r) => `${r.version}:${r.name}`).join(", ")}`);
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
