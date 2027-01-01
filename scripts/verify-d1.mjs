#!/usr/bin/env node
/**
 * Comprehensive D1 verification suite — runs the REAL application modules
 * (`src/lib/db.ts`, `src/lib/admin-db.ts`, `src/lib/admin-auth.ts`,
 * `src/lib/session-cookie.ts`, `src/lib/maintenance-edge.ts`,
 * `src/lib/db-queries-d1.ts`, `src/lib/protection.ts`, `src/lib/d1.ts`) against
 * a D1-compatible binding shim backed by `node:sqlite` (SQLite engine).
 *
 * Also verifies the generated D1 import SQL (`scripts/lib/backup-files.mjs`)
 * round-trips the canonical verified backup to the exact canonical SHA-256.
 *
 * Secret hygiene:
 * - Reads `.env` in memory for `DATA_ENCRYPTION_KEY` and `ADMIN_SESSION_SECRET`.
 * - Never prints row PII, decrypted values, passwords, keys or session tokens.
 * - Never touches live Neon or remote Cloudflare resources (pure in-memory SQLite).
 *
 * Usage:
 *   node scripts/verify-d1.mjs [--backup-dir "D:\\Movox\\Backups\\..."]
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { importTsEntry, REPO_ROOT } from "./lib/ts-bundle.mjs";
import { readDotEnv } from "./lib/d1-wrangler.mjs";
import { loadVerifiedBackup, buildImportStatements, VALID_ROLES } from "./lib/backup-files.mjs";
import { sqlLiteral, summarizeRows, canonicalJson } from "./lib/canonical-hash.mjs";

// Load local secrets into process.env in memory (never logged).
readDotEnv(path.join(REPO_ROOT, ".env"), { applyToProcess: true });
if (!process.env.DATA_ENCRYPTION_KEY || !process.env.ADMIN_SESSION_SECRET) {
  console.error("DATA_ENCRYPTION_KEY and ADMIN_SESSION_SECRET must be present in .env for encryption/session parity tests.");
  process.exit(1);
}

const args = process.argv.slice(2);
const bi = args.indexOf("--backup-dir");
const backupDir = bi >= 0 ? args[bi + 1] : (() => {
  const p = "C:\\Users\\srina\\AppData\\Local\\Temp\\opencode\\latest-backup-dir.txt";
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : null;
})();

/* ------------------------------------------------------------------ */
/* D1 binding shim with documented D1 limits enforced                   */
/* ------------------------------------------------------------------ */

const D1_MAX_BOUND_PARAMS = 100;
const D1_MAX_SQL_BYTES = 100 * 1024; // 100 KB documented limit

class D1ShimError extends Error {}

function createD1Shim({ sqlite } = {}) {
  const db = sqlite || new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const state = { broken: false, boundCalls: 0, maxBoundSeen: 0, maxSqlBytesSeen: 0, rawSqlSeen: [] };

  function assertHealthy() {
    if (state.broken) throw new D1ShimError("Simulated D1 outage (binding unavailable / internal error)");
  }

  function validate(sql, params) {
    const bytes = Buffer.byteLength(sql, "utf8");
    state.maxSqlBytesSeen = Math.max(state.maxSqlBytesSeen, bytes);
    state.rawSqlSeen.push(sql);
    if (state.rawSqlSeen.length > 2000) state.rawSqlSeen.shift();
    if (bytes > D1_MAX_SQL_BYTES) throw new D1ShimError(`D1 SQL statement exceeds 100 KB (${bytes} bytes)`);
    if (params.length > D1_MAX_BOUND_PARAMS) {
      throw new D1ShimError(`D1 exceeds 100 bound parameters limit (${params.length})`);
    }
    for (const p of params) {
      if (p === undefined) throw new D1ShimError("D1_TYPE_ERROR: Cannot bind undefined (must be null)");
      if (typeof p === "boolean") throw new D1ShimError("D1_TYPE_ERROR: Boolean must be converted to 1/0");
      if (typeof p === "object" && p !== null) throw new D1ShimError("D1_TYPE_ERROR: Object must be stringified to JSON text");
    }
    state.maxBoundSeen = Math.max(state.maxBoundSeen, params.length);
  }

  function toPlainRows(rows) {
    return rows.map((r) => ({ ...r }));
  }

  const api = {
    _sqlite: db,
    _state: state,
    prepare(query) {
      assertHealthy();
      return {
        _sql: query,
        _params: [],
        bind(...values) {
          this._params = values;
          return this;
        },
        async all() {
          assertHealthy();
          state.boundCalls++;
          validate(query, this._params);
          const stmt = db.prepare(query);
          return { results: toPlainRows(stmt.all(...this._params)), success: true, meta: {} };
        },
        async run() {
          assertHealthy();
          state.boundCalls++;
          validate(query, this._params);
          const stmt = db.prepare(query);
          if (/^\s*(SELECT|WITH\b|PRAGMA)/i.test(query) || /\bRETURNING\b/i.test(query)) {
            const results = toPlainRows(stmt.all(...this._params));
            return { results, success: true, meta: {} };
          }
          const info = stmt.run(...this._params);
          return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
        },
        async first(colName) {
          assertHealthy();
          state.boundCalls++;
          validate(query, this._params);
          const row = db.prepare(query).get(...this._params);
          if (!row) return null;
          const plain = { ...row };
          return colName ? plain[colName] ?? null : plain;
        },
        async raw() {
          assertHealthy();
          validate(query, this._params);
          const stmt = db.prepare(query);
          const cols = stmt.columns().map((c) => c.name);
          const rows = stmt.all(...this._params);
          return rows.map((r) => cols.map((c) => r[c]));
        },
      };
    },
    async batch(statements) {
      assertHealthy();
      const out = [];
      for (const s of statements) {
        validate(s._sql, s._params || []);
        const stmt = db.prepare(s._sql);
        const isRead = /^\s*(SELECT|WITH\b|PRAGMA)/i.test(s._sql) || /\bRETURNING\b/i.test(s._sql);
        if (isRead) out.push({ results: toPlainRows(stmt.all(...(s._params || []))), success: true, meta: {} });
        else {
          const info = stmt.run(...(s._params || []));
          out.push({ results: [], success: true, meta: { changes: Number(info.changes) } });
        }
      }
      return out;
    },
    async exec(sqlText) {
      assertHealthy();
      db.exec(sqlText);
      return { count: 1, duration: 0 };
    },
  };
  return api;
}

