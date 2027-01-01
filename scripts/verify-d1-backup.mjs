#!/usr/bin/env node
/**
 * Reconciles a Cloudflare D1 database against a verified canonical backup.
 *
 * Proves, without printing any PII, email addresses, password hashes or session
 * tokens:
 *   - exact row counts for `records`, `admin_users`, `admin_sessions`
 *   - exact canonical SHA-256 for every collection, all `records`, all
 *     `admin_users` (includes email + role + password_hash + timestamps) and all
 *     `admin_sessions` (computed by the SAME `canonical-hash.mjs` module that
 *     reproduces `manifest.canonicalSha256`)
 *   - per-row JSON text round-trip in `records.data` (parsed equality)
 *   - foreign-key integrity: 0 orphan `admin_sessions` (LEFT JOIN count always
 *     checked; `PRAGMA foreign_key_check` attempted and reported if supported)
 *   - every role in `admin_users` is in `ADMIN_ROLES` (staff/admin/superadmin)
 *   - the 4 canonical event records exist with exact IDs, slugs, published flags
 *     and start/end dates from `src/data` expectations (checked structurally)
 *   - raw maintenance row (`siteSettings` / `maintenance`) exists and its `data`
 *     TEXT parses as JSON with a boolean `enabled` and string `message` (the
 *     unencrypted format read by `maintenance-edge.ts`)
 *
 * Usage:
 *   node scripts/verify-d1-backup.mjs --backup-dir "D:\\Movox\\Backups\\indtecexpo\\canonical-..." --env staging --local
 *   node scripts/verify-d1-backup.mjs --backup-dir "..." --env staging --remote
 *
 * Options:
 *   --json-out <path>   write full machine-readable report to a JSON file (outside repo recommended)
 */

import fs from "node:fs";
import path from "node:path";
import { loadVerifiedBackup } from "./lib/backup-files.mjs";
import { canonicalJson, summarizeRows } from "./lib/canonical-hash.mjs";
import { querySqlJson, resolveD1Target } from "./lib/d1-wrangler.mjs";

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
const backupDir = args["backup-dir"] || process.env.INDTEC_BACKUP_DIR;
if (!backupDir) {
  console.error("Usage: node scripts/verify-d1-backup.mjs --backup-dir <verified-backup-dir> [--env staging] [--local|--remote]");
  process.exit(1);
}

const remote = Boolean(args.remote);
const envName = typeof args.env === "string" ? args.env : null;
if (remote && !envName && !args.database) {
  console.error("Refusing remote verification without --env <name> (or explicit --database <name>).");
  process.exit(1);
}

const backup = loadVerifiedBackup(backupDir);
const target = resolveD1Target({
  envName,
  remote,
  local: !remote,
  databaseName: args.database,
  configPath: args.config,
  bindingName: args.binding || "DB",
});

console.log(`Reconciling D1 target: ${target.databaseName} (${remote ? "REMOTE" : "local"}${envName ? `, env=${envName}` : ""})`);

const rawRecords = querySqlJson(target, "SELECT collection, id, created_at, updated_at, stage, data FROM records;");
const rawUsers = querySqlJson(target, "SELECT id, email, name, role, password_hash, created_at, updated_at, last_login_at, disabled_at FROM admin_users;");
const rawSessions = querySqlJson(target, "SELECT id, admin_id, created_at, expires_at, revoked_at, user_agent, ip FROM admin_sessions;");

const { summary, recs } = summarizeRows(rawRecords, rawUsers, rawSessions);
const expected = backup.summary;

const collectionSha256Match = canonicalJson(summary.collectionSha256) === canonicalJson(expected.collectionSha256);
const collectionCountsMatch = canonicalJson(summary.collectionCounts) === canonicalJson(expected.collectionCounts);
const allRecordsMatch = summary.allRecordsSha256 === expected.allRecordsSha256;
const adminUsersMatch = summary.adminUsersSha256 === expected.adminUsersSha256;
const adminSessionsMatch = summary.adminSessionsSha256 === expected.adminSessionsSha256;

