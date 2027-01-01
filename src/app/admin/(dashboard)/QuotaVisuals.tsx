"use client";

import type { WarningStatus } from "@/lib/quota-types";
import { formatCompactNumber, formatMetricValue, type QuotaUnit } from "@/lib/quota-catalog";

export function warningBadge(status: WarningStatus): { label: string; className: string; barColor: string } {
  switch (status) {
    case "critical":
      return { label: "Critical (≥95%)", className: "bg-signal-50 text-signal-700 border-signal-100", barColor: "#D9232E" };
    case "warning":
      return { label: "Warning (≥70%)", className: "bg-amber-50 text-amber-800 border-amber-200", barColor: "#D97706" };
    case "info":
      return { label: "Elevated (≥50%)", className: "bg-blue-50 text-blue-700 border-blue-200", barColor: "#1F74DD" };
    case "unknown":
      return { label: "No reading", className: "bg-steel-100 text-steel-600 border-steel-200", barColor: "#94A3B8" };
    default:
      return { label: "Normal", className: "bg-emerald-50 text-emerald-700 border-emerald-200", barColor: "#0F9D58" };
  }
}

export function severityBadge(severity: string): string {
  if (severity === "critical") return "bg-signal-50 text-signal-700 border-signal-100";
  if (severity === "warning") return "bg-amber-50 text-amber-800 border-amber-200";
  return "bg-blue-50 text-blue-700 border-blue-200";
}

export function alertStatusBadge(status: string): string {
  if (status === "active") return "bg-signal-50 text-signal-700 border-signal-100";
  if (status === "acknowledged") return "bg-amber-50 text-amber-800 border-amber-200";
  return "bg-emerald-50 text-emerald-700 border-emerald-200";
}

export function serviceBadge(service: string): string {
  if (service === "D1") return "bg-blue-50 text-blue-700 border-blue-200";
  if (service === "Workers") return "bg-violet-50 text-violet-700 border-violet-200";
  if (service === "R2") return "bg-teal-50 text-teal-700 border-teal-200";
  return "bg-steel-100 text-steel-600 border-steel-200";
}

/**
 * Horizontal quota bar with threshold tick marks. SVG rects/lines only; ticks
 * use vectorEffect="non-scaling-stroke" so 1px ticks stay crisp when stretched.
 */
