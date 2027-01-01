import type { NextRequest } from "next/server";
import {
  forbidden,
  getAdmin,
  serverError,
  unauthorized,
} from "@/app/api/admin/_lib/auth";
import { canAccess } from "@/lib/admin-auth";
import { getCloudflareEnvSafe } from "@/lib/d1";
import { getAlerts } from "@/lib/quota-alerts";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const admin = await getAdmin();
  if (!admin) return unauthorized();
  if (!canAccess(admin, "admin")) return forbidden();

  try {
    const sp = request.nextUrl.searchParams;
    const page = Number(sp.get("page") ?? "1");
    const pageSize = Number(sp.get("pageSize") ?? "25");
    const result = await getAlerts(
      {
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : 25,
        status: sp.get("status") ?? undefined,
        resolutionStatus: sp.get("resolutionStatus") ?? undefined,
        service: sp.get("service") ?? undefined,
        alertType: sp.get("alertType") ?? undefined,
        metricKey: sp.get("metricKey") ?? undefined,
      },
      { env: getCloudflareEnvSafe() },
    );
    return Response.json(result, {
      status: result.monitoringAvailable || result.ok ? 200 : 503,
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("[api/admin/system-alerts GET]", error instanceof Error ? error.message : "error");
    return serverError();
  }
}
