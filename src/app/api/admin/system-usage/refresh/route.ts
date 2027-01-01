import type { NextRequest } from "next/server";
import {
  forbidden,
  getAdmin,
  serverError,
  tooManyRequests,
  unauthorized,
} from "@/app/api/admin/_lib/auth";
import { canAccess } from "@/lib/admin-auth";
import { getCloudflareEnvSafe } from "@/lib/d1";
import { clientIp, isSameOrigin, rateLimit } from "@/lib/protection";
import { runQuotaChecks } from "@/lib/quota-monitor";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const admin = await getAdmin();
  if (!admin) return unauthorized();
  if (!canAccess(admin, "admin")) return forbidden();
  if (!isSameOrigin(request)) return forbidden();

  const limited = rateLimit(`quota-refresh:${admin.id}:${clientIp(request)}`, 6, 60_000);
  if (!limited.ok) return tooManyRequests();

  try {
    const result = await runQuotaChecks(getCloudflareEnvSafe(), {
      force: true,
      trigger: "manual",
    });
    // Operational outcomes (not_configured / graphql_error / TTL skip) are
    // recorded in quota_sync_state and returned with HTTP 200 so the dashboard
    // can toast `message` and refresh to show the recorded state. Only a missing
    // D1 binding is an infrastructure 503.
    const status = result.reason === "d1_not_bound" ? 503 : 200;
    return Response.json(result, {
      status,
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("[api/admin/system-usage/refresh POST]", error instanceof Error ? error.message : "error");
    return serverError();
  }
}