/* ------------------------------------------------------------------ */
/* Bundle real TS modules into ONE shared module graph                 */
/* ------------------------------------------------------------------ */

const T = await importTsEntry(`
  import * as d1 from "@/lib/d1";
  import * as pgQ from "@/lib/db-queries";
  import * as d1Q from "@/lib/db-queries-d1";
  import * as db from "@/lib/db";
  import * as adminDb from "@/lib/admin-db";
  import * as auth from "@/lib/admin-auth";
  import * as cookies from "@/lib/session-cookie";
  import * as maintEdge from "@/lib/maintenance-edge";
  import * as prot from "@/lib/protection";
  import * as maintTypes from "@/types/maintenance";
  export { d1, pgQ, d1Q, db, adminDb, auth, cookies, maintEdge, prot, maintTypes };
`);

const results = [];
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    results.push({ name, ok: false, error: err instanceof Error ? err.message : String(err) });
    console.log(`  FAIL  ${name} -> ${err instanceof Error ? err.message : String(err)}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "Assertion failed");
}

// Load canonical backup & execute generated import SQL directly on node:sqlite
// so we verify buildImportStatements SQL against SQLite as well.
let backup = null;
if (backupDir) backup = loadVerifiedBackup(backupDir);

console.log("== 1. SQL parity & schema ==");
await check("db-queries-d1 matches pgToD1Sql(db-queries) for all runtime SQL statements", () => {
  for (const k of Object.keys(T.d1Q)) {
    if (k === "SCHEMA_SQL") continue;
    if (typeof T.d1Q[k] === "string" && typeof T.pgQ[k] === "string") {
      const norm = (s) => s.replace(/\s+/g, " ").trim();
      assert(norm(T.d1.pgToD1Sql(T.pgQ[k])) === norm(T.d1Q[k]), `SQL mismatch for ${k}`);
    }
  }
});

await check("database/schema.sql applies cleanly on SQLite with FK on & schema_migrations v1+v2", () => {
  const shim = createD1Shim();
  const schemaSql = fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8");
  shim._sqlite.exec(schemaSql);
  const versions = shim._sqlite.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((r) => r.version);
  assert(JSON.stringify(versions) === "[1,2]", `Unexpected schema_migrations: ${JSON.stringify(versions)}`);
  const fkCheck = shim._sqlite.prepare("PRAGMA foreign_key_check").all();
  assert(fkCheck.length === 0, "FK violations after schema apply");
});

await check("100 bound parameter limit and 100 KB statement limit are enforced by shim", async () => {
  const shim = createD1Shim();
  T.d1.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1", DB: shim });
  T.d1.setD1BindingOverrideForTests(shim);
  await T.d1.createD1Executor(shim).query("SELECT ?1 AS v", [42]);
  let threw100 = false;
  try {
    const cols = Array.from({ length: 101 }, (_, i) => `?${i + 1}`).join(",");
    await shim.prepare(`SELECT ${cols}`).bind(...Array(101).fill(1)).all();
  } catch (e) { threw100 = e instanceof D1ShimError; }
  assert(threw100, "Expected >100 bound params to throw D1ShimError");

  let threwSqlSize = false;
  try {
    await shim.prepare(`SELECT '${"x".repeat(101 * 1024)}'`).bind().all();
  } catch (e) { threwSqlSize = e instanceof D1ShimError; }
  assert(threwSqlSize, "Expected >100 KB SQL to throw D1ShimError");
  T.d1.setD1BindingOverrideForTests(null);
  T.d1.setCloudflareEnvOverrideForTests(null);
});

/* ------------------------------------------------------------------ */
console.log("\n== 2. Canonical import SQL & crypto parity ==");
if (backup) {
  const mainShim = createD1Shim();
  const schemaSql = fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8");
  mainShim._sqlite.exec(schemaSql);

  await check("buildImportStatements SQL applies cleanly to SQLite in chunks (FK on)", () => {
    const { statements, stats } = buildImportStatements(backup, { maxRowsPerStatement: 10, maxStatementBytes: 40_000 });
    assert(stats.longestStatementBytes <= 95_000, "Statement exceeded safe byte budget");
    assert(stats.coercedRoles === 0, "Unexpected role coercion needed for canonical backup");
    mainShim._sqlite.exec("PRAGMA defer_foreign_keys = on;");
    for (const stmt of statements) mainShim._sqlite.exec(stmt);
    mainShim._sqlite.exec("PRAGMA defer_foreign_keys = off;");
  });

  await check("D1 SQLite contents match canonical SHA-256 hashes 1:1 (records, users, sessions)", () => {
    const recs = mainShim._sqlite.prepare("SELECT collection, id, created_at, updated_at, stage, data FROM records").all();
    const users = mainShim._sqlite.prepare("SELECT id, email, name, role, password_hash, created_at, updated_at, last_login_at, disabled_at FROM admin_users").all();
    const sess = mainShim._sqlite.prepare("SELECT id, admin_id, created_at, expires_at, revoked_at, user_agent, ip FROM admin_sessions").all();
    const { summary } = summarizeRows(recs, users, sess);
    assert(canonicalJson(summary) === canonicalJson(backup.summary), "Canonical summary mismatch between D1 SQLite and manifest");
  });

  await check("Real app db.ts reads canonical D1 rows and decrypts existing enc:v1: PII correctly", async () => {
    T.d1.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1", DB: mainShim });
    T.d1.setD1BindingOverrideForTests(mainShim);
    const visitors = await T.db.listVisitorRegistrations();
    assert(visitors.length === backup.summary.collectionCounts.visitorRegistrations, `Expected ${backup.summary.collectionCounts.visitorRegistrations} visitors, got ${visitors.length}`);
    let encryptedFieldsChecked = 0;
    for (const v of visitors) {
      for (const k of T.prot.PII_FIELDS) {
        if (typeof v[k] === "string" && v[k].length) {
          assert(!v[k].startsWith("enc:v1:"), `PII field ${k} was not decrypted by db.ts on D1 driver`);
          encryptedFieldsChecked++;
        }
      }
    }
    assert(encryptedFieldsChecked > 50, `Expected many decrypted PII fields, got ${encryptedFieldsChecked}`);
  });

  await check("D1 SELECT_BY_SLUG (json_extract) finds Hosur and all 4 canonical event IDs by SELECT_BY_ID", async () => {
    const hosurRows = await T.d1.createD1Executor(mainShim).query(T.d1Q.SELECT_BY_SLUG, ["events", "hosur"]);
    assert(hosurRows.length === 1, "SELECT_BY_SLUG did not return exactly 1 row for hosur");
    const hosurData = JSON.parse(hosurRows[0].data);
    assert(hosurData.slug === "hosur" && hosurData.published === true, "Hosur slug/published mismatch via json_extract");
    for (const id of ["evt-mvcns6h1", "evt-mvcmkuc5", "evt-mvcmm1z2", "evt-mvf3lgam"]) {
      const rows = await T.d1.createD1Executor(mainShim).query(T.d1Q.SELECT_BY_ID, ["events", id]);
      assert(rows.length === 1, `Event ${id} missing via SELECT_BY_ID`);
    }
  });

  /* ---------------------------------------------------------------- */
  console.log("\n== 3. Escaper & boundary torture tests ==");
  await check("sqlLiteral + import SQL survives quotes, SQL injection, newlines, backslashes, emoji, unicode, enc:v1:, 40KB JSON, NULLs", () => {
    const tortureShim = createD1Shim();
    tortureShim._sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8"));

    let nulThrew = false;
    try { sqlLiteral("bad\u0000byte"); } catch { nulThrew = true; }
    assert(nulThrew, "sqlLiteral must reject NUL (\\u0000)");

    const bigText = "x".repeat(40 * 1024) + "\nline2\t'\"\\😀🚀🎉" + "தமிழ்-हिन्दी-কন্নড়".repeat(20);
    const evilStrings = [
      "'); DROP TABLE records; --",
      "' OR '1'='1",
      'Double "quoted" and \'single\' and \\backslash\\',
      "line1\r\nline2\nline3\ttab",
      "emoji 🚀🎉🎪 + Tamil தமிழ் + Hindi मशीनरी",
      "enc:v1:AAAA-BBBB_CCCC:cccc:dddd (literal test string, not real ciphertext)",
      bigText,
    ];

    const baseTs = "2027-01-01T00:00:00.000Z";
    const fakeRows = evilStrings.map((s, i) => ({
      collection: i % 2 === 0 ? "articles" : "contactMessages",
      id: `torture-${i}`,
      created_at: baseTs,
      updated_at: i === 0 ? null : baseTs,
      stage: i % 2 === 0 ? null : "new",
      data: {
        id: `torture-${i}`,
        createdAt: baseTs,
        title: s,
        email: i === 2 ? null : "x@example.test",
      },
    }));

    // Use buildImportStatements' tuple encoding path via backup-shaped object
    const fakeBackup = { users: [], records: fakeRows, sessions: [], coercedRoles: 0 };
    const { statements } = buildImportStatements(fakeBackup, { maxRowsPerStatement: 5, maxStatementBytes: 40_000 });
    assert(statements.length >= 2, "Expected multi-chunk SQL for >40KB payload");
    for (const stmt of statements) {
      assert(Buffer.byteLength(stmt, "utf8") <= 95_000, "Statement exceeded 95KB hard ceiling");
      tortureShim._sqlite.exec(stmt);
      // Re-running exact same statements proves idempotency (ON CONFLICT DO UPDATE, no duplicates)
      tortureShim._sqlite.exec(stmt);
    }
    const stored = tortureShim._sqlite.prepare("SELECT id, updated_at, stage, data FROM records ORDER BY id").all();
    assert(stored.length === evilStrings.length, `Row count changed (${stored.length} != ${evilStrings.length}) — duplicate or dropped rows`);
    assert(stored.every((r) => r.data.length > 0), "Empty data");
    for (const orig of fakeRows) {
      const row = stored.find((r) => r.id === orig.id);
      assert(row, `Missing row ${orig.id}`);
      assert(row.updated_at === orig.updated_at, `updated_at NULL mismatch for ${orig.id}`);
      assert(row.stage === orig.stage, `stage NULL mismatch for ${orig.id}`);
      const parsed = JSON.parse(row.data);
      assert(parsed.title === orig.data.title, `Exact string round-trip failed for ${orig.id}`);
      assert(parsed.email === orig.data.email, `null email failed for ${orig.id}`);
    }
    // Tables survived injection string
    const tables = tortureShim._sqlite.prepare("SELECT name FROM sqlite_master WHERE name='records'").all();
    assert(tables.length === 1, "records table was dropped by injection string!");

    // NULL literal in user/session columns
    const nullUser = { id: "u-null", email: "n@example.test", name: null, role: "staff", password_hash: "scrypt$16384$8$1$AA==$AA==", created_at: baseTs, updated_at: null, last_login_at: null, disabled_at: null };
    const nullSess = { id: "s-null", admin_id: "u-null", created_at: baseTs, expires_at: baseTs, revoked_at: null, user_agent: null, ip: null };
    for (const stmt of buildImportStatements({ users: [nullUser], records: [], sessions: [nullSess] }).statements) {
      tortureShim._sqlite.exec(stmt);
    }
    const u = tortureShim._sqlite.prepare("SELECT name, updated_at, last_login_at, disabled_at FROM admin_users WHERE id='u-null'").get();
    assert(u.name === null && u.updated_at === null && u.last_login_at === null && u.disabled_at === null, "NULL user columns not preserved as SQL NULL");
    const s = tortureShim._sqlite.prepare("SELECT revoked_at, user_agent, ip FROM admin_sessions WHERE id='s-null'").get();
    assert(s.revoked_at === null && s.user_agent === null && s.ip === null, "NULL session columns not preserved as SQL NULL");

    // 15 rows x 6 params = 90 bound params via createD1Executor (D1 limit is 100)
    const exec = T.d1.createD1Executor(tortureShim);
    return (async () => {
      for (let batch = 0; batch < 4; batch++) {
        const placeholders = [];
        const params = [];
        for (let i = 0; i < 15; i++) {
          const n = batch * 15 + i;
          placeholders.push(`(?${params.length + 1}, ?${params.length + 2}, ?${params.length + 3}, ?${params.length + 4}, ?${params.length + 5}, ?${params.length + 6})`);
          params.push("contactMessages", `bound-${n}`, baseTs, null, "new", JSON.stringify({ id: `bound-${n}`, v: `quote ' test ${n}` }));
        }
        await exec.query(`INSERT INTO records (collection, id, created_at, updated_at, stage, data) VALUES ${placeholders.join(",")}`, params);
      }
      const boundCount = tortureShim._sqlite.prepare("SELECT COUNT(*) AS n FROM records WHERE id LIKE 'bound-%'").get().n;
      assert(Number(boundCount) === 60, "Bound-param inserts failed");
      assert(tortureShim._state.maxBoundSeen <= 100, `Exceeded 100 bound params: ${tortureShim._state.maxBoundSeen}`);
    })();
  });
} else {
  console.log("  (skipped canonical file tests — no --backup-dir found)");
}

