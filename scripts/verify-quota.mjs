#!/usr/bin/env node
/**
 * scripts/verify-quota.mjs
 *
 * Comprehensive verification of Cloudflare quota monitoring & alerting:
 *  - Window math (disjoint <=12-day sampleInterval=1 chunks, cycle day 1..31 clamping)
 *  - R2 15 Class A / 8 Class B / 3 Free / other verb classification + IA split
 *  - Official R2 GB-month daily-peak average & round-up BEFORE free tier math
 *  - Workers CPU microsecond -> ms conversion, sampling-weighted estimate flags,
 *    exceededResources / cron / app-script aggregation
 *  - GraphQL error, HTTP error, missing node (refuse zero-fill), truncation warning,
 *    token/email redaction, network failure
 *  - Subrequest budget: ONE db.batch() for all sync writes (verified atomic rollback),
 *    60s TTL skip, sequential .run() fallback on bindings without batch()
 *  - Full hysteresis state machine: 50% trigger -> dedupe -> in-band hold -> recovery
 *    below threshold-5 -> retrigger within 24h -> escalation (incl. reopening ack &
 *    multi-level jump) -> step-down inside/outside hysteresis (no external notify,
 *    preserves ack) -> idempotent ack/resolve -> resolved ack rejection
 *  - `not_configured` still alerts on exact live D1 meta.size_after (500 MB cap)
 *  - Resend/webhook delivery, missing From/recipient reasons, admin_users fallback,
 *    failure outcomes persisted without leaking recipient addresses or secrets
 *  - Threshold validation (atomic reject of invalid/non-monotonic/non-alertable),
 *    pagination/filters/injection safety on getAlerts, getUsageSnapshot live size
 *    with zero GraphQL calls on page render, missing-schema and no-D1 handling.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { importTsEntry, REPO_ROOT } from "./lib/ts-bundle.mjs";
import {
  APP_BUCKET,
  APP_DB_ID,
  APP_SCRIPT,
  CLASS_A_VERBS,
  CLASS_B_VERBS,
  FREE_VERBS,
  OTHER_BUCKET,
  OTHER_DB_ID,
  OTHER_SCRIPT,
  makeGraphqlPayload,
} from "./lib/quota-fixtures.mjs";

/* ------------------------------------------------------------------------ */
/* Host env isolation (restore in finally)                                    */
/* ------------------------------------------------------------------------ */

const ENV_KEYS = [
  "CLOUDFLARE_ANALYTICS_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "QUOTA_APP_D1_IDS",
  "QUOTA_APP_SCRIPTS",
  "QUOTA_APP_BUCKETS",
  "QUOTA_BILLING_CYCLE_DAY",
  "RESEND_API_KEY",
  "NOTIFICATION_FROM",
  "ALERT_EMAIL_TO",
  "ADMIN_DASHBOARD_URL",
  "NOTIFICATION_WEBHOOK_URL",
  "NOTIFICATION_WEBHOOK_TOKEN",
  "STAGING_ADMIN_HOST",
  "DATABASE_DRIVER",
];
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
for (const k of ENV_KEYS) delete process.env[k];
const realFetch = globalThis.fetch;

/* ------------------------------------------------------------------------ */
/* Minimal assertion + test runner                                            */
/* ------------------------------------------------------------------------ */

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function assert(cond, msg = "expected truthy") {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function eq(actual, expected, msg = "eq") {
  if (!Object.is(actual, expected)) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function approx(actual, expected, eps = 1e-6, msg = "approx") {
  if (typeof actual !== "number" || !Number.isFinite(actual) || Math.abs(actual - expected) > eps) {
    throw new Error(`${msg}: expected ${expected} +/- ${eps}, got ${actual}`);
  }
}

async function withFetch(handler, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => handler(String(url), init ?? {});
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
  }
}

/* ------------------------------------------------------------------------ */
/* D1 shim on node:sqlite with transactional batch + real D1 limits enforced   */
/* ------------------------------------------------------------------------ */

const D1_MAX_BOUND_PARAMS = 100;
const D1_MAX_SQL_BYTES = 100_000; // documented 100,000 bytes (not 102400)
const D1_MAX_ROW_BYTES = 2_000_000;

function createD1Shim({ withBatch = true, applyMigrations = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  if (applyMigrations) {
    for (const f of ["0001_init.sql", "0002_monitoring_and_cache.sql"]) {
      sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "migrations", f), "utf8"));
    }
  }

  const state = {
    sizeAfterOverride: null,
    batchCalls: 0,
    batchSizes: [],
    runCalls: 0,
    allCalls: 0,
    rowsReturned: 0,
    failOnSql: null, // (sql) => string | null  (returns error message to throw)
    maxBoundParamsSeen: 0,
    maxBoundPayloadBytes: 0,
  };

  function sizeAfter() {
    if (state.sizeAfterOverride !== null) return state.sizeAfterOverride;
    try {
      const pcRow = sqlite.prepare("PRAGMA page_count").get();
      const psRow = sqlite.prepare("PRAGMA page_size").get();
      const pages = Number(Object.values(pcRow)[0]);
      const pageSize = Number(Object.values(psRow)[0]);
      return pages * pageSize;
    } catch {
      return 409_600;
    }
  }

  function validate(sql, params) {
    const bytes = Buffer.byteLength(sql, "utf8");
    if (bytes > D1_MAX_SQL_BYTES) {
      throw new Error(`D1 SQL statement exceeds 100,000 bytes (${bytes})`);
    }
    if (params.length > D1_MAX_BOUND_PARAMS) {
      throw new Error(`D1 exceeds 100 bound parameters (${params.length})`);
    }
    let payloadBytes = 0;
    for (const p of params) {
      if (p === undefined) throw new Error("D1_TYPE_ERROR: Cannot bind undefined");
      if (typeof p === "boolean") throw new Error("D1_TYPE_ERROR: Boolean must be 1/0");
      if (typeof p === "object" && p !== null) {
        throw new Error("D1_TYPE_ERROR: Object must be stringified");
      }
      if (typeof p === "string") payloadBytes += Buffer.byteLength(p, "utf8");
    }
    if (payloadBytes > D1_MAX_ROW_BYTES) {
      throw new Error(`Bound payload exceeds max row size 2,000,000 B (${payloadBytes})`);
    }
    state.maxBoundParamsSeen = Math.max(state.maxBoundParamsSeen, params.length);
    state.maxBoundPayloadBytes = Math.max(state.maxBoundPayloadBytes, payloadBytes);
    const injected = state.failOnSql ? state.failOnSql(sql) : null;
    if (injected) throw new Error(injected);
  }

  function runSql(sql, params) {
    validate(sql, params);
    const stmt = sqlite.prepare(sql);
    const isRead =
      /^\s*(SELECT|WITH\b|PRAGMA)/i.test(sql) || /\bRETURNING\b/i.test(sql);
    if (isRead) {
      const results = stmt.all(...params).map((r) => ({ ...r }));
      state.rowsReturned += results.length;
      return { results, success: true, meta: { size_after: sizeAfter(), changes: 0 } };
    }
    const info = stmt.run(...params);
    return {
      results: [],
      success: true,
      meta: { changes: Number(info.changes), size_after: sizeAfter() },
    };
  }

  function makeStmt(query, params = []) {
    return {
      _sql: query,
      _params: params,
      bind(...values) {
        return makeStmt(query, values);
      },
      async all() {
        state.allCalls++;
        return runSql(query, params);
      },
      async run() {
        state.runCalls++;
        return runSql(query, params);
      },
    };
  }

  const api = {
    _sqlite: sqlite,
    _state: state,
    prepare(query) {
      return makeStmt(query, []);
    },
  };
  if (withBatch) {
    api.batch = async (statements) => {
      state.batchCalls++;
      state.batchSizes.push(statements.length);
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const out = [];
        for (const s of statements) {
          out.push(runSql(s._sql, s._params || []));
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          /* ignore rollback errors */
        }
        throw err;
      }
    };
  }
  return api;
}

async function scalar(db, sql, params = []) {
  const r = await db.prepare(sql).bind(...params).all();
  const row = r.results?.[0];
  return row ? Number(Object.values(row)[0]) : null;
}

/* ------------------------------------------------------------------------ */
/* Bundle production modules into ONE shared module graph                     */
/* ------------------------------------------------------------------------ */

const M = await importTsEntry(`
  import * as monitor from "@/lib/quota-monitor";
  import * as catalog from "@/lib/quota-catalog";
  import * as analytics from "@/lib/cloudflare-analytics";
  import * as alerts from "@/lib/quota-alerts";
  import * as snapshot from "@/lib/quota-snapshot";
  import * as delivery from "@/lib/quota-delivery";
  export { monitor, catalog, analytics, alerts, snapshot, delivery };
`);

const {
  runQuotaChecks,
  getUsageSnapshot,
  getAlerts,
  updateThresholds,
  acknowledgeAlert,
  resolveAlert,
  createTestAlert,
} = M.monitor;
const {
  QUOTA_METRICS,
  R2_CLASS_A_ACTIONS,
  R2_CLASS_B_ACTIONS,
  R2_FREE_ACTIONS,
  classifyR2Action,
  computeQuotaWindows,
  formatBytes,
} = M.catalog;
const { parseQuotaSnapshotResponse } = M.analytics;

