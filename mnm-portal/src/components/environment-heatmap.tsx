"use client";

import React, { useMemo, useState } from "react";
import { Badge, Empty, Tabs } from "@cloudflare/kumo";
import { GridFourIcon } from "@phosphor-icons/react";
import { formatDateTimeWithSeconds } from "@/lib/format";

export type GridKey = "1m" | "5m" | "15m" | "30m" | "1h" | "6h" | "1d";
type MetricFilter = "all" | "temp" | "humidity" | "light" | "pir";

export interface HeatmapBucket {
  timestamp: number;
  envSamples: number;
  tempC: number | null;
  humidityPct: number | null;
  lightPct: number | null;
  pirMotionCount: number | null;
}

export interface HeatmapPayload {
  grid: GridKey;
  gridSeconds: number;
  startMs: number;
  endMs: number;
  capped: boolean;
  buckets: HeatmapBucket[];
}

interface EnvironmentHeatmapProps {
  heatmap: HeatmapPayload | null;
  grid: GridKey;
  onGridChange: (g: GridKey) => void;
  isDarkMode: boolean;
  loading?: boolean;
}

type Rgb = [number, number, number];

const TEMP_STOPS_LIGHT: Rgb[] = [
  [254, 243, 199], // #FEF3C7
  [253, 186, 116], // #FDBA74
  [249, 115, 22], // #F97316
  [220, 38, 38], // #DC2626
];

const TEMP_STOPS_DARK: Rgb[] = [
  [69, 26, 3], // #451A03
  [154, 52, 18], // #9A3412
  [234, 88, 12], // #EA580C
  [239, 68, 68], // #EF4444
];

const HUM_STOPS_LIGHT: Rgb[] = [
  [224, 242, 254], // #E0F2FE
  [125, 211, 252], // #7DD3FC
  [14, 165, 233], // #0EA5E9
  [29, 78, 216], // #1D4ED8
];

const HUM_STOPS_DARK: Rgb[] = [
  [12, 45, 72], // #0C2D48
  [3, 105, 161], // #0369A1
  [2, 132, 199], // #0284C7
  [56, 189, 248], // #38BDF8
];

const LIGHT_STOPS_LIGHT: Rgb[] = [
  [254, 252, 232], // #FEFCE8
  [254, 240, 138], // #FEF08A
  [250, 204, 21], // #FACC15
  [202, 138, 4], // #CA8A04
];

const LIGHT_STOPS_DARK: Rgb[] = [
  [66, 32, 6], // #422006
  [133, 77, 14], // #854D0E
  [202, 138, 4], // #CA8A04
  [250, 204, 21], // #FACC15
];

const PIR_STOPS_LIGHT: Rgb[] = [
  [243, 232, 255], // #F3E8FF
  [192, 132, 252], // #C084FC
  [147, 51, 234], // #9333EA
  [190, 24, 93], // #BE185D
];

const PIR_STOPS_DARK: Rgb[] = [
  [59, 7, 100], // #3B0764
  [126, 34, 206], // #7E22CE
  [168, 85, 247], // #A855F7
  [244, 63, 94], // #F43F5E
];

function interpolateColor(stops: Rgb[], t: number): { bg: string; fg: string } {
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const c0 = stops[idx];
  const c1 = stops[idx + 1];
  const r = Math.round(c0[0] + (c1[0] - c0[0]) * frac);
  const g = Math.round(c0[1] + (c1[1] - c0[1]) * frac);
  const b = Math.round(c0[2] + (c1[2] - c0[2]) * frac);
  // Relative luminance (sRGB approximation) for crisp contrast.
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return {
    bg: `rgb(${r}, ${g}, ${b})`,
    fg: lum > 0.57 ? "#0f172a" : "#f8fafc",
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDayShort(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "2-digit" });
}