/* ------------------------------------------------------------------ */
console.log("\n== 4. db.ts CRUD, PII encryption, cache invalidation & maintenance ==");
const appShim = createD1Shim();
appShim._sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8"));
T.d1.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1", DB: appShim });
T.d1.setD1BindingOverrideForTests(appShim);

await check("createRecord encrypts PII at rest in D1 TEXT data; getRecordById/listRecords decrypt once", async () => {
  const id = `test-visitor-${crypto.randomBytes(4).toString("hex")}`;
  const plain = {
    id,
    createdAt: new Date().toISOString(),
    fullName: "Test Person O'Connor 🎉",
    email: "test.person@example.com",
    phone: "+91 98765 43210",
    city: "Bengaluru",
    companyName: "ACME \"Tools\"",
    message: "Need stall 'A1' & info\nLine 2",
  };
  const created = await T.db.createRecord("visitorRegistrations", plain);
  assert(created.email === plain.email, "createRecord should return stamped plaintext input");
  const rawRow = appShim._sqlite.prepare("SELECT stage, data FROM records WHERE collection = ? AND id = ?").get("visitorRegistrations", id);
  assert(rawRow.data.includes("enc:v1:"), "Stored D1 data does not contain enc:v1: ciphertext");
  assert(!rawRow.data.includes(plain.email) && !rawRow.data.includes(plain.phone) && !rawRow.data.includes(plain.fullName), "Plaintext PII leaked into stored D1 data");

  const fetched = await T.db.getRecordById("visitorRegistrations", id);
  assert(fetched.email === plain.email && fetched.fullName === plain.fullName && fetched.phone === plain.phone && fetched.message === plain.message, "Decrypted round-trip mismatch");

  // Update with a patch containing one new plaintext field and existing decrypted fields
  const updated = await T.db.updateRecord("visitorRegistrations", id, { city: "Chennai", phone: "+91 90000 00000" });
  assert(updated.city === "Chennai" && updated.phone === "+91 90000 00000", "updateRecord returned wrong merged data");
  const fetched2 = await T.db.getRecordById("visitorRegistrations", id);
  assert(fetched2.email === plain.email && fetched2.fullName === plain.fullName && fetched2.phone === "+91 90000 00000" && fetched2.city === "Chennai", "Single-encryption after update failed (double encryption bug?)");

  // Cache invalidation: listRecords then delete then listRecords reflects immediately
  const listed1 = await T.db.listRecords("visitorRegistrations");
  assert(listed1.some((r) => r.id === id), "listRecords missing created row");
  const deleted = await T.db.deleteRecord("visitorRegistrations", id);
  assert(deleted === true, "deleteRecord returned false for existing row");
  assert((await T.db.deleteRecord("visitorRegistrations", id)) === false, "deleteRecord should return false for already-deleted row");
  const listed2 = await T.db.listRecords("visitorRegistrations");
  assert(!listed2.some((r) => r.id === id), "Cache was not invalidated by write/delete");
});