const SCOPE = {
  appDatabases: [APP_DB_ID],
  appScripts: [APP_SCRIPT, "indtec-expo"],
  appBuckets: [APP_BUCKET, "indtec-expo-opennext-cache", "indtec-expo-opennext-cache-staging"],
};

const BASE_ENV = {
  DATABASE_DRIVER: "d1",
  CLOUDFLARE_ANALYTICS_API_TOKEN: "test-analytics-token-secret",
  CLOUDFLARE_ACCOUNT_ID: "bd353c0d62cd43930be9dc17ff43396b",
};

const EMAIL_ENV = {
  RESEND_API_KEY: "re_test_key_123",
  NOTIFICATION_FROM: "INDTEC Alerts <alerts@indtecexpo.com>",
  ALERT_EMAIL_TO: "owner1@example.com, owner2@example.com",
  NOTIFICATION_WEBHOOK_URL: "https://hooks.example.com/quota-webhook",
  NOTIFICATION_WEBHOOK_TOKEN: "wh-secret-token",
};

const T0 = "2027-01-01T12:00:00.000Z";
const tPlus = (iso, seconds) => new Date(Date.parse(iso) + seconds * 1000).toISOString();

function makeOkFetchResponder(getPayload, capture = {}) {
  return async (url, init) => {
    if (url.startsWith("https://api.cloudflare.com/client/v4/graphql")) {
      capture.graphqlCalls = (capture.graphqlCalls ?? 0) + 1;
      capture.lastGraphqlAuth = init.headers?.Authorization;
      capture.lastGraphqlBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => (typeof getPayload === "function" ? getPayload(capture.lastGraphqlBody) : getPayload),
      };
    }
    if (url === "https://api.resend.com/emails") {
      capture.emails = capture.emails ?? [];
      capture.emails.push(JSON.parse(init.body));
      capture.emailAuth = init.headers?.Authorization;
      return { ok: true, status: 200, json: async () => ({ id: "email_1" }) };
    }
    if (url.startsWith("https://hooks.example.com/")) {
      capture.webhooks = capture.webhooks ?? [];
      capture.webhooks.push({ headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 202, json: async () => ({ ok: true }) };
    }
    throw new Error(`Unexpected outbound fetch in test: ${url}`);
  };
}

/* ------------------------------------------------------------------------ */
/* PART A — Pure catalog, window math & parser tests                          */
/* ------------------------------------------------------------------------ */

test("R2 verb classification matches exact 15/8/3 + other (no folding)", () => {
  eq(R2_CLASS_A_ACTIONS.length, 15, "15 Class A verbs");
  eq(R2_CLASS_B_ACTIONS.length, 8, "8 Class B verbs");
  eq(R2_FREE_ACTIONS.length, 3, "3 Free verbs");
  for (const v of CLASS_A_VERBS) eq(classifyR2Action(v), "class_a", v);
  for (const v of CLASS_B_VERBS) eq(classifyR2Action(v), "class_b", v);
  for (const v of FREE_VERBS) eq(classifyR2Action(v), "free", v);
  eq(classifyR2Action("GetBucketNotificationConfiguration"), "other");
  eq(classifyR2Action("PutObjectTagging"), "other"); // not in documented 15 Class A list
  eq(classifyR2Action(""), "other");
  eq(formatBytes(5_000_000_000), "5.000 GB"); // GB = 10^9, not GiB
  eq(formatBytes(500_000_000), "500.00 MB");
});

test("Window math: disjoint <=12d chunks across every day of 2027 & cycleDays 1..31", () => {
  const cycleDays = [1, 2, 15, 28, 29, 30, 31];
  for (let dayOffset = 0; dayOffset < 365; dayOffset++) {
    const base = Date.UTC(2027, 0, 1, 0, 15, 0) + dayOffset * 86_400_000;
    for (const cd of cycleDays) {
      const w = computeQuotaWindows(new Date(base + 3_600_000), String(cd));
      eq(w.cycleDay, cd, "cycleDay parsed");
      eq(w.p1From, w.windowStartIso, "p1 starts at windowStart");
      eq(w.p1To, w.p2From, "p1To == p2From (half-open)");
      eq(w.p2To, w.p3From, "p2To == p3From (half-open)");
      eq(w.p3To, w.nowIso, "p3To == now (upper bound)");
      const d1 = (Date.parse(w.p1To) - Date.parse(w.p1From)) / 86_400_000;
      const d2 = (Date.parse(w.p2To) - Date.parse(w.p2From)) / 86_400_000;
      const d3 = (Date.parse(w.p3To) - Date.parse(w.p3From)) / 86_400_000;
      eq(d1, 12, "p1 is exactly 12 days (sampleInterval=1 safe)");
      eq(d2, 12, "p2 is exactly 12 days (sampleInterval=1 safe)");
      assert(d3 > 0 && d3 <= 12, `p3 span must be (0, 12], got ${d3} at ${w.nowIso} cd=${cd}`);
      // Entire cycle [cycleStart, now] and 30-day trend [trendStart, now] covered:
      assert(w.p1From <= w.cycleStartIso, `cycle start covered at ${w.nowIso} cd=${cd}`);
      assert(w.p1From.slice(0, 10) <= w.trendStartDate, `trend start covered at ${w.nowIso} cd=${cd}`);
      assert(Date.parse(w.cycleStartIso) <= w.nowMs, "cycleStart <= now");
      assert(w.monthStartDate.endsWith("-01"), "monthStartDate is 1st of month");
    }
  }
  // Clamp checks (Feb 31 normalizes to Feb 28 in non-leap 2027):
  const feb31 = computeQuotaWindows("2027-02-15T10:00:00.000Z", "31");
  eq(feb31.cycleStartDate, "2027-01-31"); // Feb 28 00:00 > Feb 15 -> still previous cycle Jan 31
  const feb27 = computeQuotaWindows("2027-02-27T23:00:00.000Z", "31");
  eq(feb27.cycleStartDate, "2027-01-31"); // Feb 28 > Feb 27 -> previous cycle Jan 31
  const feb28 = computeQuotaWindows("2027-02-28T23:00:00.000Z", "31");
  eq(feb28.cycleStartDate, "2027-02-28"); // Feb 28 clamped cycle start reached
  const mar1 = computeQuotaWindows("2027-03-01T00:00:00.000Z", "31");
  eq(mar1.cycleStartDate, "2027-02-28"); // Feb 31 normalized to Feb 28
  eq(computeQuotaWindows(T0, "0").cycleDay, 1, "0 falls back to 1");
  eq(computeQuotaWindows(T0, "32").cycleDay, 1, "32 falls back to 1");
  eq(computeQuotaWindows(T0, "abc").cycleDay, 1, "NaN falls back to 1");
});

test("Parser: D1 exact sums, app vs account split, latest storage per DB, trend 30 days", () => {
  const w = computeQuotaWindows(T0, 1);
  const payload = makeGraphqlPayload(w);
  const res = parseQuotaSnapshotResponse(payload, w, SCOPE);
  assert(res.ok, `expected ok, got ${res.error}`);
  const s = res.snapshot;
  eq(s.d1.today.rowsRead, 1500, "account D1 rowsRead today = 1000 app + 500 other");
  eq(s.d1.today.appRowsRead, 1000, "app D1 rowsRead today");
  eq(s.d1.today.rowsWritten, 250, "account D1 rowsWritten today");
  eq(s.d1.maxSampleInterval, 1, "sampleInterval 1");
  eq(s.d1.storage.accountBytes, 1_200_000 + 491_520, "sum of latest per-DB size (old 999MB ignored)");
  eq(s.d1.storage.appGraphqlBytes, 491_520, "app GraphQL storage uses newest row only");
  eq(s.d1.dailyTrend.length, 30, "30-day D1 trend points");
  const todayPoint = s.d1.dailyTrend.find((p) => p.date === w.today);
  eq(todayPoint.rowsRead, 1500, "trend today matches");
  const appDbRow = s.d1.byDatabase.find((d) => d.databaseId === APP_DB_ID);
  assert(appDbRow && appDbRow.isApp, "app DB flagged isApp");
});

