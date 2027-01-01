/**
 * Edge-safe session cookie signing and verification.
 *
 * Kept in its own tiny module with NO `server-only`, NO database and NO admin-db
 * imports so `src/proxy.ts` never pulls `admin-db` -> `@neondatabase/serverless`
 * or module-load scrypt work into the proxy/middleware bundle.
 *
 * Cookie format is unchanged: base64url of `<sessionId>.<expiryMs>.<hmac-sha256>`
 * where the HMAC key is SHA-256 of `ADMIN_SESSION_SECRET`. Sessions issued by
 * Neon-backed Vercel and D1-backed Workers verify interchangeably.
 */

import crypto from "node:crypto";

import { ADMIN_COOKIE_DOMAIN } from "@/config/hosts";

export const ADMIN_SESSION_COOKIE = "indtec_admin_session";
export const SESSION_TTL_MS = 1000 * 60 * 60 * 8;

function secret(): Buffer {
  const value = process.env.ADMIN_SESSION_SECRET;
  if (!value) {
    throw new Error(
      "Missing required environment variable ADMIN_SESSION_SECRET. See .env.example.",
    );
  }
  return crypto.createHash("sha256").update(value).digest();
}

function sign(value: string): string {
  return crypto.createHmac("sha256", secret()).update(value).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/** Builds the signed cookie value for an already-persisted session row. */
export function createSessionToken(sessionId: string, expiresAtMs: number): string {
  const payload = `${sessionId}.${expiresAtMs}`;
  return Buffer.from(`${payload}.${sign(payload)}`).toString("base64url");
}

/** Reads the session id out of a cookie without touching the database. */
export function readSessionToken(token: string | undefined | null): string | null {
  if (!token) return null;
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    const [sessionId, expiresRaw, signature] = decoded.split(".");
    if (!sessionId || !expiresRaw || !signature) return null;
    const expected = sign(`${sessionId}.${expiresRaw}`);
    if (!safeEqual(signature, expected)) return null;
    const expires = Number(expiresRaw);
    if (!Number.isFinite(expires) || expires < Date.now()) return null;
    return sessionId;
  } catch {
    return null;
  }
}

/** Stateless check used by edge middleware, where no database call is made. */
export function verifySessionToken(token: string | undefined | null): boolean {
  return readSessionToken(token) !== null;
}

/**
 * Cookie options scoped to the request host.
 *
 * Production `.indtecexpo.com` hosts get `Domain=.indtecexpo.com` so the session
 * set on `secure.indtecexpo.com` reaches `app.indtecexpo.com`. Any other host
 * (localhost, `*.workers.dev` staging workers, staging subdomains outside the
 * parent domain) gets a host-only cookie — setting `Domain=.indtecexpo.com` on a
 * non-INDTEC host would be rejected outright by the browser.
 *
 * When `host` is omitted, legacy behavior is preserved for existing callers.
 */
export function sessionCookieOptionsForHost(host?: string | null) {
  const isProd = process.env.NODE_ENV === "production";
  const hostname = host ? host.split(":")[0].toLowerCase() : null;

  let domain: string | undefined;
  if (!hostname) {
    domain = isProd ? ADMIN_COOKIE_DOMAIN : undefined;
  } else if (
    hostname === "indtecexpo.com" ||
    hostname.endsWith(".indtecexpo.com")
  ) {
    domain = ADMIN_COOKIE_DOMAIN;
  }

  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isProd,
    path: "/",
    ...(domain ? { domain } : {}),
    maxAge: SESSION_TTL_MS / 1000,
  };
}

/** Legacy constant retained for callers that do not have a request host handy. */
export const sessionCookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  ...(process.env.NODE_ENV === "production"
    ? { domain: ADMIN_COOKIE_DOMAIN }
    : {}),
  maxAge: SESSION_TTL_MS / 1000,
};
