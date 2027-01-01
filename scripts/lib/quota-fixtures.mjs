/**
 * Deterministic Cloudflare GraphQL response fixtures for quota monitor tests.
 * Mirrors the exact node names / dimensions / fields in QUOTA_SNAPSHOT_QUERY.
 */

export const EXPECTED_NODE_KEYS = [
  "d1P1",
  "d1P2",
  "d1P3",
  "d1Storage",
  "workersToday",
  "workersByScript",
  "workersCycle",
  "workersCycleApp",
  "workersMonth",
  "workersMonthApp",
  "workersDaily",
  "r2P1",
  "r2P2",
  "r2P3",
  "r2StorageLatest",
  "r2StorageDaily",
];

export const APP_DB_ID = "485938c6-e696-4358-8d73-dc7edc8f4b6b";
export const OTHER_DB_ID = "254df8d7-1caa-4197-a572-f87b2d5c065c"; // dreamresort (untouched)
export const APP_SCRIPT = "indtec-expo-staging";
export const OTHER_SCRIPT = "dreamresort-api";
export const APP_BUCKET = "movox-indtecexpo";
export const OTHER_BUCKET = "dreamresort-media";

export const CLASS_A_VERBS = [
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
];

export const CLASS_B_VERBS = [
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
];

export const FREE_VERBS = ["DeleteObject", "DeleteBucket", "AbortMultipartUpload"];

/**
 * Builds a complete 16-node GraphQL envelope with sensible baseline numbers.
 * `patch` is applied last via `Object.assign(acc, patch)`.
 */