test("Parser: R2 15/8/3/other + IA split + cycle/month cutoff + app buckets", () => {
  const w = computeQuotaWindows("2027-01-15T12:00:00.000Z", 10); // cycle day 10, month day 1 -> different cutoffs
  eq(w.cycleStartDate, "2027-01-10", "cycle started Jan 10");
  const payload = makeGraphqlPayload(w);
  const res = parseQuotaSnapshotResponse(payload, w, SCOPE);
  assert(res.ok, res.ok ? "" : res.error);
  const c = res.snapshot.r2.cycle;
  const expectedClassA = CLASS_A_VERBS.reduce((sum, _, i) => sum + (10 + i), 0);
  const expectedClassB = CLASS_B_VERBS.reduce((sum, _, i) => sum + (100 + i), 0);
  const expectedFree = FREE_VERBS.reduce((sum, _, i) => sum + (50 + i), 0);
  // Expected cycle rows: all verbs on `today` (all 26*? on today) + 33 IA PutObject (classA) + 44 IA GetObject (classB).
  // Excluded from cycle: the trendStartDate row (date = Dec 17, < Jan 10 cycle start -> 222 ops).
  eq(c.classA, expectedClassA + 33, "Class A = 15 verbs + 33 IA PutObject (excludes pre-cycle 222 and 77 other)");
  eq(c.classB, expectedClassB + 44, "Class B = 8 verbs + 44 IA GetObject");
  eq(c.free, expectedFree, "Free verbs counted separately, never in Class A");
  eq(c.other, 77, "Unlisted verb counted in other, never folded into A/B");
  eq(c.standardClassA, expectedClassA, "Standard Class A excludes IA PutObject");
  eq(c.iaClassA, 33, "IA Class A tracked separately");
  eq(c.standardClassB, expectedClassB, "Standard Class B excludes IA GetObject");
  eq(c.iaClassB, 44, "IA Class B tracked separately");
  assert(c.unclassifiedVerbs.includes("GetBucketNotificationConfiguration"), "unclassified verb named");
  eq(c.byVerb.length, 15 + 8 + 3 + 1, "all 27 verbs in byVerb breakdown (15A+8B+3F+1 other)");
  eq(res.snapshot.r2.appCycle.classA, expectedClassA, "appCycle Class A only app buckets");
  eq(res.snapshot.r2.appCycle.classB, expectedClassB, "appCycle Class B only app buckets");
  // Pre-cycle row of 222 ops on Dec 17 falls outside January month window -> calendarMonth excludes it too.
  eq(res.snapshot.r2.calendarMonth.classA, expectedClassA + 33, "calendar month excludes Dec 17");
  // IA storage bytes excluded from Standard storage totals:
  eq(res.snapshot.r2.storage.iaBytes, 5_000_000_000, "IA bytes separate");
  eq(res.snapshot.r2.storage.standardBytes, 30_000_000 + 51_000_000, "latest Standard bytes (old ignored)");
  eq(res.snapshot.r2.storage.appStandardBytes, 30_000_000, "app Standard bytes");
  assert(res.snapshot.r2.storage.standardBytes < 1_000_000_000, "10 GB reference far from IA inclusion");
});

test("Parser: official R2 GB-month formula & round-up BEFORE free tier", () => {
  // Case 1: 10.1 GB average daily peak -> 10.1 GB-mo -> rounds UP to 11 -> 1 billable GB-mo
  const w1 = computeQuotaWindows("2027-01-20T12:00:00.000Z", 1);
  const p1 = makeGraphqlPayload(w1, { r2DailyPeakGb: 10.1, r2ObservedDays: 20 });
  const r1 = parseQuotaSnapshotResponse(p1, w1, SCOPE);
  assert(r1.ok);
  approx(r1.snapshot.r2.storage.gbMonth.runRateGbMonth, 10.1, 1e-9, "10.1 run rate");
  eq(r1.snapshot.r2.storage.gbMonth.roundedRunRateGbMonth, 11, "10.1 rounds UP to 11 before free tier");
  eq(r1.snapshot.r2.storage.gbMonth.roundedBillableRunRateGbMonth, 1, "11 - 10 free = 1 billable GB-mo");
  approx(r1.snapshot.r2.storage.gbMonth.accruedGbMonthSoFar, (10.1 * 20) / 30, 1e-9, "accrued = sum(daily peak)/30");

  // Case 2: exact 10.0 GB -> rounds to 10 -> 0 billable (no float ceil(10.000000000000002) bug)
  const p2 = makeGraphqlPayload(w1, { r2DailyPeakGb: 10, r2ObservedDays: 20 });
  const r2 = parseQuotaSnapshotResponse(p2, w1, SCOPE);
  assert(r2.ok);
  eq(r2.snapshot.r2.storage.gbMonth.roundedRunRateGbMonth, 10, "exact 10 GB stays 10");
  eq(r2.snapshot.r2.storage.gbMonth.roundedBillableRunRateGbMonth, 0, "exact 10 GB -> 0 billable");

  // Case 3: 0.5 GB -> rounds to 1 -> 0 billable
  const p3 = makeGraphqlPayload(w1, { r2DailyPeakGb: 0.5, r2ObservedDays: 5 });
  const r3 = parseQuotaSnapshotResponse(p3, w1, SCOPE);
  eq(r3.snapshot.r2.storage.gbMonth.roundedRunRateGbMonth, 1);
  eq(r3.snapshot.r2.storage.gbMonth.roundedBillableRunRateGbMonth, 0);

  // Case 4: no daily samples -> falls back to latest Standard bytes for run-rate, accrued null, observedDays 0
  const p4 = makeGraphqlPayload(w1, {});
  p4.data.viewer.accounts[0].r2StorageDaily = [];
  const r4 = parseQuotaSnapshotResponse(p4, w1, SCOPE);
  assert(r4.ok);
  eq(r4.snapshot.r2.storage.gbMonth.observedDays, 0);
  eq(r4.snapshot.r2.storage.gbMonth.accruedGbMonthSoFar, null);
  approx(r4.snapshot.r2.storage.gbMonth.runRateGbMonth, 0.081, 1e-12, "fallback to current standardBytes");
});

test("Parser: Workers µs->ms CPU units, sampling flag, exceededResources, cron & empty app window", () => {
  const w = computeQuotaWindows(T0, 1);
  const payload = makeGraphqlPayload(w, { workersSampleInterval: 1.357 });
  const res = parseQuotaSnapshotResponse(payload, w, SCOPE);
  assert(res.ok);
  const t = res.snapshot.workers.today;
  eq(t.requests, 815);
  eq(t.sampleInterval, 1.357);
  eq(t.byScriptRequestsSum, 815, "sum of per-script requests matches total");
  // cpuTimeUs = 800*2500 + 10*4000 + 5*10000 = 2,090,000 us -> 2,090 ms total, /815 avg
  approx(t.cpuTimeMsTotal, 2090, 1e-9, "cpuTimeUs / 1000 -> ms");
  approx(t.avgCpuMs, 2090 / 815, 1e-9, "avg CPU ms per invocation");
  approx(t.p50CpuMs, 2.1, 1e-9, "p50 cpuTimeP50 is µs -> 2.1 ms");
  approx(t.p99CpuMs, 8.4, 1e-9, "p99 cpuTimeP99 -> 8.4 ms");
  approx(t.maxCpuMs, 9.8, 1e-9, "max cpuTime -> 9.8 ms (all < 10ms Free CPU limit)");
  eq(t.exceededResources, 5, "exceededResources sums requests with status exceededResources");
  eq(t.cronRequests, 10, "cronRequests from eventType=cron");
  eq(t.app.requests, 810, "app requests = 800 fetch + 10 cron for APP_SCRIPT");
  eq(t.app.avgCpuMs > 0 && t.app.avgCpuMs < 10, true);
  // workersCycleApp returns [] when idle:
  payload.data.viewer.accounts[0].workersCycleApp = [];
  const res2 = parseQuotaSnapshotResponse(payload, w, SCOPE);
  assert(res2.ok);
  eq(res2.snapshot.workers.cycle.appRequests, 0, "empty workersCycleApp yields 0, never NaN");
  eq(res2.snapshot.workers.cycle.appCpuTimeMs, 0);
});

test("Parser: refuses partial/missing nodes, surfaces GraphQL errors, warns on truncation, redacts secrets", () => {
  const w = computeQuotaWindows(T0, 1);
  const base = makeGraphqlPayload(w);

  // GraphQL errors abort entire document even if data sibling is non-null
  const withErr = {
    ...base,
    errors: [{ message: `Field "badField" doesn't exist on type "account" for Bearer supersecrettoken123 and admin@example.com` }],
  };
  const rErr = parseQuotaSnapshotResponse(withErr, w, SCOPE);
  assert(!rErr.ok, "errors array must fail whole snapshot");
  assert(rErr.error.startsWith("GraphQL error:"), "error labeled GraphQL");
  assert(!rErr.error.includes("supersecrettoken123"), "bearer token redacted");
  assert(!rErr.error.includes("admin@example.com"), "email redacted in errors (redacted via email rule or not present)");
  assert(rErr.error.includes("[email redacted]"), "email replaced with [email redacted]");

  // Missing one node -> refuse to store partial data as zero
  const missing = makeGraphqlPayload(w, { omitNode: "r2P2" });
  const rMiss = parseQuotaSnapshotResponse(missing, w, SCOPE);
  assert(!rMiss.ok, "missing node must fail");
  assert(rMiss.error.includes("r2P2") && rMiss.error.includes("Refusing to store partial data as zero"), rMiss.error);

  // Empty accounts list -> token scope/permission message
  const noAcc = { data: { viewer: { accounts: [] } } };
  const rNoAcc = parseQuotaSnapshotResponse(noAcc, w, SCOPE);
  assert(!rNoAcc.ok && rNoAcc.error.includes("Account Analytics: Read"), rNoAcc.error);

  // Truncation detection: workersToday limit is 10 -> returning 10 groups triggers warning
  const trunc = makeGraphqlPayload(w);
  trunc.data.viewer.accounts[0].workersToday = Array.from({ length: 10 }, () => ({
    sum: { requests: 1, errors: 0, cpuTimeUs: 1000, subrequests: 1, clientDisconnects: 0 },
    max: { cpuTime: 1000, memoryUsageBytes: 1 },
    quantiles: { cpuTimeP50: 1, cpuTimeP99: 1 },
    avg: { sampleInterval: 1 },
  }));
  const rTrunc = parseQuotaSnapshotResponse(trunc, w, SCOPE);
  assert(rTrunc.ok, "truncation returns ok with warning");
  assert(rTrunc.snapshot.warnings.some((x) => x.includes("GraphQL group limit reached") && x.includes("workersToday")), "warning mentions workersToday limit");

  // R2 storage missing in 3h window -> standardBytes null (not 0), warning recorded
  const noR2 = makeGraphqlPayload(w);
  noR2.data.viewer.accounts[0].r2StorageLatest = [];
  const rNoR2 = parseQuotaSnapshotResponse(noR2, w, SCOPE);
  assert(rNoR2.ok);
  eq(rNoR2.snapshot.r2.storage.standardBytes, null, "missing R2 storage is null, not 0");
  assert(rNoR2.snapshot.warnings.some((x) => x.includes("R2 storage metric skipped")), "R2 skip warning present");

  // D1 sampleInterval > 1 on <=12d window -> warning emitted
  const d1Sampled = makeGraphqlPayload(w, { d1SampleInterval: 10 });
  const rD1S = parseQuotaSnapshotResponse(d1Sampled, w, SCOPE);
  assert(rD1S.snapshot.warnings.some((x) => x.includes("sampleInterval up to 10.00")), "D1 sample warning present");
});

