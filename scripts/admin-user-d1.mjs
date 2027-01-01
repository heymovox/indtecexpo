#!/usr/bin/env node
/**
 * Admin account management for Cloudflare D1 (dual of scripts/admin-user.mjs).
 *
 * Produces scrypt hashes byte-format-identical to `src/lib/admin-auth.ts`
 * (`scrypt$16384$8$1$<salt-b64>$<hash-b64>`, NFKC normalization, 16-byte salt,
 * keylen 64, maxmem 128*N*r*2) and uses roles from `ADMIN_ROLES`
 * (`staff`, `admin`, `superadmin`). Note: legacy `admin-user.mjs` defaulted to
 * `"editor"` which is NOT in `ADMIN_ROLES` (`rowToAdminUser` maps unknown roles
 * to `staff`); this D1 script defaults to `staff`.
 *
 * Usage:
 *   node scripts/admin-user-d1.mjs list --env staging --remote
 *   node scripts/admin-user-d1.mjs add <email> --password-stdin --role admin --name "Ops" --env staging --remote
 *   node scripts/admin-user-d1.mjs add <email> <password> [staff|admin|superadmin] [name] --env staging --local
 *   node scripts/admin-user-d1.mjs password <email> --password-stdin --env staging --remote
 *   node scripts/admin-user-d1.mjs disable <email> --env staging --remote
 *   node scripts/admin-user-d1.mjs enable <email> --env staging --remote
 *   node scripts/admin-user-d1.mjs remove <email> --env staging --remote
 *
 * Safety: defaults to --local. Mutations on `--env production` require
 * `--allow-production`. Passwords never appear in SQL (only scrypt hashes) and
 * with `--password-stdin` never appear on argv. Never prints password hashes.
 */

import crypto from "node:crypto";
import { querySqlJson, resolveD1Target } from "./lib/d1-wrangler.mjs";
import { sqlLiteral } from "./lib/canonical-hash.mjs";

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const ROLES = ["staff", "admin", "superadmin"];

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password.normalize("NFKC"), salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 128 * SCRYPT.N * SCRYPT.r * 2,
  });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), derived.toString("base64")].join("$");
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n !== undefined && !n.startsWith("--")) { flags[k] = n; i++; } else flags[k] = true;
  }
  return { pos, flags };
}

const { pos, flags } = parseArgs(process.argv.slice(2));
const cmd = pos[0];

async function readPasswordFromStdin() {
  process.stdin.setEncoding("utf8");
  let buf = "";
  for await (const chunk of process.stdin) buf += chunk;
  return buf.replace(/\r?\n$/, "");
}

if (!cmd || !["list", "add", "password", "disable", "enable", "remove"].includes(cmd)) {
  console.error("Usage: node scripts/admin-user-d1.mjs <list|add|password|disable|enable|remove> ... [--env staging] [--local|--remote]");
  process.exit(1);
}

const remote = Boolean(flags.remote);
const local = !remote;
const envName = typeof flags.env === "string" ? flags.env : null;
const isMutation = cmd !== "list";
if (isMutation && remote && envName === "production" && !flags["allow-production"]) {
  console.error("Refusing admin mutation on remote production without --allow-production.");
  process.exit(1);
}

const target = resolveD1Target({
  envName,
  remote,
  local,
  databaseName: flags.database,
  configPath: flags.config,
});

const normEmail = (e) => String(e || "").trim().toLowerCase();
const now = () => new Date().toISOString();

async function resolvePasswordArg(value) {
  if (flags["password-stdin"]) return readPasswordFromStdin();
  if (value) return value;
  return readPasswordFromStdin();
}

if (cmd === "list") {
  const rows = querySqlJson(target, "SELECT email, name, role, created_at, last_login_at, disabled_at FROM admin_users ORDER BY created_at ASC;");
  if (!rows.length) {
    console.log("No admins in this D1 database. App seeds superadmin from ADMIN_EMAIL/ADMIN_PASSWORD on first login while table is empty.");
  } else {
    for (const r of rows) {
      // Mask local-part of email in CLI list unless --show-emails is explicitly set.
      const emailStr = flags["show-emails"] ? String(r.email) : String(r.email).replace(/^(.{2}).*(@.*)$/, "$1***$2");
      console.log(`${emailStr.padEnd(28)} ${String(r.role).padEnd(11)} ${r.disabled_at ? "disabled" : "active"} last_login=${r.last_login_at ? String(r.last_login_at).slice(0, 19) : "never"}`);
    }
  }
  process.exit(0);
}