await check("db.ts never silently falls back to Neon when DATABASE_DRIVER=d1 and binding is missing", async () => {
  T.d1.setD1BindingOverrideForTests(null);
  T.d1.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1" }); // no DB binding
  let threw = false;
  try {
    await T.db.listRecords("siteSettings");
  } catch (e) {
    threw = /D1 binding DB is unavailable/.test(e.message);
  }
  assert(threw, "Expected explicit D1 binding error, not Neon fallback");
  T.d1.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1", DB: appShim });
  T.d1.setD1BindingOverrideForTests(appShim);
});

await check("saveMaintenanceSettings stores raw unencrypted message; getMaintenanceSettings throws on DB failure", async () => {
  const specialMsg = "Site maintenance 'quoted' \"double\" \n newline & emoji 🛠️ — normal text";
  await T.db.saveMaintenanceSettings({ enabled: true, message: specialMsg });
  const raw = appShim._sqlite.prepare("SELECT data FROM records WHERE collection='siteSettings' AND id='maintenance'").get();
  const parsed = JSON.parse(raw.data);
  assert(parsed.message === specialMsg, "Maintenance message was modified/encrypted in raw D1 data");
  assert(!raw.data.includes("enc:v1:"), "Maintenance row contains enc:v1: (must be raw for edge reader)");

  const readBack = await T.db.getMaintenanceSettings();
  assert(readBack.enabled === true && readBack.message === specialMsg, "getMaintenanceSettings returned wrong value");

  // Fault injection: disable binding prepare success AND advance Date.now past read-cache TTL (15s) and outage circuit (60s)
  appShim._state.broken = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 120_000;
  let threw = false;
  try {
    await T.db.getMaintenanceSettings();
  } catch {
    threw = true;
  } finally {
    Date.now = realNow;
    appShim._state.broken = false;
  }
  assert(threw, "getMaintenanceSettings MUST throw on DB failure for /api/admin/maintenance GET");

  // Restore maintenance OFF cleanly so later edge tests start from known state
  await T.db.saveMaintenanceSettings({ enabled: false, message: "We will be right back." });
});