/* ------------------------------------------------------------------------ */
/* PART B — runQuotaChecks integration, hysteresis, delivery & failures      */
/* ------------------------------------------------------------------------ */

/** Overrides workersToday.requests (and cpu) to an exact value for threshold tests. */
function payloadWithWorkersRequests(w, requests) {
  const p = makeGraphqlPayload(w, { workersRequests: Math.max(1, requests) });
  p.data.viewer.accounts[0].workersToday[0].sum.requests = requests;
  return p;
}

async function runWithPayload(db, envExtra, payload, nowIso, force = true, extraOpts = {}) {
  const capture = {};
  const fetchFn = makeOkFetchResponder(payload, capture);
  const res = await withFetch(fetchFn, () =>
    runQuotaChecks(
      { ...BASE_ENV, ...envExtra, DB: db },
      { force, now: nowIso, trigger: "cron", cronExpression: "*/15 * * * *", ...extraOpts },
    ),
  );
  return { res, capture };
}

test("not_configured: records status, seeds thresholds, still alerts on live meta.size_after app DB size", async () => {
  const db = createD1Shim();
  const env = { DATABASE_DRIVER: "d1", DB: db }; // no analytics token
  const r1 = await runQuotaChecks(env, { force: true, now: T0 });
  eq(r1.ok, false, "not_configured returns ok:false");
  eq(r1.reason, "not_configured");
  eq(r1.status, "not_configured");
  eq(db._state.batchCalls, 1, "not_configured sync state + seeds written in ONE batch");

  const state = await db.prepare("SELECT status, last_attempt_at, error_message FROM quota_sync_state WHERE id = 1").all();
  eq(state.results[0].status, "not_configured");
  eq(state.results[0].last_attempt_at, T0);
  assert(state.results[0].error_message.includes("CLOUDFLARE_ANALYTICS_API_TOKEN"), "reason names missing token");

  const seededThresholds = await scalar(db, "SELECT COUNT(*) FROM quota_thresholds");
  eq(seededThresholds, 9, "9 alertable metrics seeded with default thresholds");
  const errorsThreshold = await db.prepare("SELECT enabled FROM quota_thresholds WHERE metric_key = 'workers_errors_daily'").all();
  eq(Number(errorsThreshold.results[0].enabled), 0, "workers_errors_daily seeded disabled (opt-in)");

  // App DB size row persisted from meta.size_after even without analytics token.
  // Baseline SQLite size_after is small; override to 430 MB (86% of 500 MB) to cross 85%.
  db._state.sizeAfterOverride = 430_000_000;
  const r2 = await runQuotaChecks(env, { force: true, now: tPlus(T0, 120) });
  eq(r2.alertsTriggered, 1, "app DB size alert triggered at 86% without GraphQL token");
  eq(r2.notificationsSent, 0, "no external channels configured -> 0 sent");
  assert(r2.message.includes("meta.size_after"), "result notes meta.size_after path");

  const alertsRows = await db.prepare("SELECT metric_key, scope, service, threshold_pct, status, resolution_status, delivery_json FROM quota_alerts").all();
  eq(alertsRows.results.length, 1);
  const a = alertsRows.results[0];
  eq(a.metric_key, "d1_app_db_size_bytes");
  eq(a.scope, "app");
  eq(a.service, "D1");
  eq(Number(a.threshold_pct), 85);
  eq(a.status, "active");
  eq(a.resolution_status, "unresolved");
  const delivery = JSON.parse(a.delivery_json);
  eq(delivery.email.reason, "missing_resend_api_key");
  eq(delivery.webhook.reason, "not_configured");
  const notifEvents = await scalar(db, "SELECT COUNT(*) FROM quota_alert_events WHERE event_type = 'notification'");
  eq(notifEvents, 1, "notification outcome event recorded even when skipped");

  const dm = await db.prepare("SELECT used, quota, unit FROM quota_daily_metrics WHERE metric_key = 'd1_app_db_size_bytes'").all();
  eq(Number(dm.results[0].used), 430_000_000);
  eq(Number(dm.results[0].quota), 500_000_000);
  eq(dm.results[0].unit, "bytes");
});

test("Happy-path sync: 1 batch for all writes, snapshot <45KB, 60s TTL skip, peak_used MAX retention, env-only secrets", async () => {
  const db = createD1Shim();
  const w = computeQuotaWindows(T0, 1);
  let payload = payloadWithWorkersRequests(w, 10_000);
  // Process.env has NO tokens -> proves env.X is read (cron before first fetch).
  for (const k of ENV_KEYS) delete process.env[k];

  const capture = {};
  const r1 = await withFetch(makeOkFetchResponder(() => payload, capture), () =>
    runQuotaChecks(
      { ...BASE_ENV, ...EMAIL_ENV, DB: db },
      { force: false, trigger: "cron", cronExpression: "*/15 * * * *", now: T0 },
    ),
  );
  assert(r1.ok, r1.message);
  eq(r1.status, "ok");
  eq(capture.graphqlCalls, 1, "one GraphQL fetch per sync");
  eq(capture.lastGraphqlAuth, `Bearer ${BASE_ENV.CLOUDFLARE_ANALYTICS_API_TOKEN}`, "Authorization Bearer header from env");
  eq(capture.lastGraphqlBody.variables.accountTag, BASE_ENV.CLOUDFLARE_ACCOUNT_ID);
  eq(capture.lastGraphqlBody.variables.p3To, w.nowIso, "upper bound variable p3To = now");
  eq(db._state.batchCalls, 1, "exactly ONE db.batch() for sync writes (no alerts -> no delivery batch)");
  eq((capture.emails ?? []).length, 0, "no email below thresholds");

  const st = await db.prepare("SELECT details_json, status, data_as_of, window_start, window_end FROM quota_sync_state WHERE id = 1").all();
  const jsonBytes = Buffer.byteLength(st.results[0].details_json, "utf8");
  assert(jsonBytes < 45_000, `details_json must be <45KB, got ${jsonBytes}`);
  eq(st.results[0].status, "ok");

  // Non-forced run <60s later skipped by TTL (no extra GraphQL fetch, no batch).
  const rSkip = await withFetch(makeOkFetchResponder(() => payload, capture), () =>
    runQuotaChecks({ ...BASE_ENV, DB: db }, { force: false, now: tPlus(T0, 30) }),
  );
  eq(rSkip.ok, true);
  eq(rSkip.skipped, true);
  eq(rSkip.reason, "ttl_not_elapsed");
  eq(capture.graphqlCalls, 1, "TTL skip prevents extra GraphQL call");

  // Peak_used tracking: 10,000 -> 80,000 -> 40,000 requests today.
  payload = payloadWithWorkersRequests(w, 80_000); // 80% of 100k -> alert triggers! Let's use below 50% to test peak without alert noise:
  payload = payloadWithWorkersRequests(w, 40_000); // 40% (<50)
  await runWithPayload(db, EMAIL_ENV, payload, tPlus(T0, 120));
  payload = payloadWithWorkersRequests(w, 49_000); // 49% -> still below 50 threshold, peak = 49,000
  await runWithPayload(db, EMAIL_ENV, payload, tPlus(T0, 240));
  payload = payloadWithWorkersRequests(w, 20_000); // 20% -> used drops, peak stays 49,000
  await runWithPayload(db, EMAIL_ENV, payload, tPlus(T0, 360));
  const dm = await db.prepare("SELECT used, peak_used FROM quota_daily_metrics WHERE metric_key = 'workers_requests_daily' AND scope = 'account'").all();
  eq(Number(dm.results[0].used), 20_000, "current used updated");
  eq(Number(dm.results[0].peak_used), 49_000, "peak_used retains daily max");
});