export function QuotaBar({
  pct,
  ticks = [],
  color,
  maxScalePct,
}: {
  pct: number | null;
  ticks?: number[];
  color: string;
  maxScalePct?: number;
}) {
  const scaleMax = Math.max(100, maxScalePct ?? 0, pct !== null && pct > 100 ? Math.min(pct, 400) : 100);
  const fillWidth = pct === null ? 0 : Math.min(100, (Math.min(pct, scaleMax) / scaleMax) * 100);
  const overflowBeyond100 = pct !== null && pct > 100;
  return (
    <div>
      <svg
        viewBox="0 0 400 18"
        className="h-4 w-full"
        preserveAspectRatio="none"
        role="img"
        aria-label={pct === null ? "No usage reading" : `Usage ${pct.toFixed(1)}% of budget`}
      >
        <rect x={0} y={3} width={400} height={12} rx={4} fill="#EAEEF3" />
        {fillWidth > 0 ? (
          <rect
            x={0}
            y={3}
            width={(fillWidth / 100) * 400}
            height={12}
            rx={4}
            fill={color}
          />
        ) : null}
        {overflowBeyond100 ? (
          <rect x={397} y={1} width={3} height={16} fill="#D9232E" />
        ) : null}
        {ticks.map((t, idx) => {
          const posPct = (t / scaleMax) * 100;
          if (posPct < 0 || posPct > 100) return null;
          const x = (posPct / 100) * 400;
          return (
            <line
              key={`${t}-${idx}`}
              x1={x}
              x2={x}
              y1={1}
              y2={17}
              stroke="#475569"
              strokeOpacity={0.55}
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
        {scaleMax > 100 ? (
          <line
            x1={(100 / scaleMax) * 400}
            x2={(100 / scaleMax) * 400}
            y1={0}
            y2={18}
            stroke="#D9232E"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
      </svg>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10px] text-steel-500">
        <span>0</span>
        {scaleMax > 100 ? <span className="text-signal-600">Red line = 100% of Free quota</span> : null}
        <span>{scaleMax === 100 ? "100% of Free budget" : `Scale: ${Math.round(scaleMax)}%`}</span>
      </div>
    </div>
  );
}

/** Daily history sparkline (values in metric units). Pure inline SVG. */
export function Sparkline({
  values,
  color = "#0F5FBF",
  label,
}: {
  values: number[];
  color?: string;
  label: string;
}) {
  if (values.length < 2) return null;
  const w = 300;
  const h = 56;
  const pad = 4;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = max - min || 1;
  const pts = values.map((v, i) => {
    const x = pad + (i / (values.length - 1)) * (w - 2 * pad);
    const y = h - pad - ((v - min) / span) * (h - 2 * pad);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const area = `${pad},${h - pad} ${pts.join(" ")} ${w - pad},${h - pad}`;
  const last = pts[pts.length - 1].split(",");
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="h-12 w-full"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      <polygon points={area} fill={color} fillOpacity={0.1} />
      <polyline
        points={pts.join(" ")}
        fill="none"
        stroke={color}
        strokeWidth={1.8}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
      <circle cx={Number(last[0])} cy={Number(last[1])} r={2.5} fill={color} />
    </svg>
  );
}

export interface BarSeries {
  label: string;
  color: string;
  values: number[];
}

/** Grouped bar chart for daily trends. Inline SVG with native <title> tooltips. */
export function GroupedBarTrend({
  dates,
  series,
  unit,
  formatValue,
  label,
}: {
  dates: string[];
  series: BarSeries[];
  unit?: QuotaUnit | string;
  formatValue?: (v: number) => string;
  label: string;
}) {
  if (dates.length === 0) return null;
  const fmt = formatValue ?? ((v: number) => formatMetricValue(v, unit ?? "rows"));
  const w = 760;
  const h = 200;
  const top = 14;
  const bottom = 32;
  const left = 8;
  const right = 8;
  const plotH = h - top - bottom;
  const plotW = w - left - right;
  const max = Math.max(1, ...series.flatMap((s) => s.values));
  const groupW = plotW / dates.length;
  const barW = Math.max(1.5, Math.min(9, (groupW * 0.8) / Math.max(1, series.length)));
  const tickIndexes = Array.from(
    new Set([0, Math.floor((dates.length - 1) / 4), Math.floor((dates.length - 1) / 2), Math.floor(((dates.length - 1) * 3) / 4), dates.length - 1]),
  ).sort((a, b) => a - b);

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-4 text-xs text-steel-600">
        {series.map((s) => (
          <span key={s.label} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="h-auto w-full" role="img" aria-label={label}>
        <title>{label}</title>
        {[0, 0.5, 1].map((frac) => {
          const y = top + plotH - frac * plotH;
          return (
            <g key={frac}>
              <line x1={left} x2={w - right} y1={y} y2={y} stroke="#EAEEF3" strokeWidth={1} />
              <text x={left + 2} y={y - 2} fontSize={9} fill="#64748B">
                {formatCompactNumber(max * frac)}
              </text>
            </g>
          );
        })}
        {dates.map((date, di) => {
          const cx = left + di * groupW + groupW / 2;
          const totalW = barW * series.length;
          const startX = cx - totalW / 2;
          return (
            <g key={date}>
              {series.map((s, si) => {
                const v = s.values[di] ?? 0;
                const bh = (v / max) * plotH;
                const x = startX + si * barW;
                const y = top + plotH - bh;
                return (
                  <rect
                    key={s.label}
                    x={x}
                    y={Math.max(top, y)}
                    width={barW}
                    height={Math.max(v > 0 ? 1 : 0, bh)}
                    fill={s.color}
                    rx={1}
                  >
                    <title>{`${date} · ${s.label}: ${fmt(v)}`}</title>
                  </rect>
                );
              })}
            </g>
          );
        })}
        {tickIndexes.map((idx) => (
          <text
            key={idx}
            x={left + idx * groupW + groupW / 2}
            y={h - 10}
            textAnchor="middle"
            fontSize={10}
            fill="#475569"
          >
            {dates[idx]?.slice(5) ?? ""}
          </text>
        ))}
      </svg>
    </div>
  );
}

export function MeterRow({
  label,
  valueLabel,
  fraction,
  note,
  color = "#0F5FBF",
}: {
  label: string;
  valueLabel: string;
  fraction: number | null;
  note?: string;
  color?: string;
}) {
  const pct = fraction === null || !Number.isFinite(fraction) ? 0 : Math.min(100, Math.max(0, fraction * 100));
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-navy-900">{label}</span>
        <span className="tabular-nums font-semibold text-navy-900">{valueLabel}</span>
      </div>
      <svg viewBox="0 0 200 10" className="mt-1 h-2 w-full" preserveAspectRatio="none" aria-hidden="true">
        <rect x={0} y={0} width={200} height={10} rx={3} fill="#EAEEF3" />
        <rect x={0} y={0} width={(pct / 100) * 200} height={10} rx={3} fill={color} />
      </svg>
      {note ? <p className="mt-0.5 text-[11px] text-steel-500">{note}</p> : null}
    </div>
  );
}
