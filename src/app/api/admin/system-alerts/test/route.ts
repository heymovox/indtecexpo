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
import { createTestAlert } from "@/lib/quota-monitor";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const admin = await getAdmin();
  if (!admin) return unauthorized();
  if (!canAccess(admin, "superadmin")) return forbidden();
  if (!isSameOrigin(request)) return forbidden();

  const limited = rateLimit(`quota-test-alert:${admin.id}:${clientIp(request)}`, 4, 60_000);
  if (!limited.ok) return tooManyRequests();

  try {
    const result = await createTestAlert(admin.email, {
      env: getCloudflareEnvSafe(),
    });
    return Response.json(result, {
      status: result.ok ? 200 : (result.status ?? 400),
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("[api/admin/system-alerts/test POST]", error instanceof Error ? error.message : "error");
    return serverError();
  }
}