test("Hysteresis lifecycle: trigger 50% -> dedupe -> band hold -> recover below 45% -> retrigger <24h -> escalate/ack reopen -> step-down no-notify -> idempotent resolve", async () => {
  const db = createD1Shim();
  const env = { ...BASE_ENV, ...EMAIL_ENV };
  const w = computeQuotaWindows(T0, 1);
  const stateForWorkersAlert = async () => {
    const r = await db
      .prepare("SELECT * FROM quota_alerts WHERE metric_key = 'workers_requests_daily' AND resolution_status = 'unresolved' ORDER BY created_at DESC")
      .all();
    return r.results;
  };
  const countWorkersAlerts = () =>
    scalar(db, "SELECT COUNT(*) FROM quota_alerts WHERE metric_key = 'workers_requests_daily'");
  const eventsFor = async (alertId, type = null) => {
    const rows = (await db.prepare("SELECT event_type, message FROM quota_alert_events WHERE alert_id = ?1 ORDER BY rowid ASC").bind(alertId).all()).results;
    return type ? rows.filter((r) => r.event_type === type) : rows;
  };

  // 1. 49% -> nothing
  let step = await runWithPayload(db, env, payloadWithWorkersRequests(w, 49_000), tPlus(T0, 0));
  eq(step.res.alertsTriggered, 0);

  // 2. 50% exactly -> triggers at 50 (boundary inclusive), 1 row, event triggered, 1 email + 1 webhook
  step = await runWithPayload(db, env, payloadWithWorkersRequests(w, 50_000), tPlus(T0, 60));
  eq(step.res.alertsTriggered, 1, "50% exactly triggers 50% level");
  eq(step.res.notificationsSent, 2, "email + webhook both delivered -> notificationsSent=2");
  eq(step.capture.emails.length, 1);
  eq(step.capture.webhooks.length, 1);
  assert(Array.isArray(step.capture.emails[0].to), "Resend `to` is array");
  eq(step.capture.emails[0].to.length, 2, "2 recipients from ALERT_EMAIL_TO");
  assert(!JSON.stringify(step.capture.webhooks[0].body).includes("owner1@example.com"), "webhook body has no recipient emails");
  eq(step.capture.webhooks[0].headers.Authorization, "Bearer wh-secret-token", "webhook Bearer token header");
  let open = await stateForWorkersAlert();
  eq(open.length, 1);
  const alertId = open[0].id;
  eq(Number(open[0].threshold_pct), 50);
  eq(open[0].severity, "info");
  eq((await eventsFor(alertId, "triggered")).length, 1, "initial event is 'triggered'");

  // 3. Dedupe: 55% then 51% then 46% (inside 50% +- hysteresis band) -> no new alerts/events/emails
  for (const [i, req] of [55_000, 51_000, 46_000].entries()) {
    step = await runWithPayload(db, env, payloadWithWorkersRequests(w, req), tPlus(T0, 120 * (i + 1)));
    eq(step.res.alertsTriggered, 0, "no new alert on dedupe step");
    eq(step.res.alertsEscalated, 0);
    eq(step.res.alertsRecovered, 0);
    eq(step.res.notificationsSent, 0, "no external notification during band hold");
    eq((step.capture.emails ?? []).length, 0, "no duplicate email during band hold");
    eq((step.capture.webhooks ?? []).length, 0, "no duplicate webhook during band hold");
  }
  open = await stateForWorkersAlert();
  eq(open.length, 1, "still ONE unresolved row (deduped by updating in place)");
  eq(Number(open[0].threshold_pct), 50, "threshold unchanged inside band");
  const nonDeliveryEvents = (await eventsFor(alertId)).filter((e) => e.event_type !== "notification");
  eq(nonDeliveryEvents.length, 1, "only 1 lifecycle event after band hold (dedupe writes no events)");

  // 4. Drop to 44.9% (< 50 - 5 = 45) -> auto-recover + recovery notification
  step = await runWithPayload(db, env, payloadWithWorkersRequests(w, 44_900), tPlus(T0, 600));
  eq(step.res.alertsRecovered, 1, "recovers below 45% hysteresis floor");
  eq(step.res.notificationsSent, 2, "recovery sends notification");
  const resolvedRow = (await db.prepare("SELECT status, resolution_status, resolved_by, resolution_note, resolved_at FROM quota_alerts WHERE id = ?1").bind(alertId).all()).results[0];
  eq(resolvedRow.status, "resolved");
  eq(resolvedRow.resolution_status, "resolved");
  eq(resolvedRow.resolved_by, "system");
  assert(resolvedRow.resolved_at && resolvedRow.resolution_note.includes("Auto-recovered"), "resolution metadata populated");
  eq((await eventsFor(alertId, "recovered")).length, 1);

  // 5. Retrigger within 24h at 52% -> NEW alert row, event type 'retriggered', history preserved
  step = await runWithPayload(db, env, payloadWithWorkersRequests(w, 52_000), tPlus(T0, 900));
  eq(step.res.alertsTriggered, 1, "retrigger creates a new incident row");
  eq(await countWorkersAlerts(), 2, "2 rows total for metric (1 resolved history + 1 active)");
  open = await stateForWorkersAlert();
  eq(open.length, 1);
  const alertId2 = open[0].id;
  assert(alertId2 !== alertId, "new incident has new id");
  eq((await eventsFor(alertId2, "retriggered")).length, 1, "event marked 'retriggered' because resolved within 24h");
  eq((await eventsFor(alertId2, "triggered")).length, 0, "not marked plain triggered");

  // 6. Acknowledge -> idempotent on second ack (no duplicate event, no email)
  const ack1 = await acknowledgeAlert(alertId2, "super@indtecexpo.com", { db, now: tPlus(T0, 1000) });
  eq(ack1.ok, true);
  eq(ack1.changed, true);
  eq(ack1.alert.status, "acknowledged");
  const ack2 = await acknowledgeAlert(alertId2, "super@indtecexpo.com", { db, now: tPlus(T0, 1010) });
  eq(ack2.ok, true);
  eq(ack2.changed, false, "second ack is idempotent");
  eq((await eventsFor(alertId2, "acknowledged")).length, 1, "only 1 acknowledged event");

  // 7. Escalate at 73% -> SAME row, threshold_pct 70, reopens ack to 'active' & clears ack fields
  const emailsBeforeEsc = (await db._sqlite.prepare("SELECT COUNT(*) AS c FROM quota_alert_events WHERE event_type='escalated'").get()).c;
  void emailsBeforeEsc;
  const capBeforeEsc = { n: 0 };
  step = await withFetch(async (url) => {
    if (url.includes("graphql")) {
      const p = payloadWithWorkersRequests(w, 73_000);
      return { ok: true, status: 200, json: async () => p };
    }
    capBeforeEsc.n++;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }, () => runQuotaChecks({ ...env, DB: db }, { force: true, now: tPlus(T0, 1200) }));
  eq(step.alertsEscalated, 1, "escalated count 1");
  eq(capBeforeEsc.n, 2, "escalation sent 1 email + 1 webhook");
  open = await stateForWorkersAlert();
  eq(open.length, 1, "escalation updates existing alert in place (no new row)");
  eq(open[0].id, alertId2);
  eq(Number(open[0].threshold_pct), 70);
  eq(open[0].status, "active", "escalation reopens acknowledged alert to active");
  eq(open[0].acknowledged_at, null, "ack timestamp cleared on reopen");
  eq((await eventsFor(alertId2, "escalated")).length, 1);

  // 8. Multi-level jump 73% -> 97% -> highest crossed level 95 (not 100, not sequential 85)
  step = await runWithPayload(db, env, payloadWithWorkersRequests(w, 97_000), tPlus(T0, 1300));
  eq(step.res.alertsEscalated, 1);
  open = await stateForWorkersAlert();
  eq(Number(open[0].threshold_pct), 95, "jumps straight to highest crossed level 95");
  eq(open[0].severity, "critical", "95% maps to critical severity");

  // 9. Hysteresis strict boundary: drop from 95% to exactly 90.0% (95 - 5 = 90) -> NOT stepped down yet
  step = await runWithPayload(db, env, payloadWithWorkersRequests(w, 90_000), tPlus(T0, 1400));
  eq(step.res.alertsUpdated, 1, "touch_usage inside band at exact 90 boundary");
  open = await stateForWorkersAlert();
  eq(Number(open[0].threshold_pct), 95, "threshold stays 95 at exact hysteresis boundary 90.0");

  // 10. Step down below 90% (e.g. 89.5% -> crossed 85, and 89.5 < 90): NO external notification, preserves ack
  await acknowledgeAlert(alertId2, "admin@indtecexpo.com", { db, now: tPlus(T0, 1450) });
  const emailsBeforeStep = await scalar(db, "SELECT COUNT(*) FROM quota_alert_events WHERE event_type = 'notification'");
  const runStepDown = await withFetch(async (url) => {
    if (url.includes("graphql")) return { ok: true, status: 200, json: async () => payloadWithWorkersRequests(w, 89_500) };
    throw new Error("External notification must NOT fire on step_down!");
  }, () => runQuotaChecks({ ...env, DB: db }, { force: true, now: tPlus(T0, 1500) }));
  eq(runStepDown.ok, true);
  eq(runStepDown.alertsUpdated, 1, "step_down counted in alertsUpdated (not trigger/escalate/recover)");
  open = await stateForWorkersAlert();
  eq(Number(open[0].threshold_pct), 85, "stepped down from 95 to 85");
  eq(open[0].status, "acknowledged", "step-down preserves acknowledged status");
  eq(open[0].acknowledged_by, "admin@indtecexpo.com", "step-down preserves acknowledged_by");
  eq((await eventsFor(alertId2, "note")).length, 1, "step-down recorded as 'note' event");
  eq(Number(await scalar(db, "SELECT COUNT(*) FROM quota_alert_events WHERE event_type = 'notification'")), Number(emailsBeforeStep), "step-down created zero notification events");

  // 11. Manual resolve: sets fields, event 'resolved', NO external notification; idempotent on repeat
  let externalCalled = 0;
  const rManual1 = await withFetch(async () => {
    externalCalled++;
    throw new Error("Manual resolve must not send external notifications");
  }, () => resolveAlert(alertId2, "Confirmed traffic spike ended", "admin@indtecexpo.com", { db, now: tPlus(T0, 1600) }));
  eq(rManual1.ok, true);
  eq(rManual1.changed, true);
  eq(rManual1.alert.status, "resolved");
  eq(rManual1.alert.resolutionStatus, "resolved");
  eq(rManual1.alert.resolutionNote, "Confirmed traffic spike ended");
  eq(externalCalled, 0);
  const rManual2 = await resolveAlert(alertId2, "Another note", "other@indtecexpo.com", { db, now: tPlus(T0, 1610) });
  eq(rManual2.ok, true);
  eq(rManual2.changed, false, "second resolve idempotent");
  eq((await eventsFor(alertId2, "resolved")).length, 1, "only 1 resolved event");

  // 12. Acknowledge on resolved alert -> rejected 409, no change, no event
  const ackResolved = await acknowledgeAlert(alertId2, "admin@indtecexpo.com", { db, now: tPlus(T0, 1620) });
  eq(ackResolved.ok, false);
  eq(ackResolved.status, 409);
  eq(ackResolved.changed, false);
  eq((await eventsFor(alertId2, "acknowledged")).length, 2, "no new acknowledged event after resolve (earlier 2 acks)");
  eq((await eventsFor(alertId2, "resolved")).length, 1, "still 1 resolved event");

  // 13. Manual resolution then immediate re-spike within 24h -> 'retriggered' (not 'triggered')
  await runWithPayload(db, env, payloadWithWorkersRequests(w, 51_000), tPlus(T0, 1700));
  open = await stateForWorkersAlert();
  eq(open.length, 1);
  eq((await eventsFor(open[0].id, "retriggered")).length, 1, "manual resolve + re-cross within 24h triggers retriggered");

  // 14. Retrigger AFTER >24h from last resolution -> plain 'triggered'
  await resolveAlert(open[0].id, "Resolve to test 24h window expiry", "admin@indtecexpo.com", { db, now: tPlus(T0, 1800) });
  // First recover to below 45%? Threshold is 50; use 10% run while no unresolved alert -> nothing happens.
  await runWithPayload(db, env, payloadWithWorkersRequests(w, 10_000), tPlus(T0, 2000));
  await runWithPayload(db, env, payloadWithWorkersRequests(w, 51_000), tPlus(T0, 1800 + 25 * 3600)); // 25h later
  open = await stateForWorkersAlert();
  eq((await eventsFor(open[0].id, "triggered")).length, 1, "after 24h window -> plain triggered");
  eq((await eventsFor(open[0].id, "retriggered")).length, 0, "no retriggered after 24h");
});