export function makeGraphqlPayload(windows, options = {}) {
  const {
    d1TodayAppRead = 1000,
    d1TodayAppWrite = 200,
    d1TodayOtherRead = 500,
    d1TodayOtherWrite = 50,
    d1SampleInterval = 1,
    workersRequests = 815,
    workersErrors = 12,
    workersSampleInterval = 1.357,
    r2OpsRows = null,
    r2DailyPeakGb = 2, // constant daily peak for every observed day of month
    r2ObservedDays = null, // defaults to days elapsed in month
    d1StorageAppBytes = 491_520,
    omitNode = null,
  } = options;

  const today = windows.today;
  const dayMs = 86_400_000;
  const dayStartMs = Date.parse(`${today}T00:00:00.000Z`);
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

  // Put non-today trend points on dates guaranteed to fall inside p1/p2/p3.
  const p1Date = windows.p1From.slice(0, 10);
  const p2Date = windows.p2From.slice(0, 10);

  const d1Row = (date, databaseId, rowsRead, rowsWritten, sampleInterval = d1SampleInterval) => ({
    dimensions: { date, databaseId },
    sum: {
      rowsRead,
      rowsWritten,
      readQueries: Math.ceil(rowsRead / 10),
      writeQueries: Math.ceil(rowsWritten / 5),
    },
    avg: { sampleInterval },
  });

  const d1P1 = [d1Row(p1Date, APP_DB_ID, 100, 20)];
  const d1P2 = [d1Row(p2Date, OTHER_DB_ID, 300, 30)];
  const d1P3 = [
    d1Row(today, APP_DB_ID, d1TodayAppRead, d1TodayAppWrite),
    d1Row(today, OTHER_DB_ID, d1TodayOtherRead, d1TodayOtherWrite),
    d1Row(isoDay(dayStartMs - dayMs), APP_DB_ID, 800, 150),
  ];

  // Latest first (orderBy datetime_DESC): parser must take FIRST per databaseId.
  const d1Storage = [
    {
      dimensions: { databaseId: APP_DB_ID, datetime: new Date(windows.nowMs - 5 * 60_000).toISOString() },
      max: { databaseSizeBytes: d1StorageAppBytes },
    },
    {
      dimensions: { databaseId: APP_DB_ID, datetime: new Date(windows.nowMs - 90 * 60_000).toISOString() },
      max: { databaseSizeBytes: 999_999_999 }, // older snapshot must be ignored
    },
    {
      dimensions: { databaseId: OTHER_DB_ID, datetime: new Date(windows.nowMs - 8 * 60_000).toISOString() },
      max: { databaseSizeBytes: 1_200_000 },
    },
  ];

  // cpuTimeUs values in microseconds (1 ms = 1000 us).
  const workersByScript = [
    {
      dimensions: { scriptName: APP_SCRIPT, status: "ok", eventType: "fetch" },
      sum: { requests: 800, errors: 10, cpuTimeUs: 800 * 2_500, subrequests: 800 * 6 },
    },
    {
      dimensions: { scriptName: APP_SCRIPT, status: "ok", eventType: "cron" },
      sum: { requests: 10, errors: 0, cpuTimeUs: 10 * 4_000, subrequests: 10 * 12 },
    },
    {
      dimensions: { scriptName: OTHER_SCRIPT, status: "exceededResources", eventType: "fetch" },
      sum: { requests: 5, errors: 5, cpuTimeUs: 5 * 10_000, subrequests: 5 * 20 },
    },
  ];
  const byScriptTotal = workersByScript.reduce((a, r) => a + r.sum.requests, 0);
  const byScriptCpuUs = workersByScript.reduce((a, r) => a + r.sum.cpuTimeUs, 0);
  const byScriptErrors = workersByScript.reduce((a, r) => a + r.sum.errors, 0);
  const byScriptSubreq = workersByScript.reduce((a, r) => a + r.sum.subrequests, 0);

  const wToday =
    workersRequests > 0 || options.forceWorkersTodayRow !== false
      ? [
          {
            sum: {
              requests: workersRequests > 0 ? workersRequests : byScriptTotal,
              errors: workersErrors,
              cpuTimeUs: byScriptCpuUs,
              subrequests: byScriptSubreq,
              clientDisconnects: 3,
            },
            max: { cpuTime: 9_800, memoryUsageBytes: 48 * 1024 * 1024 },
            quantiles: { cpuTimeP50: 2_100, cpuTimeP99: 8_400 },
            avg: { sampleInterval: workersSampleInterval },
          },
        ]
      : [];

  const wWindow = (req, cpuUs, si = workersSampleInterval) =>
    req === 0 && cpuUs === 0
      ? [] // verified live: workersCycleApp returns [] when app has 0 traffic
      : [{ sum: { requests: req, errors: 0, cpuTimeUs: cpuUs }, avg: { sampleInterval: si } }];

  const workersDaily = [2, 1, 0].map((back) => ({
    dimensions: { date: isoDay(dayStartMs - back * dayMs) },
    sum: { requests: 1000 + back * 10, errors: 2, cpuTimeUs: (1000 + back * 10) * 2_000 },
    avg: { sampleInterval: 10 },
  }));

  const r2Op = (date, bucketName, actionType, requests, storageClass = "Standard") => ({
    dimensions: { date, bucketName, actionType, storageClass },
    sum: { requests },
  });

  let r2Rows = r2OpsRows;
  if (!r2Rows) {
    r2Rows = [];
    CLASS_A_VERBS.forEach((verb, idx) => {
      r2Rows.push(r2Op(today, APP_BUCKET, verb, 10 + idx)); // all 15 Class A verbs
    });
    CLASS_B_VERBS.forEach((verb, idx) => {
      r2Rows.push(r2Op(today, APP_BUCKET, verb, 100 + idx)); // all 8 Class B verbs
    });
    FREE_VERBS.forEach((verb, idx) => {
      r2Rows.push(r2Op(today, APP_BUCKET, verb, 50 + idx)); // all 3 Free verbs
    });
    r2Rows.push(r2Op(today, APP_BUCKET, "GetBucketNotificationConfiguration", 77)); // unlisted -> other
    // Infrequent Access ops (IA has NO free tier storage and distinct classes)
    r2Rows.push(r2Op(today, OTHER_BUCKET, "PutObject", 33, "InfrequentAccess"));
    r2Rows.push(r2Op(today, OTHER_BUCKET, "GetObject", 44, "InfrequentAccess"));
    // Cycle window vs calendar month separation: put a row on trend start date
    r2Rows.push(r2Op(windows.trendStartDate, OTHER_BUCKET, "PutObject", 222)); // in trend, outside cycle/month when cycle/month started later
    // Spread across chunks so disjoint chunk merging is exercised
  }
  const r2P1 = r2Rows.slice(0, 5);
  const r2P2 = r2Rows.slice(5, 12);
  const r2P3 = r2Rows.slice(12);

  const r2StorageLatest = [
    {
      dimensions: { bucketName: APP_BUCKET, storageClass: "Standard", datetime: new Date(windows.nowMs - 3 * 60_000).toISOString() },
      max: { payloadSize: 25_000_000, metadataSize: 5_000_000, objectCount: 120 },
    },
    {
      dimensions: { bucketName: APP_BUCKET, storageClass: "Standard", datetime: new Date(windows.nowMs - 40 * 60_000).toISOString() },
      max: { payloadSize: 88_888_888, metadataSize: 0, objectCount: 999 }, // older, must be ignored
    },
    {
      dimensions: { bucketName: OTHER_BUCKET, storageClass: "Standard", datetime: new Date(windows.nowMs - 4 * 60_000).toISOString() },
      max: { payloadSize: 50_000_000, metadataSize: 1_000_000, objectCount: 30 },
    },
    {
      dimensions: { bucketName: OTHER_BUCKET, storageClass: "InfrequentAccess", datetime: new Date(windows.nowMs - 4 * 60_000).toISOString() },
      max: { payloadSize: 5_000_000_000, metadataSize: 0, objectCount: 5 },
    },
  ];

  // r2StorageDaily — max payload per (bucket, storageClass, date) = daily peak.
  // Use one synthetic bucket row per date whose bytes equal desired daily peak.
  const dayOfMonth = Number(today.slice(8, 10));
  const days = r2ObservedDays ?? dayOfMonth;
  const r2StorageDaily = [];
  for (let i = 0; i < days; i++) {
    const d = isoDay(Date.parse(`${windows.monthStartDate}T00:00:00.000Z`) + i * dayMs);
    if (d > today) break;
    r2StorageDaily.push({
      dimensions: { bucketName: APP_BUCKET, storageClass: "Standard", date: d },
      max: { payloadSize: Math.round(r2DailyPeakGb * 1_000_000_000), metadataSize: 0 },
    });
    // IA storage row on same date — must NOT be included in Standard GB-month peak.
    r2StorageDaily.push({
      dimensions: { bucketName: OTHER_BUCKET, storageClass: "InfrequentAccess", date: d },
      max: { payloadSize: 50_000_000_000, metadataSize: 0 },
    });
  }

  const acc = {
    d1P1,
    d1P2,
    d1P3,
    d1Storage,
    workersToday: wToday,
    workersByScript,
    workersCycle: wWindow(50_000, 125_000_000),
    workersCycleApp: wWindow(810, 2_040_000),
    workersMonth: wWindow(120_000, 300_000_000),
    workersMonthApp: wWindow(1_500, 3_750_000),
    workersDaily,
    r2P1,
    r2P2,
    r2P3,
    r2StorageLatest,
    r2StorageDaily,
  };

  // Sanity: all 16 expected node keys exist before overrides.
  for (const key of EXPECTED_NODE_KEYS) {
    if (!(key in acc)) throw new Error(`Fixture missing node ${key}`);
  }
  if (omitNode) {
    if (Array.isArray(omitNode)) {
      for (const k of omitNode) delete acc[k];
    } else {
      delete acc[omitNode];
    }
  }

  return { data: { viewer: { accounts: [acc] } } };
}
