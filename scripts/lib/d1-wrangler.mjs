/**
 * Shared helpers for running Wrangler D1 CLI commands safely from Node scripts.
 *
 * Windows rules:
 * - Never `spawn("npx" | "wrangler")` (.cmd shim fails with EINVAL); spawn
 *   `process.execPath` with `node_modules/wrangler/bin/wrangler.js` directly.
 * - Never print SQL string literals on error (they can contain PII or password
 *   hashes). Long single-quoted literals are redacted in error messages.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPTS_DIR = path.resolve(LIB_DIR, "..");
export const REPO_ROOT = path.resolve(LIB_DIR, "..", "..");
export const WRANGLER_JS = path.join(REPO_ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

export const DEFAULT_ACCOUNT_ID = "bd353c0d62cd43930be9dc17ff43396b";

/** Minimal JSONC parser (strips // and block comments outside strings + trailing commas). */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i++;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas outside strings
  let clean = "";
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      clean += ch;
      if (ch === "\\") {
        clean += out[i + 1] ?? "";
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    clean += ch;
  }
  return JSON.parse(clean);
}

export function loadWranglerConfig(configPath) {
  const p = path.resolve(REPO_ROOT, configPath || "wrangler.jsonc");
  return { path: p, config: parseJsonc(fs.readFileSync(p, "utf8")) };
}

/** Redacts quoted literals >= 24 chars and long base64url blobs from error text. */
export function redactSqlForLog(text) {
  return String(text ?? "")
    .replace(/'(?:[^']|''){23,}'/g, "'<redacted-sql-literal>'")
    .replace(/\benc:v1:[A-Za-z0-9_-]{10,}\b/g, "enc:v1:<redacted>")
    .replace(/scrypt\$\d+\$\d+\$\d+\$[^\s'"]+/g, "scrypt$<redacted>")
    .slice(0, 1500);
}

export function runWrangler(args, options = {}) {
  if (!fs.existsSync(WRANGLER_JS)) {
    throw new Error(`Wrangler not found at ${WRANGLER_JS}. Run npm install first.`);
  }
  const env = {
    ...process.env,
    WRANGLER_HIDE_BANNER: "true",
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID || DEFAULT_ACCOUNT_ID,
    ...(options.env || {}),
  };
  const r = spawnSync(process.execPath, [WRANGLER_JS, ...args], {
    cwd: options.cwd || REPO_ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    timeout: options.timeoutMs || 300_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return r;
}

export function resolveD1Target(opts = {}) {
  const envName = opts.envName || opts.env || null;
  const useRemote = Boolean(opts.remote) && !opts.local;
  const configFile = path.resolve(REPO_ROOT, opts.configPath || "wrangler.jsonc");
  const hasConfigFile = fs.existsSync(configFile);
  let databaseName = opts.databaseName || opts.database || null;
  let databaseId = null;
  let configPath = hasConfigFile ? configFile : null;

  if (!databaseName) {
    if (!hasConfigFile) {
      throw new Error(`wrangler config not found at ${configFile}; pass --database <name> or create wrangler.jsonc`);
    }
    const { config } = loadWranglerConfig(opts.configPath);
    const scope = envName ? config.env?.[envName] : config;
    if (envName && !scope) {
      throw new Error(`wrangler config has no env "${envName}"`);
    }
    const bindingName = opts.bindingName || "DB";
    const list = scope?.d1_databases || config.d1_databases || [];
    const entry = list.find((d) => d.binding === bindingName) || list[0];
    if (!entry) {
      throw new Error(`No d1_databases binding "${bindingName}" found for ${envName ? `env.${envName}` : "top-level"} in ${configPath}`);
    }
    databaseName = entry.database_name;
    databaseId = entry.database_id || null;
  }

  return {
    databaseName,
    databaseId,
    bindingName: opts.bindingName || "DB",
    envName,
    configPath,
    remote: useRemote,
  };
}

function targetArgs(target, extra) {
  const args = ["d1", "execute", target.databaseName];
  if (target.remote) args.push("--remote");
  else args.push("--local");
  if (target.envName) args.push("--env", target.envName);
  if (target.configPath) args.push("--config", target.configPath);
  args.push("--yes", ...extra);
  return args;
}

export function executeSqlFile(target, sqlFilePath, { quiet = true } = {}) {
  const args = targetArgs(target, ["--file", path.resolve(sqlFilePath)]);
  const r = runWrangler(args, { timeoutMs: 600_000 });
  if (r.status !== 0) {
    const err = redactSqlForLog(r.stderr || r.stdout);
    throw new Error(`wrangler d1 execute --file failed (${r.status}) for ${path.basename(sqlFilePath)}: ${err}`);
  }
  return quiet ? (r.stdout || "").trim() : r;
}

export function querySqlJson(target, sql, { bind } = {}) {
  const extra = ["--command", sql, "--json"];
  if (bind && bind.length) {
    // Wrangler 4 supports --json with literal SQL; keep literal SQL path.
  }
  const args = targetArgs(target, extra);
  const r = runWrangler(args, { timeoutMs: 300_000 });
  if (r.status !== 0) {
    const err = redactSqlForLog(r.stderr || r.stdout);
    throw new Error(`wrangler d1 execute --command failed (${r.status}): ${err}`);
  }
  const stdout = (r.stdout || "").trim();
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const idx = stdout.indexOf("[");
    if (idx < 0) {
      throw new Error(`Could not parse Wrangler JSON output (stdout bytes: ${Buffer.byteLength(stdout)})`);
    }
    parsed = JSON.parse(stdout.slice(idx));
  }
  if (Array.isArray(parsed)) {
    // Local and remote return array of statement results; merge `results` when
    // one statement, or return array of statement objects when several.
    if (parsed.length === 1 && parsed[0] && Array.isArray(parsed[0].results)) {
      return parsed[0].results;
    }
    return parsed;
  }
  if (parsed && Array.isArray(parsed.results)) return parsed.results;
  throw new Error("Unexpected Wrangler JSON result shape");
}

/** Reads dotenv key=value lines from a .env file into a plain object (never mutates process.env unless asked). */
export function readDotEnv(filePath, { applyToProcess = false } = {}) {
  const result = {};
  if (!filePath || !fs.existsSync(filePath)) return result;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    const [, key, raw] = m;
    let val = raw.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
    if (applyToProcess && process.env[key] === undefined) process.env[key] = val;
  }
  return result;
}

export function restrictDirectoryAcl(dirPath) {
  if (process.platform !== "win32") {
    try { fs.chmodSync(dirPath, 0o700); } catch {}
    return;
  }
  const who = process.env.USERDOMAIN
    ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
    : process.env.USERNAME;
  if (!who) return;
  spawnSync("icacls", [dirPath, "/inheritance:r", "/grant:r", `${who}:(OI)(CI)F`, `SYSTEM:(OI)(CI)F`], {
    stdio: "ignore",
    windowsHide: true,
  });
}