test("Threshold updates: strict validation, atomic rejection, non-alertable blocked, disabled respected, opt-in worker_errors works", async () => {
  const db = createD1Shim();
  const env = { ...BASE_ENV, ...EMAIL_ENV };
  // Seed defaults via one sync
  await runWithPayload(db, env, payloadWithWorkersRequests(computeQuotaWindows(T0, 1), 1000), T0);

  const badPayloads = [
    [],
    "not-an-array",
    [{ metricKey: "unknown_metric", t50: 50, t70: 70, t85: 85, t95: 95, t100: 100, enabled: true }],
    [{ metricKey: "r2_storage_bytes", t50: 50, t70: 70, t85: 85, t95: 95, t100: 100, enabled: true }], // non-alertable
    [{ metricKey: "d1_rows_read_daily", t50: 80, t70: 70, t85: 85, t95: 95, t100: 100, enabled: true }], // decreasing
    [{ metricKey: "d1_rows_read_daily", t50: 0, t70: 70, t85: 85, t95: 95, t100: 100, enabled: true }], // <1
    [{ metricKey: "d1_rows_read_daily", t50: 50, t70: 70, t85: 85, t95: 95, t100: 1001, enabled: true }], // >1000
    [{ metricKey: "d1_rows_read_daily", t50: NaN, t70: 70, t85: 85, t95: 95, t100: 100, enabled: true }],
    [{ metricKey: "d1_rows_read_daily", t50: 50, t70: 70, t85: 85, t95: 95, t100: 100, enabled: "yes" }],
    [
      { metricKey: "d1_rows_read_daily", t50: 50, t70: 70, t85: 85, t95: 95, t100: 100, enabled: true },
      { metricKey: "d1_rows_read_daily", t50: 60, t70: 70, t85: 85, t95: 95, t100: 100, enabled: true },
    ], // duplicate keys
    // Atomicity check: first entry valid, second invalid -> NOTHING written
    [
      { metricKey: "d1_rows_read_daily", t50: 10, t70: 20, t85: 30, t95: 40, t100: 50, enabled: true },
      { metricKey: "d1_rows_written_daily", t50: 90, t70: 20, t85: 30, t95: 40, t100: 50, enabled: true },
    ],
  ];
  const beforeCount = await scalar(db, "SELECT COUNT(*) FROM quota_thresholds");
  for (const [i, bad] of badPayloads.entries()) {
    const r = await updateThresholds(bad, "super@indtecexpo.com", { db, now: tPlus(T0, i * 10) });
    eq(r.ok, false, `invalid payload #${i} rejected`);
  }
  eq(Number(await scalar(db, "SELECT COUNT(*) FROM quota_thresholds")), Number(beforeCount), "threshold count unchanged");
  const unchanged = await db.prepare("SELECT t50 FROM quota_thresholds WHERE metric_key = 'd1_rows_read_daily'").all();
  eq(Number(unchanged.results[0].t50), 50, "atomic rejection prevented partial write of first valid row");

  // Valid update: disable workers_requests_daily alerts, enable workers_errors_daily
  const okUpd = await updateThresholds(
    [
      { metricKey: "workers_requests_daily", t50: 50, t70: 70, t85: 85, t95: 95, t100: 100, enabled: false },
      { metricKey: "workers_errors_daily", t50: 1, t70: 2, t85: 3, t95: 4, t100: 5, enabled: true },
    ],
    "super@indtecexpo.com",
    { db, now: tPlus(T0, 500) },
  );
  assert(okUpd.ok, okUpd.message);
  eq(okUpd.thresholds.length, 9, "all 9 alertable metrics returned");

  // Even with 99,000 requests (99%) no alert because disabled; but errors >=1% of 100k (=1000) triggers worker_errors
  const w = computeQuotaWindows(T0, 1);
  const p = payloadWithWorkersRequests(w, 99_000);
  // Set errors to 2,000 (2% of 100,000 -> crosses t70=2%? 2% >= t50=1 and t70=2 -> highest crossed = 2? 2% >= 2 yes!)
  p.data.viewer.accounts[0].workersToday[0].sum.errors = 2_500; // 2.5% -> crosses t70=2
  const run = await runWithPayload(db, env, p, tPlus(T0, 700));
  eq(run.res.alertsTriggered, 1, "only enabled worker_errors metric triggered");
  const rows = await db.prepare("SELECT metric_key, alert_type, threshold_pct FROM quota_alerts WHERE resolution_status = 'unresolved'").all();
  eq(rows.results.length, 1);
  eq(rows.results[0].metric_key, "workers_errors_daily");
  eq(rows.results[0].alert_type, "worker_errors");
  eq(Number(rows.results[0].threshold_pct), 2);
});

