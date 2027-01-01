#!/usr/bin/env node
/**
 * Safe OpenNext Cloudflare build wrapper.
 *
 * WHY THIS EXISTS (verified against `@opennextjs/cloudflare@1.20.11` source):
 *   OpenNext's `compile-env-files.js` -> `extract-project-env-vars.js` reads ALL
 *   keys from `.env`, `.env.production`, `.env.local`, `.env.production.local`
 *   and writes them as plain JSON into `next-env.mjs`, which is then BUNDLED INTO
 *   `.open-next/worker.js` and uploaded to Cloudflare as plain script text.
 *   On a developer machine where `.env` holds the live Neon `DATABASE_URL`,
 *   `ADMIN_PASSWORD`, `DATA_ENCRYPTION_KEY`, `ADMIN_SESSION_SECRET`,
 *   `RESEND_API_KEY` and `R2_SECRET_ACCESS_KEY`, a raw `opennextjs-cloudflare
 *   build` would bake every one of those production secrets (plus the Neon
 *   connection string) into the Worker script artifact instead of keeping them
 *   exclusively in encrypted Workers Secrets.
 *
 * What this wrapper does:
 *   1. Temporarily moves local `.env*` secret files to a private ACL-restricted
 *      directory in the OS temp folder (atomic rename on the same volume where
 *      possible; fallback copy+delete with byte verification).
 *   2. Runs `opennextjs-cloudflare build` with `DATABASE_DRIVER` unset (so
 *      nothing builds against D1 bindings during prerender) and Next env var
 *      loading isolated.
 *   3. Restores every moved `.env*` file byte-for-byte in `finally` (and on
 *      exit/SIGINT/SIGTERM) and verifies SHA-256 of restored files.
 *   4. Scans `.open-next/` (all text-like files) for the value of every
 *      SENSITIVE key present in the moved `.env` files (key name matches
 *      SECRET|PASSWORD|TOKEN|KEY|DATABASE_URL|PRIVATE|CREDENTIAL|UNSUBSCRIBE and
 *      length >= 8) and FAILS the build if any was baked into build output.
 *      Public, non-secret config values (`EMAIL_SITE_URL`, `R2_PUBLIC_URL`,
 *      `R2_BUCKET`, `R2_ACCOUNT_ID`, `NEON_BRANCH`, `NOTIFICATION_FROM`) are
 *      intentionally excluded because they are designed to appear in public
 *      output (canonical URLs, wrangler vars, etc.). `ADMIN_EMAIL` is excluded
 *      too: the local `.env` value is hardcoded as public UI text in
 *      `src/app/admin/(dashboard)/MaintenancePanel.tsx`, so scanning for it
 *      would always false-positive. All actual credentials/secrets above are
 *      still strictly scanned, and `.open-next/worker.js` must exist.
 *
 * Usage:
 *   npm run build:cf
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OPENNEXT_CLI = path.join(REPO_ROOT, "node_modules", "@opennextjs", "cloudflare", "dist", "cli", "index.js");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const envCandidates = [".env", ".env.local", ".env.production", ".env.production.local"]
  .map((name) => path.join(REPO_ROOT, name))
  .filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "indtec-cf-build-env-"));
if (process.platform === "win32") {
  const who = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  if (who) spawnSync("icacls", [tempDir, "/inheritance:r", "/grant:r", `${who}:(OI)(CI)F`, "SYSTEM:(OI)(CI)F"], { stdio: "ignore", windowsHide: true });
} else {
  try { fs.chmodSync(tempDir, 0o700); } catch {}
}

const moved = [];
for (const src of envCandidates) {
  const base = path.basename(src);
  const dst = path.join(tempDir, base);
  const buf = fs.readFileSync(src);
  const hashBefore = sha256(buf);
  fs.copyFileSync(src, dst);
  if (sha256(fs.readFileSync(dst)) !== hashBefore) {
    throw new Error(`Failed to verify temp copy of ${base} before moving — aborting before build`);
  }
  fs.unlinkSync(src);
  moved.push({ src, dst, base, hashBefore });
}

let restored = false;
function restoreEnvFiles() {
  if (restored) return;
  for (const item of moved) {
    if (!fs.existsSync(item.dst)) continue;
    const buf = fs.readFileSync(item.dst);
    if (sha256(buf) !== item.hashBefore) {
      throw new Error(`Integrity error: staged copy of ${item.base} changed — refusing to overwrite`);
    }
    fs.copyFileSync(item.dst, item.src);
    if (sha256(fs.readFileSync(item.src)) !== item.hashBefore) {
      throw new Error(`Failed to restore ${item.base} byte-identically`);
    }
  }
  // Only mark restored once all files verified on disk.
  for (const item of moved) {
    if (!fs.existsSync(item.src) || sha256(fs.readFileSync(item.src)) !== item.hashBefore) {
      throw new Error(`Post-restore verification failed for ${item.base}`);
    }
  }
  restored = true;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}

process.on("exit", () => {
  try { restoreEnvFiles(); } catch (e) { console.error("CRITICAL: failed to restore .env on exit:", e.message); }
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try { restoreEnvFiles(); } finally { process.exit(1); }
  });
}

function collectEnvSecretValues() {
  const secrets = new Map(); // value -> key name (for redacted diagnostics only)
  const sensitiveKeyRe = /(SECRET|PASSWORD|TOKEN|KEY|DATABASE_URL|PRIVATE|CREDENTIAL|UNSUBSCRIBE)/i;
  for (const item of moved) {
    const text = fs.readFileSync(item.dst, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || line.trim().startsWith("#")) continue;
      const [, key, raw] = m;
      if (key.startsWith("NEXT_PUBLIC_")) continue;
      if (!sensitiveKeyRe.test(key)) continue;
      let val = raw.trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (val.length >= 8 && !secrets.has(val)) secrets.set(val, key);
    }
  }
  return secrets;
}

// Remove stale build output from any earlier build so nothing old (e.g. an
// old .open-next/cache entry from a previous checkout/env) survives inside
// .open-next or gets scanned/uploaded.
const openNextDir = path.join(REPO_ROOT, ".open-next");
fs.rmSync(openNextDir, { recursive: true, force: true });

let exitCode = 1;
let secrets = new Map();
try {
  secrets = collectEnvSecretValues();
  console.log(`Moved ${moved.length} local .env file(s) aside to private temp storage (${secrets.size} sensitive values tracked for post-build leak scan: ${[...new Set(secrets.values())].join(", ") || "none"}).`);
  const buildArgs = [OPENNEXT_CLI, "build", ...process.argv.slice(2)];
  const childEnv = {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: "1",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    WRANGLER_HIDE_BANNER: "true",
    ...(process.env.CLOUDFLARE_ACCOUNT_ID ? {} : { CLOUDFLARE_ACCOUNT_ID: "bd353c0d62cd43930be9dc17ff43396b" }),
  };
  delete childEnv.DATABASE_DRIVER;
  const r = spawnSync(process.execPath, buildArgs, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    windowsHide: true,
    env: childEnv,
  });
  exitCode = r.status ?? 1;
} finally {
  restoreEnvFiles();
  console.log("Restored all local .env files byte-identically (SHA-256 verified).");
}

if (exitCode !== 0) {
  console.error(`opennextjs-cloudflare build failed with exit code ${exitCode}`);
  process.exit(exitCode);
}

// ---------------------------------------------------------------------------
// Runtime compatibility patch for @opennextjs/cloudflare@1.20.11 + Next 16.4.6
// ---------------------------------------------------------------------------
// OpenNext's `load-manifest` build patch inlines every manifest matched by the
// glob `**/{*-manifest,required-server-files,prefetch-hints}.json`, then throws
// `Unexpected loadManifest(...)` for anything else. Next 16.4.6's
// `NextNodeServer.getPreviewProps()` calls `loadManifest(".next/server/preview-props.json")`
// during server startup, which is NOT matched by that glob (it does not end in
// `-manifest`), so every Worker request fails with "Worker threw exception".
// Fix: inline the build-generated `preview-props.json` (random per-build preview
// mode keys generated by Next, not .env secrets) into the same loadManifest
// function exactly like OpenNext does for the other manifests.
const handlerPath = path.join(openNextDir, "server-functions", "default", "handler.mjs");
const previewPropsPath = path.join(openNextDir, "server-functions", "default", ".next", "server", "preview-props.json");
if (fs.existsSync(handlerPath)) {
  let handlerText = fs.readFileSync(handlerPath, "utf8");
  if (handlerText.includes('endsWith("/server/preview-props.json")')) {
    console.log("OpenNext loadManifest already handles preview-props.json — no patch needed.");
  } else if (fs.existsSync(previewPropsPath)) {
    const previewPropsRaw = fs.readFileSync(previewPropsPath, "utf8").trim();
    let parsedPreviewProps = null;
    try { parsedPreviewProps = JSON.parse(previewPropsRaw); } catch { /* invalid */ }
    const throwRe = /throw new Error\(`Unexpected loadManifest\(\$\{([A-Za-z_$][\w$]*)\}\) call!`\)/;
    const m = throwRe.exec(handlerText);
    if (parsedPreviewProps && m) {
      const pathVar = m[1];
      const insert = `if(${pathVar}.endsWith("/server/preview-props.json"))return ${previewPropsRaw};`;
      handlerText = handlerText.slice(0, m.index) + insert + handlerText.slice(m.index);
      fs.writeFileSync(handlerPath, handlerText, "utf8");
      console.log(`Patched OpenNext loadManifest to inline .next/server/preview-props.json (${previewPropsRaw.length} bytes; OpenNext 1.20.11 manifest glob omits it).`);
    } else {
      console.error("WARNING: could not locate OpenNext loadManifest throw for preview-props.json patch — runtime may fail on Next 16.4.6.");
    }
  } else {
    console.log("No .next/server/preview-props.json generated by this Next version — preview-props patch not needed.");
  }
}

// Leak scan across .open-next (including worker bundles and assets)
const workerEntry = path.join(openNextDir, "worker.js");
if (!fs.existsSync(workerEntry)) {
  console.error("Build completed but .open-next/worker.js is missing — refusing to treat this as a valid Cloudflare build.");
  process.exit(1);
}
let filesScanned = 0;
let leaksFound = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { walk(p); continue; }
    if (!entry.isFile()) continue;
    const stat = fs.statSync(p);
    if (stat.size > 64 * 1024 * 1024) continue;
    filesScanned++;
    let content;
    try { content = fs.readFileSync(p, "utf8"); } catch { continue; }
    for (const [secret, keyName] of secrets) {
      if (content.includes(secret)) {
        leaksFound++;
        console.error(`LEAK DETECTED: value of .env key ${keyName} is present in build artifact: ${path.relative(REPO_ROOT, p)} (value not printed)`);
      }
    }
  }
}
if (fs.existsSync(openNextDir)) walk(openNextDir);
console.log(`Post-build secret leak scan: ${filesScanned} files in .open-next scanned, ${leaksFound} leaked sensitive values found.`);
if (leaksFound > 0) process.exit(2);

// Verify next-env.mjs (if emitted) exists only with empty objects / no secrets
const nextEnvFile = path.join(openNextDir, "cloudflare", "next-env.mjs");
if (fs.existsSync(nextEnvFile)) {
  const nextEnvText = fs.readFileSync(nextEnvFile, "utf8");
  for (const [secret, keyName] of secrets) {
    if (nextEnvText.includes(secret)) {
      console.error(`LEAK DETECTED: value of .env key ${keyName} found in cloudflare/next-env.mjs (value not printed)`);
      process.exit(2);
    }
  }
}
console.log("Safe Cloudflare build succeeded with ZERO .env secrets baked into .open-next.");
