/**
 * Which site is this?
 *
 * The deployment is split across three hosts so the public marketing site
 * exposes no admin surface at all:
 *
 *   indtecexpo.com          public site only
 *   secure.indtecexpo.com   login gateway only
 *   app.indtecexpo.com      admin dashboard only
 *
 * Request routing is decided from the Host header in proxy.ts, never from a
 * query parameter, so the split cannot be walked around from the browser.
 */

/** Production hostnames that serve the dashboard and the login gateway. */
const ADMIN_HOSTS = ["app.indtecexpo.com", "secure.indtecexpo.com"] as const;

/**
 * True only outside production, and only when the build also says so.
 *
 * Both checks matter: NODE_ENV alone is not enough, because a production build
 * that forgot NEXT_PUBLIC_APP_ENV would otherwise accept the development hosts
 * and strip the admin off the public site.
 */
function devHostAllowed(): boolean {
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.NEXT_PUBLIC_APP_ENV !== "production"
  );
}

/** Exported so the middleware can keep the local login form usable. */
export const isDevelopmentHost = devHostAllowed;

/**
 * Hostnames that stand in for the subdomains on localhost.
 *
 * localhost and 127.0.0.1 map to the admin host so the usual `next dev`
 * workflow keeps working untouched. The public site can still be exercised
 * locally by pointing indtecexpo.com at 127.0.0.1 in the hosts file.
 */
const DEV_ADMIN_HOSTS = [
  "localhost",
  "127.0.0.1",
  "admin.localhost",
  "app.localhost",
  "admin.indtecexpo.local",
  "app.indtecexpo.local",
] as const;

const DEV_GATEWAY_HOSTS = [
  "secure.localhost",
  "secure.indtecexpo.local",
] as const;

export type SiteHost = "public" | "admin" | "gateway";

const PRODUCTION_ONLY_HOSTS = new Set([
  "indtecexpo.com",
  "www.indtecexpo.com",
  "app.indtecexpo.com",
  "secure.indtecexpo.com",
]);

export interface StagingHosts {
  public: string;
  gateway: string;
  admin: string;
}

function cleanHostname(value: string | undefined): string | null {
  if (!value) return null;
  const h = value.trim().split(":")[0].toLowerCase();
  return h || null;
}

/**
 * Explicit staging host overrides, read at request time (never at module load).
 *
 * Honored ONLY when all three STAGING_*_HOST variables are set to three
 * distinct non-production hostnames. Production `*.indtecexpo.com` names are
 * refused outright so a stray staging variable can never alter production
 * routing or claim a production subdomain.
 *
 * Used on Cloudflare Workers staging where `workers.dev` gives each environment
 * a real HTTPS hostname that cannot use `NODE_ENV !== "production"` dev rules.
 */
export function getStagingHosts(): StagingHosts | null {
  const pub = cleanHostname(process.env.STAGING_PUBLIC_HOST);
  const gw = cleanHostname(process.env.STAGING_GATEWAY_HOST);
  const adm = cleanHostname(process.env.STAGING_ADMIN_HOST);
  if (!pub || !gw || !adm) return null;
  if (new Set([pub, gw, adm]).size !== 3) return null;
  for (const h of [pub, gw, adm]) {
    if (PRODUCTION_ONLY_HOSTS.has(h)) return null;
    if (h === "indtecexpo.com" || h.endsWith(".indtecexpo.com")) return null;
  }
  return { public: pub, gateway: gw, admin: adm };
}

function stagingRoleForHostname(hostname: string): SiteHost | null {
  const s = getStagingHosts();
  if (!s) return null;
  if (hostname === s.public) return "public";
  if (hostname === s.gateway) return "gateway";
  if (hostname === s.admin) return "admin";
  return null;
}

export function isStagingRequestHost(host: string | null): boolean {
  if (!host) return false;
  return stagingRoleForHostname(host.split(":")[0].toLowerCase()) !== null;
}

export function resolveSiteHost(host: string | null): SiteHost {
  if (!host) return "public";

  // Compare with any port stripped so localhost works with or without one.
  const hostname = host.split(":")[0].toLowerCase();

  const stagingRole = stagingRoleForHostname(hostname);
  if (stagingRole) return stagingRole;

  if (devHostAllowed()) {
    if ((DEV_GATEWAY_HOSTS as readonly string[]).includes(hostname)) {
      return "gateway";
    }
    if ((DEV_ADMIN_HOSTS as readonly string[]).includes(hostname)) {
      return "admin";
    }
  }

  if ((ADMIN_HOSTS as readonly string[]).includes(hostname)) {
    return hostname.startsWith("secure.") ? "gateway" : "admin";
  }

  return "public";
}

/**
 * Where the browser goes after a successful login.
 *
 * Hard-coded on purpose. Reading this from a query parameter would turn the
 * post-login navigation into an open redirect.
 */
export const POST_LOGIN_URL = "https://app.indtecexpo.com/admin";

const PRODUCTION_GATEWAY_ORIGIN = "https://secure.indtecexpo.com";

/** Gateway base URL for redirects: fixed production value unless staging host. */
export function gatewayOriginForHost(hostHeader?: string | null): string {
  if (isStagingRequestHost(hostHeader ?? null)) {
    return `https://${getStagingHosts()!.gateway}`;
  }
  return PRODUCTION_GATEWAY_ORIGIN;
}

/**
 * Post-login destination. On staging this is restricted to `https://<STAGING_ADMIN_HOST>`
 * so a misconfigured variable can never turn login into an open redirect.
 */
export function postLoginUrlForHost(hostHeader?: string | null): string {
  if (isStagingRequestHost(hostHeader ?? null)) {
    const s = getStagingHosts()!;
    const configured = process.env.STAGING_POST_LOGIN_URL?.trim();
    if (configured) {
      try {
        const url = new URL(configured);
        if (url.protocol === "https:" && url.hostname.toLowerCase() === s.admin) {
          return url.toString();
        }
      } catch {
        /* fall through to derived staging admin URL */
      }
    }
    return `https://${s.admin}/admin`;
  }
  return POST_LOGIN_URL;
}

/**
 * Whether `/admin/login` may render directly on the admin host without bouncing
 * to the gateway host. True on local dev hosts and on STAGING_ADMIN_HOST (where
 * `workers.dev` is a public suffix and browsers scope cookies per host).
 */
export function adminLoginOnAdminHostAllowed(hostHeader?: string | null): boolean {
  if (isDevelopmentHost()) return true;
  if (!hostHeader) return false;
  const s = getStagingHosts();
  if (!s) return false;
  return hostHeader.split(":")[0].toLowerCase() === s.admin;
}


/** Same-origin landing path used when a request arrives on the admin host. */
export const ADMIN_LANDING_PATH = "/admin";

/**
 * Cookies must span all three hosts for the gateway handover to work: the
 * session is issued on secure.indtecexpo.com and read on app.indtecexpo.com.
 *
 * Applied only in production. A cookie whose Domain does not match the current
 * host is discarded outright, which would log everyone out on localhost.
 */
export const ADMIN_COOKIE_DOMAIN = ".indtecexpo.com";