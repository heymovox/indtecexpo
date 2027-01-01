import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getAdmin } from "@/app/api/admin/_lib/auth";
import { canAccess } from "@/lib/admin-auth";
import { getCloudflareEnvSafe } from "@/lib/d1";
import { getUsageSnapshot } from "@/lib/quota-snapshot";
import { SystemUsageClient } from "../SystemUsageClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "System Usage | INDTEC EXPO Admin",
  robots: { index: false, follow: false },
};

export default async function SystemUsagePage() {
  const identity = await getAdmin();
  if (!identity) redirect("/admin/login");
  if (!canAccess(identity, "admin")) notFound();

  // Reads ONLY local D1 monitoring tables + free meta.size_after (0 GraphQL calls).
  const snapshot = await getUsageSnapshot({ env: getCloudflareEnvSafe() });

  return <SystemUsageClient snapshot={snapshot} isSuperadmin={identity.role === "superadmin"} />;
}
