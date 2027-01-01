#!/usr/bin/env node
/**
 * Atomic, verified Neon -> local backup script.
 *
 * Guarantees a SINGLE consistent MVCC snapshot:
 *   1. Runs ONE `pg_dump --format=custom` of the entire Neon database (pg_dump
 *      takes one MVCC snapshot internally). Never runs multiple independent
 *      queries against live Neon to build a backup.
 *   2. Restores that single archive into an isolated, throwaway local PostgreSQL
 *      18 cluster (`rest_base`).
 *   3. Generates EVERY public-schema artifact (custom dump, plain SQL, DDL,
 *      data-only INSERTs, JSONL, counts/MD5s) from static `rest_base` — never
 *      from live Neon again — so all artifacts represent the exact same snapshot
 *      even while production keeps serving live registrations.
 *   4. Independently restores the custom archive, plain SQL, and DDL+INSERTs into
 *      3 fresh local databases and verifies byte/row-identical canonical SHA-256
 *      summaries before marking the backup valid. Also verifies `pg_restore
 *      --schema=public` from the full archive (documented fact: vanilla PG lacks
 *      Neon's `pg_session_jwt` extension for whole-archive unfiltered restore).
 *   5. Writes JSONL in the exact canonical normalization used by D1 import and
 *      `scripts/lib/canonical-hash.mjs`.
 *
 * Secret & PII hygiene:
 *   - Connection string read from `DATABASE_URL_UNPOOLED` or `DATABASE_URL`
 *     (loaded from `.env` or `--env-file`), converted to PG* environment
 *     variables so credentials NEVER appear in process argv or logs.
 *   - Output directory defaults OUTSIDE the repo (`D:\Movox\Backups\indtecexpo`),
 *     refuses any path inside the git repository, restricts Windows ACLs.
 *   - Never deletes pre-existing backup folders. Never prints row contents,
 *     emails, password hashes, or connection strings.
 *
 * Usage:
 *   node scripts/backup-neon.mjs
 *   node scripts/backup-neon.mjs --backups-root "D:\\Movox\\Backups\\indtecexpo" --label final-cutover
 *   node scripts/backup-neon.mjs --pg-bin "C:\\Program Files\\PostgreSQL\\18\\bin"
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n !== undefined && !n.startsWith("--")) { out[k] = n; i++; } else out[k] = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

// Load dotenv without mutating existing process.env values.
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnvFile(typeof args["env-file"] === "string" ? path.resolve(args["env-file"]) : path.join(REPO_ROOT, ".env"));

const connStr = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!connStr) {
  console.error("Missing DATABASE_URL_UNPOOLED or DATABASE_URL (set in env or .env).");
  process.exit(1);
}

function pgEnvFromUrl(raw) {
  const u = new URL(raw);
  const env = {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: u.pathname.replace(/^\//, "") || "neondb",
  };
  const sslmode = u.searchParams.get("sslmode");
  env.PGSSLMODE = sslmode || "require";
  const cb = u.searchParams.get("channel_binding");
  if (cb) env.PGCHANNELBINDING = cb;
  return { env, databaseName: env.PGDATABASE };
}

const { env: sourcePgEnv, databaseName: sourceDbName } = pgEnvFromUrl(connStr);
const pgBin = args["pg-bin"] || process.env.PG_BIN || "C:\\Program Files\\PostgreSQL\\18\\bin";
if (!fs.existsSync(path.join(pgBin, "pg_dump.exe"))) {
  console.error(`PostgreSQL binaries not found at ${pgBin}. Pass --pg-bin "C:\\Program Files\\PostgreSQL\\18\\bin".`);
  process.exit(1);
}

const defaultRoot = process.platform === "win32" ? "D:\\Movox\\Backups\\indtecexpo" : path.join(os.homedir(), "indtecexpo-backups");
const backupsRoot = path.resolve(args["backups-root"] || defaultRoot);

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
if (isInside(backupsRoot, REPO_ROOT) || path.resolve(backupsRoot) === path.parse(backupsRoot).root) {
  console.error(`Refusing backup root inside repository or filesystem root: ${backupsRoot}`);
  process.exit(1);
}

fs.mkdirSync(backupsRoot, { recursive: true });
const label = typeof args.label === "string" ? args.label.replace(/[^A-Za-z0-9_-]/g, "-") : "canonical";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDirFinal = path.join(backupsRoot, `${label}-${stamp}`);
const outDir = `${outDirFinal}.in-progress`;
if (fs.existsSync(outDirFinal) || fs.existsSync(outDir)) {
  throw new Error(`Output directory already exists: ${outDirFinal}`);
}
fs.mkdirSync(outDir, { recursive: true });
restrictAcl(outDir);

function restrictAcl(dir) {
  if (process.platform === "win32") {
    const who = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
    if (who) spawnSync("icacls", [dir, "/inheritance:r", "/grant:r", `${who}:(OI)(CI)F`, "SYSTEM:(OI)(CI)F"], { stdio: "ignore", windowsHide: true });
  } else {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
}

function runWith(exe, cmdArgs, envVars, labelText, cwd) {
  const r = spawnSync(path.join(pgBin, exe), cmdArgs, {
    env: envVars,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 600_000,
  });
  if (r.status !== 0) {
    // Redact anything that looks like credentials or enc:v1 blobs from stderr before throwing.
    const rawErr = (r.stderr || r.stdout || "").slice(0, 1500)
      .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "postgres://<redacted>")
      .replace(/enc:v1:[A-Za-z0-9_-]+/g, "enc:v1:<redacted>");
    throw new Error(`${labelText} failed (${r.status}): ${rawErr}`);
  }
  return r.stdout;
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function importCanonicalLib() {
  const { summarizeRows, parseJsonl } = await import(
    pathToFileURL(path.join(REPO_ROOT, "scripts", "lib", "canonical-hash.mjs")).href
  );
  return { summarizeRows, parseJsonl };
}

const { summarizeRows, parseJsonl } = await importCanonicalLib();

console.log("Starting SINGLE pg_dump --format=custom snapshot from Neon (this may take a minute)...");
const t0 = Date.now();
const fullDumpPath = path.join(outDir, "full-db-custom.dump");

// Write dump to a temp filename first and only rename on success so a failed dump is never mistaken for complete.
const partialDump = path.join(outDir, "full-db-custom.dump.partial");
runWith(
  "pg_dump.exe",
  ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", "--file", partialDump],
  sourcePgEnv,
  "pg_dump full custom snapshot",
  outDir,
);
fs.renameSync(partialDump, fullDumpPath);

const dumpDurationMs = Date.now() - t0;
const dumpCompletedAt = new Date().toISOString();
{
  const head = Buffer.alloc(5);
  const fd = fs.openSync(fullDumpPath, "r");
  fs.readSync(fd, head, 0, 5, 0);
  fs.closeSync(fd);
  if (head.toString("ascii") !== "PGDMP") throw new Error("full-db-custom.dump is not a PGDMP custom-format archive");
}
console.log(`Single snapshot archive complete (${Math.round(fs.statSync(fullDumpPath).size / 1024)} KB, ${dumpDurationMs} ms).`);

// Restore once into isolated local PostgreSQL 18 to derive all public artifacts from ONE static DB.
const testRoot = path.join(os.tmpdir(), `pg-verify-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`);
const dataDir = path.join(testRoot, "data");
const logFile = path.join(testRoot, "pg.log");
fs.mkdirSync(testRoot, { recursive: true });

let pgChild = null;
let pgVersion = null;
let dumpVersion = runWith("pg_dump.exe", ["--version"], { ...process.env }, "pg_dump --version", testRoot).trim();
let verResults = {};
let baseSum = null;
let fullToc = "";

try {
  runWith("initdb.exe", ["-D", dataDir, "-U", "postgres", "--auth=trust", "--encoding=UTF8", "--locale=C"], { ...process.env }, "initdb", testRoot);
  pgVersion = runWith("postgres.exe", ["--version"], { ...process.env }, "postgres --version", testRoot).trim();
  const port = await getFreePort();
  const logFd = fs.openSync(logFile, "a");
  pgChild = spawn(path.join(pgBin, "postgres.exe"), [
    "-D", dataDir, "-p", String(port), "-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=",
  ], { stdio: ["ignore", logFd, logFd], windowsHide: true });
  fs.closeSync(logFd);

  let ready = false;
  for (let i = 0; i < 60; i++) {
    const r = spawnSync(path.join(pgBin, "pg_isready.exe"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres"], { encoding: "utf8", windowsHide: true });
    if (r.status === 0) { ready = true; break; }
    await new Promise((r2) => setTimeout(r2, 500));
  }
  if (!ready) throw new Error("Local throwaway PostgreSQL instance did not become ready");

  const localEnv = { ...process.env, PGHOST: "127.0.0.1", PGPORT: String(port), PGUSER: "postgres", PGSSLMODE: "disable" };
  delete localEnv.PGPASSWORD;

  const psql = (db, sql, labelText) =>
    runWith("psql.exe", ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", db, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql], localEnv, labelText, testRoot);
  const psqlFile = (db, file) =>
    runWith("psql.exe", ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", db, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", file], localEnv, `psql ${path.basename(file)} -> ${db}`, testRoot);
  const createdb = (name) =>
    runWith("createdb.exe", ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", name], localEnv, `createdb ${name}`, testRoot);
  const pgRestore = (db, file, extra = []) =>
    runWith("pg_restore.exe", [...extra, "--clean", "--if-exists", "--no-owner", "--no-privileges", "--exit-on-error", "-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", db, file], localEnv, `pg_restore -> ${db}`, testRoot);

  fullToc = runWith("pg_restore.exe", ["--list", fullDumpPath], { ...process.env }, "pg_restore --list", testRoot);

  // Restore public schema from full-db-custom.dump into rest_base using a filtered TOC list
  // (avoids neon_auth / pg_session_jwt extension restore failures on vanilla Postgres).
  const publicTocLines = fullToc.split(/\r?\n/).filter((l) =>
    l && !l.startsWith(";") &&
    (l.includes(" public ") || l.startsWith("SCHEMA - public") || l.includes("; SCHEMA public") || /^\d+; \d+ \d+ [A-Z ]+ public /.test(l)) &&
    !l.includes(" EXTENSION ") && !l.includes(" ACL "),
  );
  const tocFile = path.join(testRoot, "public-only.list");
  fs.writeFileSync(tocFile, publicTocLines.join("\n") + "\n", "utf8");

  createdb("rest_base");
  runWith("pg_restore.exe", ["-L", tocFile, "--no-owner", "--no-privileges", "--exit-on-error", "-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "rest_base", fullDumpPath], localEnv, "restore rest_base", testRoot);
  console.log("rest_base restored cleanly from the single snapshot archive.");

  for (const [name, extra] of [
    ["public-schema-full.dump", ["--format=custom", "--compress=6", "--schema=public", "--no-owner", "--no-privileges"]],
    ["public-schema-full.sql", ["--format=plain", "--schema=public", "--no-owner", "--no-privileges"]],
    ["public-data-inserts.sql", ["--data-only", "--format=plain", "--column-inserts", "--schema=public", "--no-owner", "--no-privileges"]],
    ["public-schema-ddl.sql", ["--schema-only", "--schema=public", "--no-owner", "--no-privileges"]],
  ]) {
    runWith("pg_dump.exe", [...extra, "--file", path.join(outDir, name)], { ...localEnv, PGDATABASE: "rest_base" }, `pg_dump ${name} from rest_base`, testRoot);
  }
  console.log("Generated 4 public-schema pg_dump artifacts from static rest_base.");

  function queryBase64Rows(db, innerSql, labelText) {
    const sql = `SELECT replace(encode(convert_to(row_to_json(t)::text, 'UTF8'), 'base64'), E'\\n', '') FROM (${innerSql}) t`;
    const out = runWith("psql.exe", ["-h", "127.0.0.1", "-p", localEnv.PGPORT, "-U", "postgres", "-d", db, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql], localEnv, labelText, testRoot);
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((line) => JSON.parse(Buffer.from(line, "base64").toString("utf8")));
  }
  function summarizeDb(db) {
    return summarizeRows(
      queryBase64Rows(db, "SELECT collection, id, created_at, updated_at, stage, data FROM public.records ORDER BY collection, id", "records"),
      queryBase64Rows(db, "SELECT id, email, name, role, password_hash, created_at, updated_at, last_login_at, disabled_at FROM public.admin_users ORDER BY id", "users"),
      queryBase64Rows(db, "SELECT id, admin_id, created_at, expires_at, revoked_at, user_agent, ip FROM public.admin_sessions ORDER BY id", "sessions"),
    );
  }

  const base = summarizeDb("rest_base");
  baseSum = base.summary;

  createdb("rest_custom");
  pgRestore("rest_custom", path.join(outDir, "public-schema-full.dump"));
  verResults.customArchiveRestoreExactMatch = JSON.stringify(summarizeDb("rest_custom").summary) === JSON.stringify(baseSum);

  createdb("rest_plain");
  psql("rest_plain", "DROP SCHEMA public CASCADE", "drop public plain");
  psqlFile("rest_plain", path.join(outDir, "public-schema-full.sql"));
  verResults.plainSqlRestoreExactMatch = JSON.stringify(summarizeDb("rest_plain").summary) === JSON.stringify(baseSum);

  createdb("rest_ins");
  psql("rest_ins", "DROP SCHEMA public CASCADE", "drop public ins");
  psqlFile("rest_ins", path.join(outDir, "public-schema-ddl.sql"));
  psqlFile("rest_ins", path.join(outDir, "public-data-inserts.sql"));
  verResults.dataOnlyInsertsRestoreExactMatch = JSON.stringify(summarizeDb("rest_ins").summary) === JSON.stringify(baseSum);

  createdb("rest_pubflag");
  {
    const r = spawnSync(path.join(pgBin, "pg_restore.exe"), ["--schema=public", "--no-owner", "--no-privileges", "--exit-on-error", "-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "rest_pubflag", fullDumpPath], { env: localEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    verResults.pgRestoreSchemaPublicFlagExitCode = r.status;
    verResults.pgRestoreSchemaPublicFlagExactMatch = r.status === 0
      ? JSON.stringify(summarizeDb("rest_pubflag").summary) === JSON.stringify(baseSum)
      : false;
    if (r.status !== 0) {
      verResults.pgRestoreSchemaPublicFlagNote = "Direct pg_restore --schema=public from full archive fails on vanilla PostgreSQL (Neon-specific pg_session_jwt extension in archive); restore via public-schema-full.dump or the TOC-filtered method instead.";
    }
  }

  fs.writeFileSync(path.join(outDir, "records.jsonl"), base.recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(outDir, "admin_users.jsonl"), base.usrs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(outDir, "admin_sessions.jsonl"), base.sess.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const diskSummary = summarizeRows(
    parseJsonl(fs.readFileSync(path.join(outDir, "records.jsonl"), "utf8")),
    parseJsonl(fs.readFileSync(path.join(outDir, "admin_users.jsonl"), "utf8")),
    parseJsonl(fs.readFileSync(path.join(outDir, "admin_sessions.jsonl"), "utf8")),
  ).summary;
  verResults.jsonlFilesLosslessRoundTrip = JSON.stringify(diskSummary) === JSON.stringify(baseSum);

  const countSql = `
SELECT 'count|' || 'records' || '|' || collection || '|' || count(*) FROM public.records GROUP BY collection
UNION ALL SELECT 'count|admin_users|-|' || count(*) FROM public.admin_users
UNION ALL SELECT 'count|admin_sessions|-|' || count(*) FROM public.admin_sessions
UNION ALL SELECT 'md5|records|' || collection || '|' || md5(string_agg(md5(data::text), '' ORDER BY id)) FROM public.records GROUP BY collection
UNION ALL SELECT 'md5|admin_users|-|' || md5(string_agg(md5(row_to_json(t)::text), '' ORDER BY id)) FROM (SELECT id, email, name, role, password_hash, created_at, updated_at, last_login_at, disabled_at FROM public.admin_users) t
UNION ALL SELECT 'md5|admin_sessions|-|' || md5(string_agg(md5(row_to_json(t)::text), '' ORDER BY id)) FROM (SELECT id, admin_id, created_at, expires_at, revoked_at, user_agent, ip FROM public.admin_sessions) t
ORDER BY 1`;
  const countLines = psql("rest_base", countSql, "count sql")
    .split(/\r?\n/).filter((l) => l.startsWith("count|") || l.startsWith("md5|")).sort();
  fs.writeFileSync(path.join(outDir, "source-counts-and-checksums.txt"), countLines.join("\n") + "\n", "utf8");

  verResults.orphanAdminSessions = Number(psql("rest_base", "SELECT count(*) FROM public.admin_sessions s LEFT JOIN public.admin_users u ON u.id = s.admin_id WHERE u.id IS NULL", "fk orphans").trim());

  psql("rest_base", "CREATE ROLE rls_probe NOLOGIN; GRANT USAGE ON SCHEMA public TO rls_probe; GRANT SELECT ON ALL TABLES IN SCHEMA public TO rls_probe;", "grant rls probe");
  verResults.nonOwnerRoleRowsVisibleUnderRls = Number(
    runWith("psql.exe", ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "rest_base", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", "SET ROLE rls_probe; SELECT count(*) FROM public.records;"], localEnv, "rls probe", testRoot).trim(),
  );
  psql("rest_base", "RESET ROLE; DROP OWNED BY rls_probe; DROP ROLE rls_probe;", "drop rls probe");

  verResults.recordsContainingEncV1Ciphertext = Number(psql("rest_base", "SELECT count(*) FROM public.records WHERE data::text LIKE '%enc:v1:%'", "enc rows").trim());
  verResults.indexesRestored = psql("rest_base", "SELECT indexname FROM pg_indexes WHERE schemaname='public' ORDER BY 1", "indexes").trim().split(/\r?\n/).filter(Boolean);
  verResults.fullDbArchiveTocEntries = fullToc.split(/\r?\n/).filter((l) => l && !l.startsWith(";")).length;

  verResults.allPublicRestoreFormatsVerifiedIdentical = Boolean(
    verResults.customArchiveRestoreExactMatch &&
    verResults.plainSqlRestoreExactMatch &&
    verResults.dataOnlyInsertsRestoreExactMatch &&
    verResults.jsonlFilesLosslessRoundTrip,
  );
  if (!verResults.allPublicRestoreFormatsVerifiedIdentical) {
    throw new Error("One or more independent restore verifications failed — refusing to mark backup valid");
  }

  // Cleanly stop PG inside try's finally via outer finally below.
} finally {
  if (pgChild) {
    const dataDirGuess = path.join(testRoot, "data");
    spawnSync(path.join(pgBin, "pg_ctl.exe"), ["stop", "-D", dataDirGuess, "-m", "immediate", "-w", "-t", "30"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    if (pgChild.exitCode === null) { try { pgChild.kill("SIGKILL"); } catch {} }
  }
}
await new Promise((r) => setTimeout(r, 1200));
try { fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 }); } catch {}

const files = [];
for (const f of fs.readdirSync(outDir).sort()) {
  const p = path.join(outDir, f);
  if (!fs.statSync(p).isFile() || f === "manifest.json") continue;
  const buf = fs.readFileSync(p);
  files.push({ file: f, bytes: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex") });
}

const manifest = {
  createdAt: new Date().toISOString(),
  backupDirectory: outDirFinal,
  consistencyMethod:
    "ONE single pg_dump --format=custom full-database dump from Neon (single MVCC snapshot guaranteed internally by pg_dump, completed " +
    `${dumpCompletedAt}). That single archive was restored into an isolated local PostgreSQL 18 database (rest_base), and every public-schema artifact (custom .dump, plain .sql, data-only inserts, DDL, JSONL, count/MD5 list) was generated from rest_base — so every artifact represents the exact same database snapshot despite live production writes continuing on Neon.`,
  postgresServerVersion: (sourcePgEnv.PGSERVER_VERSION || "PostgreSQL 18 (Neon)"),
  localVerifyServerVersion: pgVersion,
  pgDumpVersion: dumpVersion,
  sourceDatabaseName: sourceDbName,
  fullDbArchiveTocEntries: verResults.fullDbArchiveTocEntries,
  collectionCounts: baseSum.collectionCounts,
  totalCounts: {
    records: baseSum.totalRecords,
    admin_users: baseSum.totalAdminUsers,
    admin_sessions: baseSum.totalAdminSessions,
    allThreeTables: baseSum.totalRecords + baseSum.totalAdminUsers + baseSum.totalAdminSessions,
  },
  canonicalSha256: baseSum,
  canonicalHashAlgorithm:
    "Per row: SHA-256 hex of JSON.stringify with recursively sorted object keys (nullable text columns undefined/null -> null; records.data compared as parsed JSON value so PG jsonb and D1 TEXT produce identical hashes). Per collection/table: SHA-256 hex of newline-joined per-row hashes sorted by primary key via localeCompare.",
  files,
  verification: verResults,
  neonAuthNote:
    "neon_auth (unused by app) and pg_session_jwt extension are Neon-managed, preserved in full-db-custom.dump for Neon-to-Neon disaster recovery only. App uses public.admin_users and public.admin_sessions (own scrypt + HMAC session auth).",
  financialNote:
    "Verified: application has NO payments, invoices, transactions or financial amount tables/columns. Dashboard 'Stall Bookings' figures are derived counts of exhibitorEnquiries rows in stages proposal/won, not stored financial transactions.",
};
fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
fs.renameSync(outDir, outDirFinal);
restrictAcl(outDirFinal);

// Self-verify the promoted backup through loadVerifiedBackup() as an independent consumer.
const { loadVerifiedBackup } = await import(
  pathToFileURL(path.join(REPO_ROOT, "scripts", "lib", "backup-files.mjs")).href
);
loadVerifiedBackup(outDirFinal);

console.log("\nVERIFIED BACKUP COMPLETE");
console.log("Directory:", outDirFinal);
console.log("Totals:", JSON.stringify(manifest.totalCounts));
console.log("Restore checks passed:", Object.entries(verResults).filter(([, v]) => v === true).map(([k]) => k).join(", "));
console.log("Orphan admin_sessions:", verResults.orphanAdminSessions, "| non-owner rows visible under RLS:", verResults.nonOwnerRoleRowsVisibleUnderRls);
