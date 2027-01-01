import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getAdmin } from "@/app/api/admin/_lib/auth";
import { canAccess } from "@/lib/admin-auth";
import { getCloudflareEnvSafe } from "@/lib/d1";
import { getAlerts } from "@/lib/quota-alerts";
import { SystemAlertsClient } from "../SystemAlertsClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "System Alerts | INDTEC EXPO Admin",
  robots: { index: false, follow: false },
};

type RawSearchParams = { [key: string]: string | string[] | undefined };

function firstParam(sp: RawSearchParams, key: string): string | undefined {
  const v = sp[key];
  return Array.isArray(v) ? v[0] : v;
}

function pickAllowed(raw: string | undefined, allowed: string[], fallback: string): string {
  return raw && allowed.includes(raw) ? raw : fallback;
}

export default async function SystemAlertsPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  const identity = await getAdmin();
  if (!identity) redirect("/admin/login");
  if (!canAccess(identity, "admin")) notFound();

  const sp = await searchParams;
  const initialFilters = {
    status: pickAllowed(firstParam(sp, "status"), ["all", "unresolved", "active", "acknowledged", "resolved"], "unresolved"),
    service: pickAllowed(firstParam(sp, "service"), ["all", "D1", "Workers", "R2"], "all"),
    alertType: pickAllowed(firstParam(sp, "alertType"), ["all", "quota_threshold", "worker_errors", "test"], "all"),
  };

  const initialData = await getAlerts(
    { page: 1, pageSize: 25, ...initialFilters },
    { env: getCloudflareEnvSafe() },
  );

  return (
    <SystemAlertsClient
      initialData={initialData}
      initialFilters={initialFilters}
      isSuperadmin={identity.role === "superadmin"}
    />
  );
}