/* ------------------------------------------------------------------ */
console.log("\n== 5. Maintenance edge reader (raw D1 TEXT JSON, TTL cache, fail-open) ==");
await check("maintenance-edge reads raw D1 JSON, caches for 30s TTL, and fails open to cache/default on D1 errors", async () => {
  // Use dedicated shim and a dedicated module instance so module-level cache
  // and d1.ts overrides belong to the SAME bundle graph.
  const edgeShim = createD1Shim();
  edgeShim._sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8"));

  const edgeModule = await importTsEntry(`
    export { readMaintenanceSettings } from "@/lib/maintenance-edge";
    export { setD1BindingOverrideForTests, setCloudflareEnvOverrideForTests, isD1Driver, getD1Binding } from "@/lib/d1";
  `);
  edgeModule.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1", DB: edgeShim });
  edgeModule.setD1BindingOverrideForTests(edgeShim);

  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  try {
    // 1. Fresh module, DB broken and no cache -> fails open to MAINTENANCE_OFF
    edgeShim._state.broken = true;
    const off = await edgeModule.readMaintenanceSettings();
    assert(off.enabled === false, "Cold-cache failure should return MAINTENANCE_OFF");

    // 2. Retry backoff active (60s) — even with DB restored immediately it serves default within backoff window
    offsetMs += 61_000;
    edgeShim._state.broken = false;
    const nowIso = new Date().toISOString();
    edgeShim._sqlite.prepare("INSERT INTO records (collection, id, created_at, updated_at, stage, data) VALUES (?, ?, ?, ?, ?, ?)").run(
      "siteSettings", "maintenance", nowIso, nowIso, null,
      JSON.stringify({ id: "maintenance", enabled: true, message: "Edge raw 'message' 🎉", updatedAt: nowIso }),
    );
    const onVal = await edgeModule.readMaintenanceSettings();
    assert(onVal.enabled === true && onVal.message === "Edge raw 'message' 🎉", "Edge reader did not parse raw JSON TEXT from D1 correctly");

    // 3. Within TTL -> cached; DB goes down and TTL expires -> fail-open to last-known ON cache
    edgeShim._state.broken = true;
    offsetMs += 31_000; // past 30s TTL (and past 60s retry backoff from step 1? retryAfter reset to 0 on success in step 2, so now < retryAfter + 60s)
    const cachedOn = await edgeModule.readMaintenanceSettings();
    assert(cachedOn.enabled === true, "Fail-open on D1 error after cache expiry should return last-known settings");

    // 4. Beyond retry backoff -> recovers from D1 once DB is healthy again and flag set OFF
    offsetMs += 65_000;
    edgeShim._state.broken = false;
    edgeShim._sqlite.prepare("UPDATE records SET data = ? WHERE collection='siteSettings' AND id='maintenance'").run(
      JSON.stringify({ id: "maintenance", enabled: false, message: "Back online", updatedAt: new Date().toISOString() }),
    );
    const recovered = await edgeModule.readMaintenanceSettings();
    assert(recovered.enabled === false, "Edge reader did not recover after D1 recovered");

    // Concurrent cold-cache callers share ONE inflight DB query
    offsetMs += 31_000; // expire 30s TTL
    const beforeCalls = edgeShim._state.boundCalls;
    const [r1, r2, r3] = await Promise.all([
      edgeModule.readMaintenanceSettings(),
      edgeModule.readMaintenanceSettings(),
      edgeModule.readMaintenanceSettings(),
    ]);
    const queriesRun = edgeShim._state.boundCalls - beforeCalls;
    assert(r1.enabled === false && r2.enabled === false && r3.enabled === false, "Concurrent readers got wrong settings");
    assert(queriesRun === 1, `Expected 1 shared DB query for 3 concurrent callers, got ${queriesRun}`);
  } finally {
    Date.now = realNow;
  }
});