test("Failure modes: HTTP 500, GraphQL errors, missing node, network throw — never throw, preserve last-good & never false-recover, redact secrets", async () => {
  const db = createD1Shim();
  const env = { ...BASE_ENV, ...EMAIL_ENV };
  const w = computeQuotaWindows(T0, 1);

  // Establish healthy baseline with an active alert at 60% (workers requests)
  const r0 = await runWithPayload(db, env, payloadWithWorkersRequests(w, 60_000), T0);
  assert(r0.res.ok);
  eq(r0.res.alertsTriggered, 1);
  const prevState = await db.prepare("SELECT last_success_at, details_json FROM quota_sync_state WHERE id = 1").all();
  const prevSuccess = prevState.results[0].last_success_at;

  // (a) HTTP 500 -> status error, last_success_at preserved, existing alert NOT auto-recovered
  const rHttp = await withFetch(async (url) => {
    if (url.includes("graphql")) return { ok: false, status: 500, statusText: "Internal Server Error", json: async () => ({}) };
    throw new Error("No external delivery expected on failed sync");
  }, () => runQuotaChecks({ ...env, DB: db }, { force: true, now: tPlus(T0, 120) }));
  eq(rHttp.ok, false);
  eq(rHttp.status, "error");
  eq(rHttp.reason, "graphql_error");
  eq(rHttp.alertsRecovered, 0);
  const sHttp = (await db.prepare("SELECT status, last_success_at, error_message FROM quota_sync_state WHERE id = 1").all()).results[0];
  eq(sHttp.status, "error");
  eq(sHttp.last_success_at, prevSuccess, "last_success_at preserved on error");
  assert(sHttp.error_message.includes("HTTP 500"), "error message includes HTTP 500");
  eq(await scalar(db, "SELECT COUNT(*) FROM quota_alerts WHERE resolution_status = 'unresolved'"), 1, "unresolved alert survives failed sync");

  // (b) GraphQL error array containing token + email -> sanitized in DB, no auto-recovery
  const rGqlErr = await withFetch(async (url) => {
    if (url.includes("graphql")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ errors: [{ message: "Denied for Bearer abc123SECRETtoken and victim@corp.com" }], data: null }),
      };
    }
    throw new Error("no notify");
  }, () => runQuotaChecks({ ...env, DB: db }, { force: true, now: tPlus(T0, 240) }));
  eq(rGqlErr.ok, false);
  const sGql = (await db.prepare("SELECT error_message FROM quota_sync_state WHERE id = 1").all()).results[0];
  assert(!sGql.error_message.includes("abc123SECRETtoken"), "token redacted in stored error");
  assert(!sGql.error_message.includes("victim@corp.com"), "email redacted in stored error");
  assert(sGql.error_message.includes("Bearer [redacted]"), "redaction marker present");

  // (c) Missing node in data -> fails closed (never treated as 0 usage)
  const missingPayload = makeGraphqlPayload(w, { omitNode: "d1P3" });
  const rMiss = await withFetch(makeOkFetchResponder(missingPayload), () =>
    runQuotaChecks({ ...env, DB: db }, { force: true, now: tPlus(T0, 360) }),
  );
  eq(rMiss.ok, false);
  eq(rMiss.status, "error");
  assert(rMiss.message.includes("Refusing to store partial data as zero"), rMiss.message);

  // (d) fetch throws network TypeError -> never rejects runQuotaChecks
  const rNet = await withFetch(async (url) => {
    if (url.includes("graphql")) throw new TypeError("fetch failed: network unreachable");
    throw new Error("no notify");
  }, () => runQuotaChecks({ ...env, DB: db }, { force: true, now: tPlus(T0, 480) }));
  eq(rNet.ok, false);
  eq(rNet.reason, "graphql_error");
  assert(rNet.message.includes("network unreachable"));

  // After failed syncs, low real usage on next SUCCESSFUL sync recovers cleanly (proving no stuck state)
  const rRecover = await runWithPayload(db, env, payloadWithWorkersRequests(w, 1000), tPlus(T0, 600));
  eq(rRecover.res.ok, true);
  eq(rRecover.res.alertsRecovered, 1, "recovers once real low reading arrives on healthy sync");
  eq(rRecover.res.status ?? "ok", "ok");

  // (e) Delivery failures (Resend HTTP 500 + webhook network throw) never fail a successful sync
  const rDelivFail = await withFetch(async (url) => {
    if (url.includes("graphql")) return { ok: true, status: 200, json: async () => payloadWithWorkersRequests(w, 88_000) };
    if (url === "https://api.resend.com/emails") return { ok: false, status: 500, json: async () => ({}) };
    throw new Error("ECONNREFUSED webhook");
  }, () => runQuotaChecks({ ...env, DB: db }, { force: true, now: tPlus(T0, 720) }));
  eq(rDelivFail.ok, true, "D1 sync still succeeds when external delivery fails");
  eq(rDelivFail.notificationsSent, 0);
  const delivAlert = (await db.prepare("SELECT delivery_json FROM quota_alerts WHERE resolution_status = 'unresolved' ORDER BY created_at DESC LIMIT 1").all()).results[0];
  const dj = JSON.parse(delivAlert.delivery_json);
  eq(dj.email.ok, false);
  eq(dj.email.reason, "http_500");
  eq(dj.webhook.ok, false);
  eq(dj.webhook.reason, "network_error");
  assert(!delivAlert.delivery_json.includes("owner1@example.com"), "delivery_json never stores recipient emails");

  // (f) RESEND_API_KEY without NOTIFICATION_FROM -> reason 'missing_from', Resend fetch NOT called
  let resendCalled = 0;
  const rNoFrom = await withFetch(async (url) => {
    if (url.includes("graphql")) return { ok: true, status: 200, json: async () => payloadWithWorkersRequests(w, 96_000) };
    if (url === "https://api.resend.com/emails") {
      resendCalled++;
      return { ok: true, status: 200 };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  }, () =>
    runQuotaChecks(
      { ...BASE_ENV, RESEND_API_KEY: "re_key_only", NOTIFICATION_WEBHOOK_URL: "https://hooks.example.com/x", DB: db },
      { force: true, now: tPlus(T0, 840) },
    ),
  );
  eq(rNoFrom.ok, true);
  eq(resendCalled, 0, "Resend not called when NOTIFICATION_FROM missing");
  const dj2 = JSON.parse((await db.prepare("SELECT delivery_json FROM quota_alerts WHERE resolution_status = 'unresolved' ORDER BY created_at DESC LIMIT 1").all()).results[0].delivery_json);
  eq(dj2.email.reason, "missing_from");
});

test("Recipient fallback: ALERT_EMAIL_TO unset -> active admin/superadmin only (excludes staff & disabled admins), no address leakage", async () => {
  const db = createD1Shim();
  const ins = async (id, email, role, disabledAt) =>
    db.prepare("INSERT INTO admin_users (id, email, name, role, password_hash, created_at, disabled_at) VALUES (?1, ?2, ?3, ?4, 'x', ?5, ?6)")
      .bind(id, email, id, role, T0, disabledAt).run();
  await ins("u1", "admin1@indtecexpo.com", "admin", null);
  await ins("u2", "super@indtecexpo.com", "superadmin", null);
  await ins("u3", "staff@indtecexpo.com", "staff", null);
  await ins("u4", "disabled-admin@indtecexpo.com", "admin", T0);

  const envNoTo = {
    ...BASE_ENV,
    RESEND_API_KEY: "re_test",
    NOTIFICATION_FROM: "Alerts <alerts@indtecexpo.com>",
    DB: db,
  };
  const w = computeQuotaWindows(T0, 1);
  const cap = {};
  await withFetch(makeOkFetchResponder(payloadWithWorkersRequests(w, 60_000), cap), () =>
    runQuotaChecks(envNoTo, { force: true, now: T0 }),
  );
  eq(cap.emails.length, 1);
  const to = cap.emails[0].to.slice().sort();
  assert(JSON.stringify(to) === JSON.stringify(["admin1@indtecexpo.com", "super@indtecexpo.com"]), `fallback recipients mismatch: ${JSON.stringify(to)}`);
  const dj = (await db.prepare("SELECT delivery_json FROM quota_alerts LIMIT 1").all()).results[0].delivery_json;
  assert(!dj.includes("admin1@indtecexpo.com") && !dj.includes("super@indtecexpo.com"), "stored delivery_json has no email addresses");
});

test("Atomic batch rollback on injected failure (nothing partially committed, no notification before commit) + sequential .run() fallback", async () => {
  const db = createD1Shim();
  const w = computeQuotaWindows(T0, 1);
  // Inject failure on alert insert AFTER metric upserts & sync state upsert were queued in batch
  db._state.failOnSql = (sql) => (sql.includes("INSERT INTO quota_alerts") ? "Simulated D1 disk I/O error on alert insert" : null);
  let outbound = 0;
  const rAtomic = await withFetch(async (url) => {
    if (url.includes("graphql")) return { ok: true, status: 200, json: async () => payloadWithWorkersRequests(w, 60_000) };
    outbound++;
    return { ok: true, status: 200, json: async () => ({}) };
  }, () => runQuotaChecks({ ...BASE_ENV, ...EMAIL_ENV, DB: db }, { force: true, now: T0 }));

  eq(rAtomic.ok, false);
  eq(rAtomic.reason, "d1_write_failed");
  assert(rAtomic.message.includes("rolled back"), rAtomic.message);
  eq(outbound, 0, "NO email/webhook sent when D1 batch rolled back");
  eq(await scalar(db, "SELECT COUNT(*) FROM quota_alerts"), 0, "no partial alert rows left behind");
  eq(await scalar(db, "SELECT COUNT(*) FROM quota_daily_metrics"), 0, "metric upserts rolled back too (atomic batch)");
  eq(await scalar(db, "SELECT COUNT(*) FROM quota_thresholds"), 0, "even threshold seed statements inside the batch rolled back atomically on fresh DB");

  // After clearing the injected fault, the next run commits seeds + metrics + alerts atomically.
  db._state.failOnSql = null;
  const rAfterHeal = await withFetch(async (url) => {
    if (url.includes("graphql")) return { ok: true, status: 200, json: async () => payloadWithWorkersRequests(w, 60_000) };
    return { ok: true, status: 200, json: async () => ({}) };
  }, () => runQuotaChecks({ ...BASE_ENV, ...EMAIL_ENV, DB: db }, { force: true, now: T0 }));
  assert(rAfterHeal.ok, rAfterHeal.message);
  eq(await scalar(db, "SELECT COUNT(*) FROM quota_thresholds WHERE t50 = 50"), 9, "9 default threshold seeds committed once healthy");

  // Sequential fallback on binding without batch()
  const dbSeq = createD1Shim({ withBatch: false });
  eq(typeof dbSeq.batch, "undefined");
  const rSeq = await runWithPayload(dbSeq, {}, payloadWithWorkersRequests(w, 10_000), T0);
  assert(rSeq.res.ok, rSeq.res.message);
  assert((await scalar(dbSeq, "SELECT COUNT(*) FROM quota_daily_metrics")) > 0, "sequential fallback persisted daily metrics");

  // Sequential failure message is honest (does not claim rollback)
  dbSeq._state.failOnSql = (sql) => (sql.includes("INSERT INTO quota_daily_metrics") ? "Sequential failure" : null);
  const rSeqFail = await runWithPayload(dbSeq, {}, payloadWithWorkersRequests(w, 20_000), tPlus(T0, 200));
  eq(rSeqFail.res.ok, false);
  eq(rSeqFail.res.reason, "d1_write_failed");
  assert(rSeqFail.res.message.includes("sequential") && !rSeqFail.res.message.includes("no partial commits"), rSeqFail.res.message);
});