// Extra explicit field-level checks (booleans only in report)
const expectedUsersById = new Map(backup.users.map((u) => [u.id, u]));
let passwordHashesExactMatch = true;
let emailsExactMatch = true;
let rolesExactMatch = true;
for (const u of rawUsers) {
  const exp = expectedUsersById.get(u.id);
  if (!exp || exp.password_hash !== u.password_hash) passwordHashesExactMatch = false;
  if (!exp || exp.email !== u.email) emailsExactMatch = false;
  if (!exp || exp.role !== u.role) rolesExactMatch = false;
}

// Data text parses cleanly as JSON for every row
let nonJsonDataRows = 0;
for (const r of rawRecords) {
  if (typeof r.data !== "string") { nonJsonDataRows++; continue; }
  try { JSON.parse(r.data); } catch { nonJsonDataRows++; }
}

// Foreign keys & roles
const fkOrphanRows = querySqlJson(target, "SELECT COUNT(*) AS orphans FROM admin_sessions s LEFT JOIN admin_users u ON u.id = s.admin_id WHERE u.id IS NULL;");
const orphanAdminSessions = Number(fkOrphanRows[0]?.orphans ?? -1);

let pragmaForeignKeyCheckSupported = false;
let pragmaForeignKeyViolations = null;
try {
  const fkRows = querySqlJson(target, "PRAGMA foreign_key_check;");
  pragmaForeignKeyCheckSupported = true;
  pragmaForeignKeyViolations = Array.isArray(fkRows) ? fkRows.length : null;
} catch {
  // D1 may restrict certain PRAGMA statements via execute --command; LEFT JOIN check above still proves session->user FK integrity.
}

const roleRows = querySqlJson(target, "SELECT role, COUNT(*) AS n FROM admin_users GROUP BY role;");
const allowedRoles = new Set(["staff", "admin", "superadmin"]);
const invalidRoleRows = roleRows.filter((r) => !allowedRoles.has(String(r.role))).reduce((acc, r) => acc + Number(r.n), 0);