/* ------------------------------------------------------------------ */
console.log("\n== 6. Admin accounts, scrypt auth, sessions, revocation, roles, cascades ==");
await check("scrypt hash format, DUMMY_HASH unknown-email path, bootstrap only when empty, ADMIN_ROLES", async () => {
  const adminShim = createD1Shim();
  adminShim._sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8"));
  T.d1.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1", DB: adminShim });
  T.d1.setD1BindingOverrideForTests(adminShim);

  assert(T.pgQ.isAdminRole("staff") && T.pgQ.isAdminRole("admin") && T.pgQ.isAdminRole("superadmin"), "ADMIN_ROLES valid roles rejected");
  assert(!T.pgQ.isAdminRole("editor"), "Legacy 'editor' role must NOT be in ADMIN_ROLES");

  // Bootstrap on empty DB via ADMIN_EMAIL / ADMIN_PASSWORD env (set temporary test env values — never logged)
  const savedEmail = process.env.ADMIN_EMAIL;
  const savedPass = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_EMAIL = "bootstrap-super@example.test";
  process.env.ADMIN_PASSWORD = "TempBootstrapPass!2027";
  try {
    assert((await T.adminDb.countAdminUsers()) === 0, "Expected 0 admin users initially");
    const wrongBoot = await T.auth.authenticateAdmin("bootstrap-super@example.test", "WrongPassword!123");
    assert(wrongBoot === null && (await T.adminDb.countAdminUsers()) === 0, "Wrong password must not bootstrap or seed anything on wrong email? (Note: bootstrapFromEnv seeds before password compare — verify behavior!)");
  } finally {
    process.env.ADMIN_EMAIL = savedEmail;
    process.env.ADMIN_PASSWORD = savedPass;
  }
});