test("getUsageSnapshot: live meta.size_after on every render with ZERO GraphQL calls, bounded rows, schema-missing & no-D1 handling", async () => {
  const db = createD1Shim();
  const env = { ...BASE_ENV, DB: db };
  await runWithPayload(db, {}, payloadWithWorkersRequests(computeQuotaWindows(T0, 1), 25_000), T0);

  let graphqlCalls = 0;
  const usage1 = await withFetch(async () => {
    graphqlCalls++;
    throw new Error("getUsageSnapshot must never call external network APIs on page render!");
  }, () => getUsageSnapshot({ db, env, now: tPlus(T0, 5000) }));
  assert(usage1.ok);
  assert(usage1.monitoringAvailable);
  eq(graphqlCalls, 0);
  eq(usage1.cards.length, QUOTA_METRICS.length);
  eq(usage1.cards.length, 10);
  eq(usage1.appDbSizeBytes, db._state.sizeAfterOverride ?? usage1.appDbSizeBytes);

  const cardBefore = usage1.cards.find((c) => c.def.key === "d1_app_db_size_bytes");
  assert(cardBefore && cardBefore.used > 0 && cardBefore.used === usage1.appDbSizeBytes, "app db card uses live size");
  const workersCard = usage1.cards.find((c) => c.def.key === "workers_requests_daily");
  eq(workersCard.used, 25_000, "workers requests card from last sync");
  eq(workersCard.warningStatus, "normal");
  eq(workersCard.quota, 100_000);
  eq(workersCard.remaining, 75_000);
  assert(Array.isArray(workersCard.history) && workersCard.history.length === 1, "daily history populated");
  assert(usage1.sync.lastAttemptAt && usage1.sync.dataAsOf, "sync timestamps present");

  // Change live DB size without syncing -> card reflects live size immediately.
  db._state.sizeAfterOverride = 260_000_000; // 52% of 500MB -> info warning status (>=50%)
  const usage2 = await getUsageSnapshot({ db, env, now: tPlus(T0, 6000) });
  const cardAfter = usage2.cards.find((c) => c.def.key === "d1_app_db_size_bytes");
  eq(cardAfter.used, 260_000_000, "live size reflects new meta.size_after without sync");
  eq(cardAfter.warningStatus, "info", "52% maps to info (>=50%)");
  approx(cardAfter.usagePct, 52, 1e-9);

  // Schema missing (fresh DB with only 0001, no 0002 tables)
  const dbNoMon = createD1Shim({ applyMigrations: false });
  dbNoMon._sqlite.exec(fs.readFileSync(path.join(REPO_ROOT, "database", "migrations", "0001_init.sql"), "utf8"));
  const uMissing = await getUsageSnapshot({ db: dbNoMon, env });
  eq(uMissing.ok, true);
  eq(uMissing.schemaMissing, true);
  eq(uMissing.monitoringAvailable, false);
  assert(uMissing.unavailableReason.includes("0002_monitoring_and_cache.sql"));

  // No D1 binding
  const uNoD1 = await getUsageSnapshot({ db: null, env: { DATABASE_DRIVER: "d1" } });
  eq(uNoD1.d1Bound, false);
  eq(uNoD1.monitoringAvailable, false);
  assert(uNoD1.unavailableReason.includes("D1 binding"));
});

test("createTestAlert + getAlerts pagination/filters/injection safety", async () => {
  const db = createD1Shim();
  const env = { ...BASE_ENV, ...EMAIL_ENV, DB: db };

  const cap = {};
  const t1 = await withFetch(makeOkFetchResponder(makeGraphqlPayload(computeQuotaWindows(T0, 1)), cap), () =>
    createTestAlert("superadmin@indtecexpo.com", { env, db, now: T0 }),
  );
  assert(t1.ok, t1.message);
  eq(t1.deliveryOk, true);
  eq(t1.delivery.email.ok, true);
  eq(t1.delivery.webhook.ok, true);
  eq(cap.emails.length, 1);
  eq(cap.webhooks.length, 1);
  eq(cap.webhooks[0].body.alerts[0].kind, "test");

  // Test alert when external channels unconfigured -> still stored on dashboard, ok:true, deliveryOk:false
  const t2 = await createTestAlert("superadmin@indtecexpo.com", { env: { DB: db }, db, now: tPlus(T0, 60) });
  assert(t2.ok);
  eq(t2.deliveryOk, false);
  assert(t2.message.includes("RESEND_API_KEY"), t2.message);

  // Seed D1 and R2 alerts via low custom thresholds so filters have variety
  await updateThresholds(
    [
      { metricKey: "d1_rows_read_daily", t50: 1, t70: 2, t85: 3, t95: 4, t100: 5, enabled: true },
      { metricKey: "r2_class_a_month", t50: 1, t70: 2, t85: 3, t95: 4, t100: 5, enabled: true },
    ],
    "superadmin@indtecexpo.com",
    { db, now: tPlus(T0, 100) },
  );
  // Use tiny quotas via high usage in fixture? d1 quota is 5M -> 1% = 50,000 rows read. Build fixture with d1TodayAppRead = 60,000.
  const w = computeQuotaWindows(T0, 1);
  const p = makeGraphqlPayload(w, { d1TodayAppRead: 60_000 });
  // R2 classA cycle -> make r2 class A huge so 1% of 1M (10,000 ops) crossed: add 20,000 PutObject ops.
  p.data.viewer.accounts[0].r2P3.push({
    dimensions: { date: w.today, bucketName: APP_BUCKET, actionType: "PutObject", storageClass: "Standard" },
    sum: { requests: 25_000 },
  });
  await runWithPayload(db, env, p, tPlus(T0, 120));

  const all = await getAlerts({ page: 1, pageSize: 2 }, { db, env });
  eq(all.ok, true);
  assert(all.total >= 4, `expected >=4 alerts (2 test + D1 + R2), got ${all.total}`);
  eq(all.items.length, 2, "pageSize respected");
  eq(all.totalPages, Math.ceil(all.total / 2));
  assert(all.items[0].events !== undefined && Array.isArray(all.items[0].events), "per-alert events attached");
  assert(all.recentEvents.length > 0, "recentEvents populated");
  assert(all.counts.unresolved === all.total, "all seeded alerts unresolved");

  const onlyTest = await getAlerts({ alertType: "test", pageSize: 50 }, { db, env });
  eq(onlyTest.total, 2);
  assert(onlyTest.items.every((i) => i.alertType === "test"));

  const onlyR2 = await getAlerts({ service: "R2", pageSize: 50 }, { db, env });
  assert(onlyR2.items.length >= 1 && onlyR2.items.every((i) => i.service === "R2"));

  // SQL injection attempts in filter strings -> safely ignored/bound, table intact
  const evil = await getAlerts(
    { service: "R2' OR '1'='1", status: "active'; DROP TABLE quota_alerts; --", metricKey: "' OR 1=1 --", pageSize: 100 },
    { db, env },
  );
  eq(evil.ok, true);
  eq(evil.total, 0, "injection strings do not match any rows");
  assert((await scalar(db, "SELECT COUNT(*) FROM quota_alerts")) >= 4, "quota_alerts table intact after injection attempts");

  // getAlerts when D1 missing -> graceful
  const noDb = await getAlerts({}, { db: null });
  eq(noDb.ok, false);
  eq(noDb.monitoringAvailable, false);
});

/* ------------------------------------------------------------------------ */
/* Runner                                                                     */
/* ------------------------------------------------------------------------ */

let passed = 0;
let failed = 0;
const failures = [];
try {
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`PASS  ${t.name}`);
    } catch (err) {
      failed++;
      failures.push({ name: t.name, err });
      console.error(`FAIL  ${t.name}\n      ${err instanceof Error ? err.stack : String(err)}`);
    }
  }
} finally {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  globalThis.fetch = realFetch;
}

console.log(`\n${passed}/${passed + failed} quota monitoring tests passed.`);
if (failed > 0) process.exit(1);