function formatTimeShort(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

interface GridRow {
  rowKey: string;
  rowLabel: string;
  cells: Array<{
    ts: number;
    inRange: boolean;
    bucket: HeatmapBucket | null;
  }>;
}

interface GridLayout {
  colLabels: string[];
  rows: GridRow[];
  dense: boolean;
}

function getLocalRowStartMs(ts: number, grid: GridKey): number {
  const d = new Date(ts);
  if (grid === "1m") {
    const qMin = Math.floor(d.getMinutes() / 15) * 15;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), qMin, 0, 0).getTime();
  }
  if (grid === "5m") {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0, 0, 0).getTime();
  }
  if (grid === "15m") {
    const bHr = Math.floor(d.getHours() / 3) * 3;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), bHr, 0, 0, 0).getTime();
  }
  if (grid === "30m") {
    const bHr = Math.floor(d.getHours() / 6) * 6;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), bHr, 0, 0, 0).getTime();
  }
  if (grid === "1h" || grid === "6h") {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  }
  // 1d: ISO week starting Monday
  const dow = (d.getDay() + 6) % 7;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow, 0, 0, 0, 0).getTime();
}

function getColumnConfig(grid: GridKey): { colCount: number; colLabels: string[]; dense: boolean } {
  switch (grid) {
    case "1m":
      return {
        colCount: 15,
        colLabels: Array.from({ length: 15 }, (_, i) => `+${pad2(i)}m`),
        dense: false,
      };
    case "5m":
      return {
        colCount: 12,
        colLabels: Array.from({ length: 12 }, (_, i) => `:${pad2(i * 5)}`),
        dense: false,
      };
    case "15m":
      return {
        colCount: 12,
        colLabels: Array.from({ length: 12 }, (_, i) => {
          const m = i * 15;
          return `+${Math.floor(m / 60)}:${pad2(m % 60)}`;
        }),
        dense: false,
      };
    case "30m":
      return {
        colCount: 12,
        colLabels: Array.from({ length: 12 }, (_, i) => {
          const m = i * 30;
          return `+${Math.floor(m / 60)}:${pad2(m % 60)}`;
        }),
        dense: false,
      };
    case "1h":
      return {
        colCount: 24,
        colLabels: Array.from({ length: 24 }, (_, i) => pad2(i)),
        dense: true,
      };
    case "6h":
      return {
        colCount: 4,
        colLabels: ["00–06", "06–12", "12–18", "18–24"],
        dense: false,
      };
    case "1d":
      return {
        colCount: 7,
        colLabels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
        dense: false,
      };
  }
}