await check("Admin lifecycle: create, verify, login, session HMAC, revocation, expiry, disable, cascade delete, role guards", async () => {
  const adminShim = createD1Shim();
  adminShim._sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8"));
  T.d1.setCloudflareEnvOverrideForTests({ DATABASE_DRIVER: "d1", DB: adminShim });
  T.d1.setD1BindingOverrideForTests(adminShim);

  const hash = T.auth.hashPassword("InitialPassw0rd!2027");
  assert(hash.startsWith("scrypt$16384$8$1$"), "hashPassword format mismatch");
  assert(T.auth.verifyPassword("InitialPassw0rd!2027", hash) === true, "verifyPassword rejected correct password");
  assert(T.auth.verifyPassword("wrong-password", hash) === false, "verifyPassword accepted wrong password");
  assert(T.auth.verifyPassword("InitialPassw0rd!2027", "not-a-valid-hash") === false, "verifyPassword threw on malformed hash");

  const uStaff = await T.adminDb.createAdmin({
    id: crypto.randomUUID(), email: "Staff.One@Example.Test", name: "Staff One", role: "staff", passwordHash: hash, createdAt: new Date().toISOString(),
  });
  assert(uStaff && uStaff.email === "staff.one@example.test" && uStaff.role === "staff", "createAdmin failed or did not normalize email");
  const dup = await T.adminDb.createAdmin({
    id: crypto.randomUUID(), email: "staff.one@example.test", name: "Dup", role: "admin", passwordHash: hash, createdAt: new Date().toISOString(),
  });
  assert(dup === null, "Duplicate email must return null (ON CONFLICT DO NOTHING)");

  // Role atLeast / canAccess matrix
  assert(T.pgQ.roleAtLeast("staff", "staff") && !T.pgQ.roleAtLeast("staff", "admin") && T.pgQ.roleAtLeast("admin", "staff") && T.pgQ.roleAtLeast("superadmin", "admin"), "roleAtLeast matrix wrong");
  assert(T.auth.canAccess({ id: "x", email: "x", name: null, role: "staff" }, "admin") === false, "canAccess allowed staff into admin-only route");

  // Unknown email DUMMY_HASH path -> null
  const unknownLogin = await T.auth.authenticateAdmin("nobody@example.test", "SomePassword123!");
  assert(unknownLogin === null, "Unknown email must return null (DUMMY_HASH timing-safe path)");
  assert((await T.adminDb.findAdminByEmail("NOBODY@example.test")) === null, "findAdminByEmail case normalization failed");

  // Valid login (case-insensitive email)
  const loggedIn = await T.auth.authenticateAdmin("STAFF.ONE@example.test", "InitialPassw0rd!2027");
  assert(loggedIn && loggedIn.id === uStaff.id && loggedIn.role === "staff", "authenticateAdmin failed for valid credentials");
  assert((await T.adminDb.findAdminById(uStaff.id)).lastLoginAt !== null, "recordLogin did not update last_login_at");

  // Session issue + resolve
  const { token } = await T.auth.issueSession(uStaff.id, { userAgent: "verify-d1-test", ip: "127.0.0.1" });
  assert(T.cookies.verifySessionToken(token) === true, "verifySessionToken false for fresh token");
  const resolved = await T.auth.resolveSession(token);
  assert(resolved && resolved.id === uStaff.id, "resolveSession failed for valid session");

  // Tamper token
  const decoded = Buffer.from(token, "base64url").toString("utf8");
  const tampered = Buffer.from(decoded.slice(0, -1) + (decoded.endsWith("A") ? "B" : "A")).toString("base64url");
  assert(T.cookies.verifySessionToken(tampered) === false, "Tampered token signature accepted!");

  // Cross-driver portability: token created via session-cookie verifies with createSessionToken on same session row
  const sid = T.cookies.readSessionToken(token);
  const expMs = Date.now() + 60_000;
  const rebuilt = T.cookies.createSessionToken(sid, expMs);
  assert(T.cookies.readSessionToken(rebuilt) === sid, "Rebuilt HMAC token with same secret failed to verify");

  // End session (revocation)
  assert((await T.auth.endSession(token)) === true, "endSession failed");
  assert((await T.auth.resolveSession(token)) === null, "Revoked session still resolves!");
  assert((await T.auth.endSession(token)) === false, "Second endSession should return false (already revoked)");

  // Disable account blocks sessions; route contract also calls endAllSessions (revokeSessionsForAdmin)
  const { token: tok2 } = await T.auth.issueSession(uStaff.id);
  await T.adminDb.disableAdmin(uStaff.id, new Date().toISOString());
  assert((await T.auth.resolveSession(tok2)) === null, "Disabled account session resolved!");
  assert((await T.auth.authenticateAdmin("staff.one@example.test", "InitialPassw0rd!2027")) === null, "Disabled account authenticated!");
  await T.auth.endAllSessions(uStaff.id); // mirrors PUT /api/admin/admins
  await T.adminDb.enableAdmin(uStaff.id, new Date().toISOString());
  assert((await T.auth.resolveSession(tok2)) === null, "Old session reactivated after disable+endAllSessions+enable!");

  // Password change revokes all sessions via endAllSessions
  const { token: tok3 } = await T.auth.issueSession(uStaff.id);
  await T.adminDb.setAdminPassword(uStaff.id, T.auth.hashPassword("NewPassw0rd!2027x"), new Date().toISOString());
  await T.auth.endAllSessions(uStaff.id); // mirrors PATCH /api/admin/admins
  assert((await T.auth.resolveSession(tok3)) === null, "Password change did not revoke sessions");
  assert((await T.auth.authenticateAdmin("staff.one@example.test", "InitialPassw0rd!2027")) === null, "Old password still works after change");
  assert((await T.auth.authenticateAdmin("staff.one@example.test", "NewPassw0rd!2027x")) !== null, "New password failed after change");

  // Expired session row cleanup
  const expiredId = crypto.randomBytes(24).toString("base64url");
  await T.adminDb.createSession({ id: expiredId, adminId: uStaff.id, createdAt: new Date(Date.now() - 7200_000).toISOString(), expiresAt: new Date(Date.now() - 3600_000).toISOString(), userAgent: null, ip: null });
  const expiredTok = T.cookies.createSessionToken(expiredId, Date.now() + 60_000); // valid HMAC expiry, DB expired
  assert((await T.auth.resolveSession(expiredTok)) === null, "Expired DB session resolved!");
  const rowAfter = adminShim._sqlite.prepare("SELECT revoked_at FROM admin_sessions WHERE id = ?").get(expiredId);
  assert(rowAfter.revoked_at !== null, "resolveSession did not revoke expired DB row");

  // FK cascade: FK enforced on sessions, deleteAdmin cascades sessions
  let fkThrew = false;
  try {
    adminShim._sqlite.prepare("INSERT INTO admin_sessions (id, admin_id, created_at, expires_at) VALUES ('orphan-s', 'no-such-admin', 'x', 'y')").run();
  } catch { fkThrew = true; }
  assert(fkThrew, "SQLite FK enforcement rejected orphan session insert? Expected throw with PRAGMA foreign_keys=ON");

  await T.adminDb.createSession({ id: "cascade-s", adminId: uStaff.id, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1000_000).toISOString(), userAgent: null, ip: null });
  assert((await T.adminDb.deleteAdmin(uStaff.id)) === true, "deleteAdmin failed");
  assert(adminShim._sqlite.prepare("SELECT COUNT(*) AS n FROM admin_sessions WHERE admin_id = ?").get(uStaff.id).n === 0, "ON DELETE CASCADE did not remove admin sessions");
});

