import type { NextRequest } from "next/server";
import { cookies } from "next/headers";
import {
  ADMIN_SESSION_COOKIE,
  endSession,
  sessionCookieOptionsForHost,
} from "@/lib/admin-auth";
import { requireAdmin, serverError } from "@/app/api/admin/_lib/auth";

export async function POST(request: NextRequest) {
  const denied = await requireAdmin();
  if (denied) return denied;

  try {
    const jar = await cookies();
    // Revoke the row, not just the cookie: a copied cookie must stop working.
    await endSession(jar.get(ADMIN_SESSION_COOKIE)?.value);
    // Expire with matching domain/path attributes so both host-only cookies
    // (localhost / workers.dev staging) and `.indtecexpo.com` domain cookies clear.
    const options = sessionCookieOptionsForHost(request.headers.get("host"));
    jar.set(ADMIN_SESSION_COOKIE, "", {
      ...options,
      maxAge: 0,
      expires: new Date(0),
    });
    return Response.json({ ok: true });
  } catch (error) {
    console.error("[api/admin/logout]", error);
    return serverError();
  }
}
