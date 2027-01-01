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
import { acknowledgeAlert } from "@/lib/quota-alerts";

export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const admin = await getAdmin();
  if (!admin) return unauthorized();
  if (!canAccess(admin, "admin")) return forbidden();
  if (!isSameOrigin(request)) return forbidden();

  const limited = rateLimit(`quota-ack:${admin.id}:${clientIp(request)}`, 30, 60_000);
  if (!limited.ok) return tooManyRequests();

  try {
    const { id } = await params;
    const result = await acknowledgeAlert(id, admin.email, {
      env: getCloudflareEnvSafe(),
    });
    return Response.json(result, {
      status: result.ok ? 200 : (result.status ?? 400),
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("[api/admin/system-alerts/[id]/acknowledge POST]", error instanceof Error ? error.message : "error");
    return serverError();
  }
}
