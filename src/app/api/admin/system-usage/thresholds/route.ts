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
import { updateThresholds, type ThresholdUpdateEntry } from "@/lib/quota-alerts";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const admin = await getAdmin();
  if (!admin) return unauthorized();
  if (!canAccess(admin, "superadmin")) return forbidden();
  if (!isSameOrigin(request)) return forbidden();

  const limited = rateLimit(`quota-thresholds:${admin.id}:${clientIp(request)}`, 12, 60_000);
  if (!limited.ok) return tooManyRequests();

  try {
    const raw: unknown = await request.json().catch(() => null);
    const entries: unknown = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { thresholds?: unknown }).thresholds)
        ? (raw as { thresholds: unknown[] }).thresholds
        : null;

    if (!Array.isArray(entries)) {
      return Response.json(
        { ok: false, message: "Expected a thresholds array." },
        { status: 400 },
      );
    }

    const result = await updateThresholds(
      entries as ThresholdUpdateEntry[],
      admin.email,
      { env: getCloudflareEnvSafe() },
    );
    return Response.json(result, {
      status: result.ok ? 200 : (result.status ?? 400),
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("[api/admin/system-usage/thresholds POST]", error instanceof Error ? error.message : "error");
    return serverError();
  }
}