const email = normEmail(pos[1]);
if (!email || !email.includes("@")) {
  console.error("Valid <email> argument is required.");
  process.exit(1);
}

if (cmd === "add") {
  const password = await resolvePasswordArg(pos[2]);
  if (password.length < 12) { console.error("Password must be at least 12 characters."); process.exit(1); }
  const role = flags.role || pos[3] || "staff";
  if (!ROLES.includes(role)) { console.error(`Role must be one of: ${ROLES.join(", ")}`); process.exit(1); }
  const name = flags.name !== undefined ? flags.name : (pos[4] || null);
  const ts = now();
  const rows = querySqlJson(
    target,
    `INSERT INTO admin_users (id, email, name, role, password_hash, created_at, updated_at)
     VALUES (${sqlLiteral(crypto.randomUUID())}, ${sqlLiteral(email)}, ${sqlLiteral(name)}, ${sqlLiteral(role)}, ${sqlLiteral(hashPassword(password))}, ${sqlLiteral(ts)}, ${sqlLiteral(ts)})
     ON CONFLICT (email) DO NOTHING
     RETURNING email, role;`,
  );
  if (!rows.length) { console.error("An admin with that email already exists."); process.exit(1); }
  console.log(`Created admin (${role}) for ${flags["show-emails"] ? email : email.replace(/^(.{2}).*(@.*)$/, "$1***$2")}.`);
} else if (cmd === "password") {
  const password = await resolvePasswordArg(pos[2]);
  if (password.length < 12) { console.error("Password must be at least 12 characters."); process.exit(1); }
  const rows = querySqlJson(
    target,
    `UPDATE admin_users SET password_hash = ${sqlLiteral(hashPassword(password))}, updated_at = ${sqlLiteral(now())}
     WHERE email = ${sqlLiteral(email)} RETURNING id;`,
  );
  if (!rows.length) { console.error("No admin found for that email."); process.exit(1); }
  // Revoke existing sessions on password change (matches app security semantics).
  querySqlJson(target, `UPDATE admin_sessions SET revoked_at = ${sqlLiteral(now())} WHERE admin_id IN (SELECT id FROM admin_users WHERE email = ${sqlLiteral(email)}) AND revoked_at IS NULL RETURNING id;`);
  console.log("Password updated and active sessions revoked.");
} else if (cmd === "disable" || cmd === "enable") {
  const ts = now();
  const sql = cmd === "disable"
    ? `UPDATE admin_users SET disabled_at = ${sqlLiteral(ts)}, updated_at = ${sqlLiteral(ts)} WHERE email = ${sqlLiteral(email)} RETURNING id;`
    : `UPDATE admin_users SET disabled_at = NULL, updated_at = ${sqlLiteral(ts)} WHERE email = ${sqlLiteral(email)} RETURNING id;`;
  const rows = querySqlJson(target, sql);
  if (!rows.length) { console.error("No admin found for that email."); process.exit(1); }
  if (cmd === "disable") {
    querySqlJson(target, `UPDATE admin_sessions SET revoked_at = ${sqlLiteral(ts)} WHERE admin_id IN (SELECT id FROM admin_users WHERE email = ${sqlLiteral(email)}) AND revoked_at IS NULL RETURNING id;`);
  }
  console.log(`Admin ${cmd === "disable" ? "disabled" : "enabled"}.`);
} else if (cmd === "remove") {
  const rows = querySqlJson(target, `DELETE FROM admin_users WHERE email = ${sqlLiteral(email)} RETURNING id;`);
  if (!rows.length) { console.error("No admin found for that email."); process.exit(1); }
  console.log("Admin removed (sessions cascade-deleted).");
}