function formatRowLabel(rowStartMs: number, grid: GridKey): string {
  const d = new Date(rowStartMs);
  if (grid === "1h" || grid === "6h") {
    return formatDayShort(d);
  }
  if (grid === "1d") {
    return `Wk ${formatDayShort(d)}`;
  }
  return `${formatDayShort(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function buildGridLayout(heatmap: HeatmapPayload): GridLayout {
  const { grid, gridSeconds, startMs, endMs, buckets } = heatmap;
  const bucketMap = new Map<number, HeatmapBucket>();
  for (const b of buckets) {
    bucketMap.set(b.timestamp, b);
  }

  const { colCount, colLabels, dense } = getColumnConfig(grid);
  const stepMs = gridSeconds * 1000;
  const firstRowMs = getLocalRowStartMs(startMs, grid);
  const lastRowMs = getLocalRowStartMs(endMs, grid);

  const rows: GridRow[] = [];
  const rowSpanMs = stepMs * colCount;
  // Walk row by row using calendar increments for 1d/1h/6h DST safety, or stepMs otherwise.
  let curRowMs = firstRowMs;
  let safety = 0;
  while (curRowMs <= lastRowMs && safety < 400) {
    safety += 1;
    const cells: GridRow["cells"] = [];
    for (let c = 0; c < colCount; c += 1) {
      let cellTs: number;
      if (grid === "1d") {
        const base = new Date(curRowMs);
        cellTs = new Date(base.getFullYear(), base.getMonth(), base.getDate() + c, 0, 0, 0, 0).getTime();
      } else if (grid === "1h" || grid === "6h") {
        const base = new Date(curRowMs);
        const hrStep = grid === "6h" ? 6 : 1;
        cellTs = new Date(base.getFullYear(), base.getMonth(), base.getDate(), c * hrStep, 0, 0, 0).getTime();
      } else {
        cellTs = curRowMs + c * stepMs;
      }

      const inRange = cellTs >= startMs && cellTs <= endMs;
      const bucket = inRange ? bucketMap.get(cellTs) ?? null : null;
      cells.push({ ts: cellTs, inRange, bucket });
    }

    rows.push({
      rowKey: String(curRowMs),
      rowLabel: formatRowLabel(curRowMs, grid),
      cells,
    });

    if (grid === "1d") {
      const base = new Date(curRowMs);
      curRowMs = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 7, 0, 0, 0, 0).getTime();
    } else if (grid === "1h" || grid === "6h") {
      const base = new Date(curRowMs);
      curRowMs = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 0, 0, 0, 0).getTime();
    } else {
      curRowMs += rowSpanMs;
    }
  }

  return { colLabels, rows, dense };
}

type MetricKey = "tempC" | "humidityPct" | "lightPct" | "pirMotionCount";

interface MetricDescriptor {
  id: "temp" | "humidity" | "light" | "pir";
  key: MetricKey;
  title: string;
  aggLabel: string;
  stopsLight: Rgb[];
  stopsDark: Rgb[];
  formatCell: (v: number) => string;
  formatLegend: (v: number) => string;
}

const METRICS: MetricDescriptor[] = [
  {
    id: "temp",
    key: "tempC",
    title: "Temperature (°C)",
    aggLabel: "Period Avg",
    stopsLight: TEMP_STOPS_LIGHT,
    stopsDark: TEMP_STOPS_DARK,
    formatCell: (v) => `${v.toFixed(1)}°`,
    formatLegend: (v) => `${v.toFixed(1)}°C`,
  },
  {
    id: "humidity",
    key: "humidityPct",
    title: "Humidity (%)",
    aggLabel: "Period Avg",
    stopsLight: HUM_STOPS_LIGHT,
    stopsDark: HUM_STOPS_DARK,
    formatCell: (v) => `${Math.round(v)}%`,
    formatLegend: (v) => `${v.toFixed(1)}%`,
  },
  {
    id: "light",
    key: "lightPct",
    title: "Ambient Light (%)",
    aggLabel: "Period Avg",
    stopsLight: LIGHT_STOPS_LIGHT,
    stopsDark: LIGHT_STOPS_DARK,
    formatCell: (v) => `${Math.round(v)}%`,
    formatLegend: (v) => `${v.toFixed(1)}%`,
  },
  {
    id: "pir",
    key: "pirMotionCount",
    title: "PIR Motion Events",
    aggLabel: "Total Triggers",
    stopsLight: PIR_STOPS_LIGHT,
    stopsDark: PIR_STOPS_DARK,
    formatCell: (v) => String(Math.round(v)),
    formatLegend: (v) => String(Math.round(v)),
  },
];

export function EnvironmentHeatmap({
  heatmap,
  grid,
  onGridChange,
  isDarkMode,
  loading = false,
}: EnvironmentHeatmapProps) {
  const [metricFilter, setMetricFilter] = useState<MetricFilter>("all");
  const [inspectedTs, setInspectedTs] = useState<number | null>(null);

  const layout = useMemo(() => {
    if (!heatmap) return null;
    return buildGridLayout(heatmap);
  }, [heatmap]);

  const bucketByTs = useMemo(() => {
    const map = new Map<number, HeatmapBucket>();
    if (!heatmap) return map;
    for (const b of heatmap.buckets) {
      map.set(b.timestamp, b);
    }
    return map;
  }, [heatmap]);

  const visibleMetrics = useMemo(() => {
    if (metricFilter === "all") return METRICS;
    return METRICS.filter((m) => m.id === metricFilter);
  }, [metricFilter]);

  const inspectedBucket = inspectedTs !== null ? bucketByTs.get(inspectedTs) ?? null : null;

  return (
    <div className="space-y-4">
      {/* Grid Controls Row */}
      <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-elevated px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-medium text-kumo-subtle">One Grid Cell =</span>
          <Tabs
            variant="segmented"
            size="sm"
            value={grid}
            onValueChange={(v) => onGridChange(v as GridKey)}
            tabs={[
              { value: "1m", label: "1m" },
              { value: "5m", label: "5m" },
              { value: "15m", label: "15m" },
              { value: "30m", label: "30m" },
              { value: "1h", label: "1h" },
              { value: "6h", label: "6h" },
              { value: "1d", label: "1d" },
            ]}
          />
          {heatmap?.capped && (
            <Badge variant="outline">Latest 720 cells</Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-kumo-subtle">Sensor:</span>
          <Tabs
            variant="segmented"
            size="sm"
            value={metricFilter}
            onValueChange={(v) => setMetricFilter(v as MetricFilter)}
            tabs={[
              { value: "all", label: "All" },
              { value: "temp", label: "Temp" },
              { value: "humidity", label: "Humidity" },
              { value: "light", label: "Light" },
              { value: "pir", label: "PIR" },
            ]}
          />
        </div>
      </div>

      {/* Selected / Hovered Cell Inspector Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-hairline bg-kumo-base px-4 py-2 text-xs">
        {inspectedTs !== null && heatmap ? (
          <>
            <div className="font-medium text-kumo-strong">
              Cell:{" "}
              <span className="font-mono">
                {formatDateTimeWithSeconds(new Date(inspectedTs))} –{" "}
                {formatTimeShort(inspectedTs + heatmap.gridSeconds * 1000)}
              </span>
            </div>
            {inspectedBucket ? (
              <div className="flex flex-wrap items-center gap-3 font-mono text-kumo-default">
                <span>
                  Temp Avg:{" "}
                  <strong className="text-kumo-strong">
                    {inspectedBucket.tempC !== null ? `${inspectedBucket.tempC.toFixed(1)}°C` : "—"}
                  </strong>
                </span>
                <span>
                  Humidity Avg:{" "}
                  <strong className="text-kumo-strong">
                    {inspectedBucket.humidityPct !== null
                      ? `${inspectedBucket.humidityPct.toFixed(1)}%`
                      : "—"}
                  </strong>
                </span>
                <span>
                  Light Avg:{" "}
                  <strong className="text-kumo-strong">
                    {inspectedBucket.lightPct !== null
                      ? `${inspectedBucket.lightPct.toFixed(1)}%`
                      : "—"}
                  </strong>
                </span>
                <span>
                  PIR Motion:{" "}
                  <strong className="text-kumo-strong">
                    {inspectedBucket.pirMotionCount ?? 0}
                  </strong>
                </span>
                <span className="text-kumo-subtle">
                  ({inspectedBucket.envSamples} env samples)
                </span>
              </div>
            ) : (
              <span className="text-kumo-subtle">No sensor telemetry logged in this period.</span>
            )}
          </>
        ) : (
          <span className="text-kumo-subtle">
            Hover or tap any grid cell to inspect period averages and PIR motion total.
          </span>
        )}
      </div>

      {!heatmap || !layout ? (
        <div className="py-12 text-center text-sm text-kumo-subtle">
          {loading ? "Loading heatmap grid from PostgreSQL..." : "Preparing grid heatmap..."}
        </div>
      ) : heatmap.buckets.length === 0 ? (
        <Empty
          icon={<GridFourIcon size={36} />}
          title="No heatmap data in this window"
          description="OpenCR environment averages and PIR motion totals appear here once telemetry is logged in this window."
        />
      ) : (
        <div className={metricFilter === "all" ? "grid grid-cols-1 gap-5 xl:grid-cols-2" : "space-y-4"}>
          {visibleMetrics.map((metric) => {
            const values = heatmap.buckets
              .map((b) => b[metric.key])
              .filter((v): v is number => v !== null && Number.isFinite(v));

            const isPir = metric.id === "pir";
            const scaleValues = isPir ? values.filter((v) => v > 0) : values;
            const minVal = scaleValues.length > 0 ? Math.min(...scaleValues) : isPir ? 1 : 0;
            const maxVal = scaleValues.length > 0 ? Math.max(...scaleValues) : isPir ? 1 : 1;
            const stops = isDarkMode ? metric.stopsDark : metric.stopsLight;

            return (
              <div
                key={metric.id}
                className="rounded-lg border border-kumo-hairline bg-kumo-base p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-kumo-strong">
                      {metric.title}
                    </span>
                    <Badge variant="outline">{metric.aggLabel}</Badge>
                  </div>

                  {/* Color Scale Legend */}
                  <div className="flex items-center gap-1.5 text-[11px] font-mono text-kumo-subtle">
                    <span>{values.length > 0 ? metric.formatLegend(minVal) : "—"}</span>
                    <div className="flex items-center gap-0.5">
                      {[0, 0.25, 0.5, 0.75, 1].map((t) => (
                        <span
                          key={t}
                          className="inline-block h-3 w-3 rounded-[2px]"
                          style={{ backgroundColor: interpolateColor(stops, t).bg }}
                        />
                      ))}
                    </div>
                    <span>{values.length > 0 ? metric.formatLegend(maxVal) : "—"}</span>
                  </div>
                </div>

                <div className="max-h-[380px] overflow-auto">
                  <div className={layout.dense ? "min-w-[680px] space-y-1" : "min-w-[440px] space-y-1"}>
                    {/* Column Headers */}
                    <div
                      className="grid items-center gap-1"
                      style={{
                        gridTemplateColumns: `88px repeat(${layout.colLabels.length}, minmax(0, 1fr))`,
                      }}
                    >
                      <div />
                      {layout.colLabels.map((lbl) => (
                        <div
                          key={lbl}
                          className="text-center text-[10px] font-mono text-kumo-subtle select-none"
                        >
                          {lbl}
                        </div>
                      ))}
                    </div>

                    {/* Time Rows */}
                    {layout.rows.map((row) => (
                      <div
                        key={row.rowKey}
                        className="grid items-center gap-1"
                        style={{
                          gridTemplateColumns: `88px repeat(${layout.colLabels.length}, minmax(0, 1fr))`,
                        }}
                      >
                        <div className="truncate pr-1 text-right text-[10px] font-mono text-kumo-subtle select-none">
                          {row.rowLabel}
                        </div>

                        {row.cells.map((cell) => {
                          if (!cell.inRange) {
                            return (
                              <div
                                key={cell.ts}
                                className="h-7 rounded-[4px] border border-dashed border-kumo-hairline/40 opacity-25"
                              />
                            );
                          }

                          const rawVal = cell.bucket ? cell.bucket[metric.key] : null;
                          const isSelected = inspectedTs === cell.ts;

                          let cellStyle: React.CSSProperties | undefined;
                          let extraClass = "bg-kumo-elevated text-kumo-subtle/60 border-kumo-hairline";
                          let label = "·";

                          if (rawVal !== null) {
                            if (isPir && rawVal === 0) {
                              extraClass = "bg-kumo-tint/80 text-kumo-subtle border-kumo-hairline";
                              label = "0";
                            } else {
                              const t =
                                maxVal === minVal
                                  ? 0.55
                                  : (rawVal - minVal) / (maxVal - minVal);
                              const { bg, fg } = interpolateColor(stops, t);
                              cellStyle = { backgroundColor: bg, color: fg };
                              extraClass = "border-transparent";
                              label = metric.formatCell(rawVal);
                            }
                          }

                          const periodEnd = formatTimeShort(cell.ts + heatmap.gridSeconds * 1000);
                          const titleText =
                            rawVal !== null
                              ? `${formatDateTimeWithSeconds(new Date(cell.ts))} – ${periodEnd} | ${metric.title}: ${metric.formatLegend(rawVal)}`
                              : `${formatDateTimeWithSeconds(new Date(cell.ts))} – ${periodEnd} | No data`;

                          return (
                            <button
                              key={cell.ts}
                              type="button"
                              title={titleText}
                              onMouseEnter={() => setInspectedTs(cell.ts)}
                              onClick={() => setInspectedTs(cell.ts)}
                              style={cellStyle}
                              className={`h-7 rounded-[4px] border px-0.5 text-center font-mono leading-none transition-transform hover:scale-[1.03] focus:outline-none cursor-pointer ${
                                layout.dense ? "text-[9px]" : "text-[10px]"
                              } ${extraClass} ${
                                isSelected ? "ring-2 ring-kumo-brand ring-offset-1" : ""
                              }`}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