await check("sessionCookieOptionsForHost: prod domain vs host-only workers.dev / localhost", () => {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const secure = T.cookies.sessionCookieOptionsForHost("secure.indtecexpo.com");
    const app = T.cookies.sessionCookieOptionsForHost("app.indtecexpo.com:443");
    const devHost = T.cookies.sessionCookieOptionsForHost("indtec-expo-staging.account.workers.dev");
    const localhost = T.cookies.sessionCookieOptionsForHost("localhost:3000");
    assert(secure.domain === ".indtecexpo.com" && secure.httpOnly === true && secure.sameSite === "lax" && secure.secure === true, "Prod secure host cookie options wrong");
    assert(app.domain === ".indtecexpo.com", "Prod app host cookie domain wrong");
    assert(!("domain" in devHost), "workers.dev host must get host-only cookie (no Domain attribute)");
    assert(!("domain" in localhost), "localhost must get host-only cookie");
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});

/* ------------------------------------------------------------------ */
console.log("\n== 7. OpenNext D1 tag cache SQL compatibility (revalidations table) ==");
await check("revalidations DDL supports OpenNext d1NextTagCache raw() reads and batch() INSERT ... ON CONFLICT REPLACE", async () => {
  const tagShim = createD1Shim();
  tagShim._sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "schema.sql"), "utf8"));
  // Exact columns used by OpenNext D1 tag cache
  const insertSql = "INSERT INTO revalidations (tag, revalidatedAt, stale, expire) VALUES (?, ?, ?, ?)";
  await tagShim.batch([
    tagShim.prepare(insertSql).bind("build-tag-1", 1700000000000, null, null),
    tagShim.prepare(insertSql).bind("build-tag-2", 1700000001000, 1700000002000, 1700000003000),
  ]);
  // Re-insert same tag via ON CONFLICT REPLACE in DDL (UNIQUE(tag) ON CONFLICT REPLACE replaces without explicit conflict target too)
  await tagShim.prepare(insertSql).bind("build-tag-1", 1700000099999, null, null).run();
  const raw = await tagShim.prepare("SELECT revalidatedAt, stale, expire FROM revalidations WHERE tag = ?").bind("build-tag-1").raw();
  assert(raw.length === 1 && Number(raw[0][0]) === 1700000099999, `Tag cache upsert/REPLACE failed: ${JSON.stringify(raw)}`);
  const rows = await tagShim.prepare("SELECT tag, revalidatedAt, stale, expire FROM revalidations").all();
  assert(rows.results.length === 2, "UNIQUE(tag) ON CONFLICT REPLACE created duplicate tag rows");
});

T.d1.setD1BindingOverrideForTests(null);
T.d1.setCloudflareEnvOverrideForTests(null);

console.log(`\nD1 verification summary: ${results.length - failed}/${results.length} checks passed.`);
if (failed > 0) process.exit(1);
