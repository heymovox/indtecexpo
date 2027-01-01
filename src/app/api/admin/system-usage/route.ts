import { getAdmin, serverError, unauthorized, forbidden } from "@/app/api/admin/_lib/auth";
import { canAccess } from "@/lib/admin-auth";
import { getCloudflareEnvSafe } from "@/lib/d1";
import { getUsageSnapshot } from "@/lib/quota-snapshot";

export const dynamic = "force-dynamic";

export async function GET() {
  const admin = await getAdmin();
  if (!admin) return unauthorized();
  if (!canAccess(admin, "admin")) return forbidden();

  try {
    const snapshot = await getUsageSnapshot({ env: getCloudflareEnvSafe() });
    return Response.json(snapshot, {
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("[api/admin/system-usage GET]", error instanceof Error ? error.message : "error");
    return serverError();
  }
}