// Schema / index checks
const tableRows = querySqlJson(target, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;");
const indexRows = querySqlJson(target, "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name;");
const tableNames = tableRows.map((r) => String(r.name));
const indexNames = indexRows.map((r) => String(r.name));
const requiredTables = ["records", "admin_users", "admin_sessions"];
const requiredIndexes = [
  "records_collection_created_at_idx",
  "records_collection_slug_idx",
  "admin_sessions_admin_id_idx",
  "admin_sessions_expires_at_idx",
];

// Canonical event flags/dates/slugs & maintenance shape (structural checks — never dump row JSON)
const EXPECTED_EVENTS = [
  { id: "evt-mvcns6h1", slug: "bengaluru", published: false },
  { id: "evt-mvcmkuc5", slug: "coimbatore", published: false },
  { id: "evt-mvcmm1z2", slug: "hosur", published: true },
  { id: "evt-mvf3lgam", slug: "indtecbelgaum", published: false },
];
const eventChecks = EXPECTED_EVENTS.map((exp) => {
  const row = recs.find((r) => r.collection === "events" && r.id === exp.id);
  if (!row) return { id: exp.id, found: false, ok: false };
  const data = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
  return {
    id: exp.id,
    found: true,
    slugMatches: data.slug === exp.slug,
    publishedMatches: data.published === exp.published,
    hasStartAndEndDates: typeof data.startDate === "string" && data.startDate.length > 0 && typeof data.endDate === "string" && data.endDate.length > 0,
    ok: data.slug === exp.slug && data.published === exp.published && typeof data.startDate === "string" && typeof data.endDate === "string",
  };
});

const maintRow = recs.find((r) => r.collection === "siteSettings" && r.id === "maintenance");
let maintenanceRowOk = false;
if (maintRow) {
  try {
    const data = typeof maintRow.data === "string" ? JSON.parse(maintRow.data) : maintRow.data;
    maintenanceRowOk =
      data && typeof data === "object" &&
      typeof data.enabled === "boolean" &&
      typeof data.message === "string" &&
      !String(data.message).startsWith("enc:v1:");
  } catch { maintenanceRowOk = false; }
}

const checks = {
  countsExactMatch:
    summary.totalRecords === expected.totalRecords &&
    summary.totalAdminUsers === expected.totalAdminUsers &&
    summary.totalAdminSessions === expected.totalAdminSessions,
  collectionCountsMatch,
  collectionSha256Match,
  allRecordsSha256Match: allRecordsMatch,
  adminUsersSha256Match: adminUsersMatch,
  adminSessionsSha256Match: adminSessionsMatch,
  passwordHashesExactMatch,
  emailsExactMatch,
  rolesExactMatch,
  nonJsonDataRows,
  orphanAdminSessions,
  pragmaForeignKeyCheckSupported,
  pragmaForeignKeyViolations,
  invalidRoleRows,
  coercedRolesInBackup: backup.coercedRoles,
  requiredTablesPresent: requiredTables.every((t) => tableNames.includes(t)),
  requiredIndexesPresent: requiredIndexes.every((i) => indexNames.includes(i)),
  allCanonicalEventsExact: eventChecks.every((e) => e.ok),
  eventChecks,
  maintenanceRowPresentAndUnencrypted: maintenanceRowOk,
  tablesPresent: tableNames,
  customIndexesPresent: indexNames,
};

const allPassed =
  checks.countsExactMatch &&
  collectionCountsMatch &&
  collectionSha256Match &&
  allRecordsMatch &&
  adminUsersMatch &&
  adminSessionsMatch &&
  passwordHashesExactMatch &&
  emailsExactMatch &&
  rolesExactMatch &&
  nonJsonDataRows === 0 &&
  orphanAdminSessions === 0 &&
  (pragmaForeignKeyViolations === null || pragmaForeignKeyViolations === 0) &&
  invalidRoleRows === 0 &&
  checks.requiredTablesPresent &&
  checks.requiredIndexesPresent &&
  checks.allCanonicalEventsExact &&
  maintenanceRowOk;

const report = {
  verifiedAt: new Date().toISOString(),
  target: { databaseName: target.databaseName, databaseId: target.databaseId, env: envName, remote },
  backupDir: path.resolve(backupDir),
  counts: {
    expected: {
      records: expected.totalRecords,
      admin_users: expected.totalAdminUsers,
      admin_sessions: expected.totalAdminSessions,
    },
    actual: {
      records: summary.totalRecords,
      admin_users: summary.totalAdminUsers,
      admin_sessions: summary.totalAdminSessions,
    },
  },
  canonicalSha256Actual: summary,
  checks,
  allPassed,
};

if (args["json-out"]) {
  const out = path.resolve(String(args["json-out"]));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8");
}

console.log(`Counts actual: records=${report.counts.actual.records}, admin_users=${report.counts.actual.admin_users}, admin_sessions=${report.counts.actual.admin_sessions}`);
console.log(`Expected:      records=${report.counts.expected.records}, admin_users=${report.counts.expected.admin_users}, admin_sessions=${report.counts.expected.admin_sessions}`);
const failedChecks = Object.entries(checks)
  .filter(([k, v]) => {
    if (k === "eventChecks" || k === "tablesPresent" || k === "customIndexesPresent") return false;
    if (typeof v === "boolean") return !v;
    if (typeof v === "number" && (k === "nonJsonDataRows" || k === "orphanAdminSessions" || k === "invalidRoleRows")) return v !== 0;
    if (k === "pragmaForeignKeyViolations" && v !== null) return v !== 0;
    return false;
  })
  .map(([k]) => k);

console.log(allPassed ? "ALL D1 RECONCILIATION CHECKS PASSED (exact canonical SHA-256 match)." : `FAILED CHECKS: ${failedChecks.join(", ")}`);
if (!allPassed) process.exit(1);
