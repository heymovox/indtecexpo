"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/admin/ToastProvider";
import { formatMetricValue, formatUtcTimestamp } from "@/lib/quota-catalog";
import type { QuotaMetricCard } from "@/lib/quota-types";

interface DraftRow {
  metricKey: string;
  label: string;
  service: string;
  referenceLabel: string;
  t50: string;
  t70: string;
  t85: string;
  t95: string;
  t100: string;
  enabled: boolean;
}

function buildDrafts(cards: QuotaMetricCard[]): DraftRow[] {
  return cards
    .filter((c) => c.def.alertable)
    .map((c) => {
      const t = c.thresholds;
      return {
        metricKey: c.def.key,
        label: c.def.shortLabel,
        service: c.def.service,
        referenceLabel: `${formatMetricValue(c.def.freeQuota, c.def.unit)} (${c.def.unit})`,
        t50: String(t?.t50 ?? 50),
        t70: String(t?.t70 ?? 70),
        t85: String(t?.t85 ?? 85),
        t95: String(t?.t95 ?? 95),
        t100: String(t?.t100 ?? 100),
        enabled: t?.enabled ?? c.def.defaultEnabled,
      };
    });
}

function ThresholdEditorForm({ cards }: { cards: QuotaMetricCard[] }) {
  const router = useRouter();
  const { toast } = useToast();
  const [rows, setRows] = useState<DraftRow[]>(() => buildDrafts(cards));
  const [saving, setSaving] = useState(false);

  function update(key: string, field: keyof DraftRow, value: string | boolean) {
    setRows((prev) =>
      prev.map((r) => (r.metricKey === key ? { ...r, [field]: value } : r)),
    );
  }

  async function saveAll() {
    if (saving) return;
    const entries = [];
    for (const r of rows) {
      const nums = [r.t50, r.t70, r.t85, r.t95, r.t100].map((s) => Number(s));
      if (nums.some((n) => !Number.isFinite(n) || n < 1 || n > 1000)) {
        toast("error", `Invalid threshold on ${r.label}`, "Each level must be a number between 1 and 1000.");
        return;
      }
      for (let i = 1; i < nums.length; i++) {
        if (nums[i] < nums[i - 1]) {
          toast("error", `Thresholds must not decrease on ${r.label}`, "50% ≤ 70% ≤ 85% ≤ 95% ≤ 100% (values may be equal).");
          return;
        }
      }
      entries.push({
        metricKey: r.metricKey,
        t50: nums[0],
        t70: nums[1],
        t85: nums[2],
        t95: nums[3],
        t100: nums[4],
        enabled: r.enabled,
      });
    }

    setSaving(true);
    try {
      const res = await fetch("/api/admin/system-usage/thresholds", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thresholds: entries }),
      });
      const data = (await res.json().catch(() => null)) as { message?: string } | null;
      if (res.ok && data?.message !== undefined) {
        toast("success", "Thresholds saved", data.message);
      } else if (res.ok) {
        toast("success", "Thresholds saved", "Alert thresholds updated immediately for the next quota check.");
      } else {
        toast("error", "Could not save thresholds", data?.message ?? `HTTP ${res.status}`);
      }
      router.refresh();
    } catch {
      toast("error", "Network error", "Could not reach the threshold API. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  const levels = ["t50", "t70", "t85", "t95", "t100"] as const;

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-steel-600">
        Levels are percentages of each metric&apos;s reference budget shown below (1–1000%, non-decreasing).
        Alerts fire at the highest crossed enabled level, notify once per crossing, step down only below{" "}
        <code className="rounded bg-steel-100 px-1 py-0.5 text-[11px]">level − 5</code> percentage points,
        and auto-recover below <code className="rounded bg-steel-100 px-1 py-0.5 text-[11px]">threshold − 5</code>.
        Workers errors are an opt-in operational signal compared against a 100,000 reference count (not a Free quota).
      </p>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-xs">
          <thead>
            <tr className="border-b border-steel-200 bg-steel-50 text-[10px] uppercase tracking-[0.12em] text-steel-500">
              <th className="px-3 py-2 font-semibold">Metric</th>
              <th className="px-3 py-2 font-semibold">Enabled</th>
              {levels.map((l) => (
                <th key={l} className="px-3 py-2 font-semibold">Level {l.slice(1)}%</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.metricKey} className="border-b border-steel-100 last:border-b-0">
                <td className="px-3 py-2.5">
                  <p className="font-semibold text-navy-900">{r.label}</p>
                  <p className="text-[11px] text-steel-500">{r.service} · ref: {r.referenceLabel}</p>
                </td>
                <td className="px-3 py-2.5">
                  <label className="inline-flex items-center gap-2 text-xs font-medium text-navy-900">
                    <input
                      type="checkbox"
                      checked={r.enabled}
                      onChange={(e) => update(r.metricKey, "enabled", e.target.checked)}
                      className="h-4 w-4 accent-brand-600"
                    />
                    {r.enabled ? "On" : "Off"}
                  </label>
                </td>
                {levels.map((l) => (
                  <td key={l} className="px-3 py-2.5">
                    <input
                      type="number"
                      min={1}
                      max={1000}
                      step={1}
                      aria-label={`${r.label} ${l}`}
                      value={r[l]}
                      onChange={(e) => update(r.metricKey, l, e.target.value)}
                      className="w-20 rounded-lg border border-steel-200 bg-white px-2 py-1.5 text-xs text-navy-900 outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-200/60"
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {cards.some((c) => c.def.alertable && c.thresholds?.updatedAt) ? (
        <p className="text-[11px] text-steel-500">
          Last updated:{" "}
          {formatUtcTimestamp(
            cards
              .filter((c) => c.thresholds?.updatedAt)
              .map((c) => c.thresholds!.updatedAt!)
              .sort()
              .at(-1) ?? null,
          )}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={saveAll}>
          {saving ? "Saving…" : "Save all thresholds"}
        </button>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={saving}
          onClick={() => setRows(buildDrafts(cards))}
        >
          Reset unsaved edits
        </button>
        <span className="text-[11px] text-steel-500">Superadmin only · changes apply to the next cron or manual refresh.</span>
      </div>
    </div>
  );
}

export function ThresholdEditor({ cards }: { cards: QuotaMetricCard[] }) {
  const signature = cards
    .filter((c) => c.def.alertable)
    .map((c) => {
      const t = c.thresholds;
      return `${c.def.key}:${t?.t50 ?? 50}:${t?.t70 ?? 70}:${t?.t85 ?? 85}:${t?.t95 ?? 95}:${t?.t100 ?? 100}:${t?.enabled ?? true}:${t?.updatedAt ?? ""}`;
    })
    .join("|");
  return <ThresholdEditorForm key={signature} cards={cards} />;
}
