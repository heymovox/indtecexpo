#!/usr/bin/env node
/**
 * Local OpenNext preview on workerd (`wrangler dev --local`) with safe secret
 * handling:
 * - Does NOT leave a `.dev.vars` or `.env.local` in the repository.
 * - Reads local `.env` values in memory, merges `DATABASE_DRIVER=d1` (and any
 *   staging host vars from `preview-hosts.json` in OS temp if present), writes a
 *   private ACL-restricted temp env file outside the repo, passes it via
 *   `wrangler dev --env-file <tmp>` and deletes it in `finally` / signals.
 *
 * Prerequisite: run `npm run build:cf` first (uses local D1 `.wrangler/state`,
 * which can be populated with `node scripts/migrate-d1.mjs --env staging --local`
 * and `node scripts/import-d1.mjs --env staging --local --backup-dir <dir>`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_JS = path.join(REPO_ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

function parseDotEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const envPath = path.join(REPO_ROOT, ".env");
const merged = fs.existsSync(envPath) ? parseDotEnv(fs.readFileSync(envPath, "utf8")) : {};
// Never point local preview at Neon production by accident.
delete merged.DATABASE_URL;
delete merged.DATABASE_URL_UNPOOLED;
merged.DATABASE_DRIVER = "d1";

const extraHostsFile = path.join(os.tmpdir(), "indtec-preview-staging-hosts.json");
if (fs.existsSync(extraHostsFile)) {
  try {
    Object.assign(merged, JSON.parse(fs.readFileSync(extraHostsFile, "utf8")));
  } catch {}
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "indtec-preview-env-"));
if (process.platform === "win32") {
  const who = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  if (who) spawnSync("icacls", [tmpDir, "/inheritance:r", "/grant:r", `${who}:(OI)(CI)F`, "SYSTEM:(OI)(CI)F"], { stdio: "ignore", windowsHide: true });
} else {
  try { fs.chmodSync(tmpDir, 0o700); } catch {}
}

const tmpEnvFile = path.join(tmpDir, "preview.env");
fs.writeFileSync(
  tmpEnvFile,
  Object.entries(merged)
    .map(([k, v]) => `${k}=${JSON.stringify(String(v))}`)
    .join("\n") + "\n",
  { mode: 0o600 },
);

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { cleanup(); process.exit(0); });
}

const passthrough = process.argv.slice(2);
const child = spawn(
  process.execPath,
  [WRANGLER_JS, "dev", "--env", "staging", "--local", "--env-file", tmpEnvFile, ...passthrough],
  {
    cwd: REPO_ROOT,
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
      WRANGLER_HIDE_BANNER: "true",
    },
  },
);
child.on("exit", (code) => { cleanup(); process.exit(code ?? 0); });
