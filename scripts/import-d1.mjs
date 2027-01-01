#!/usr/bin/env node
/**
 * Imports a verified canonical backup (produced by `scripts/backup-neon.mjs`)
 * from OUTSIDE the git repository into Cloudflare D1.
 *
 * Usage:
 *   node scripts/import-d1.mjs --backup-dir "D:\Movox\Backups\indtecexpo\canonical-..." --local
 *   node scripts/import-d1.mjs --backup-dir "..." --env staging --remote
 *   node scripts/import-d1.mjs --backup-dir "..." --env staging --local --replace
 *
 * Guarantees / safety:
 *   - Refuses to run unless every JSONL file's SHA-256 + byte size match
 *     `manifest.json` AND the recomputed canonical SHA-256 summary matches
 *     `manifest.canonicalSha256`.
 *   - SQL literals escape `'` -> `''`, preserve newlines/backslashes/unicode and
 *     `enc:v1:` ciphertexts byte-for-byte, and refuse NUL bytes (`\u0000`).
 *   - Uses inline SQL literals in `--file` scripts (0 bound params), with each
 *     INSERT statement <= 40 KB by default (hard ceiling 95 KB vs D1's 100 KB
 *     max SQL statement size) and <= 10 rows per INSERT.
 *   - Never emits `BEGIN TRANSACTION` / `COMMIT` (D1 forbids explicit transaction
 *     control). Starts each chunk file with `PRAGMA defer_foreign_keys = on;`
 *     per official D1 docs and inserts parents (`admin_users`) before children
 *     (`admin_sessions`) so FK constraints hold at every statement boundary.
 *   - Idempotent `INSERT ... ON CONFLICT (...) DO UPDATE` (restores `updated_at`
 *     too, unlike the app's partial-column write path).
 *   - Temp SQL files (which contain PII) are written outside the repo to the OS
 *     temp dir with restricted ACLs and deleted in `finally`.
 *   - `--replace` (deletes rows not in backup / resets target tables first) is
 *     OFF by default and blocked on `env.production` without `--allow-production`.
 *   - Never prints row values, emails, password hashes or ciphertexts.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  executeSqlFile,
  resolveD1Target,
  restrictDirectoryAcl,
} from "./lib/d1-wrangler.mjs";
import {
  buildImportStatements,
  loadVerifiedBackup,
  packSqlFiles,
} from "./lib/backup-files.mjs";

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
const backupDir = args["backup-dir"] || process.env.INDTEC_BACKUP_DIR;
if (!backupDir) {
  console.error("Usage: node scripts/import-d1.mjs --backup-dir <verified-backup-dir> [--env staging] [--local|--remote] [--replace]");
  process.exit(1);
}

const remote = Boolean(args.remote);
const local = !remote; // local is the safe default
const envName = typeof args.env === "string" ? args.env : null;

if (remote && !envName && !args.database) {
  console.error("Refusing remote import without --env <name> (or explicit --database <name>).");
  process.exit(1);
}
if (remote && envName === "production" && !args["allow-production"]) {
  console.error("Refusing remote production import without --allow-production.");
  process.exit(1);
}
if (args.replace && remote && envName === "production" && !args["allow-production"]) {
  console.error("Refusing --replace on production without --allow-production.");
  process.exit(1);
}

const backup = loadVerifiedBackup(backupDir);
console.log("Backup integrity verified (file SHA-256s and canonical SHA-256 all match manifest.json).");

const { statements, stats } = buildImportStatements(backup, {
  replace: Boolean(args.replace),
  maxRowsPerStatement: args["max-rows"] ? Number(args["max-rows"]) : 10,
  maxStatementBytes: args["max-stmt-bytes"] ? Number(args["max-stmt-bytes"]) : 40_000,
});

const filesContent = packSqlFiles(statements, 3_500_000);

const target = resolveD1Target({
  envName,
  remote,
  local,
  databaseName: args.database,
  configPath: args.config,
  bindingName: args.binding || "DB",
});

console.log(`Import target: ${target.databaseName} (${remote ? "REMOTE" : "local"}${envName ? `, env=${envName}` : ""})`);
console.log(`Rows: records=${stats.rows.records}, admin_users=${stats.rows.admin_users}, admin_sessions=${stats.rows.admin_sessions}`);
console.log(`Statements: ${stats.totalStatements}, longest statement: ${stats.longestStatementBytes} bytes, SQL chunk files: ${filesContent.length}, replace=${Boolean(args.replace)}`);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "indtec-d1-import-"));
restrictDirectoryAcl(tmpDir);

let writtenPaths = [];
try {
  writtenPaths = filesContent.map((content, idx) => {
    const p = path.join(tmpDir, `chunk-${String(idx).padStart(4, "0")}.sql`);
    fs.writeFileSync(p, content, "utf8");
    return p;
  });

  for (let i = 0; i < writtenPaths.length; i++) {
    console.log(`  executing chunk ${i + 1}/${writtenPaths.length} (${Math.round(fs.statSync(writtenPaths[i]).size / 1024)} KB)...`);
    executeSqlFile(target, writtenPaths[i]);
  }
  console.log("Import completed without SQL errors. Run scripts/verify-d1-backup.mjs next to reconcile exact canonical SHA-256 hashes.");
} finally {
  if (!args["keep-files"]) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  } else {
    console.log(`Kept temp SQL files (contain PII — delete manually): ${tmpDir}`);
  }
}
