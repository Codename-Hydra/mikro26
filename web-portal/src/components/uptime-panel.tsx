"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import * as echarts from "echarts/core";
import { LineChart } from "echarts/charts";
import {
  BrushComponent,
  GridComponent,
  ToolboxComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import {
  Badge,
  Button,
  Empty,
  Grid,
  LayerCard,
  Table,
  Tabs,
  TimeseriesChart,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ChartLineUpIcon,
  CheckCircleIcon,
  ClockCounterClockwiseIcon,
  PulseIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import type { AuthUser } from "@/lib/auth";
import { formatDateTimeWithSeconds, formatDuration } from "@/lib/format";
import type {
  BucketStatus,
  OverallStatus,
  RaspiUptimeReport,
  UptimeBucket,
  UptimeRange,
} from "@/lib/raspi-uptime";
import { PortalShell } from "./portal-shell";
import { useThemeMode } from "./providers";

echarts.use([
  LineChart,
  GridComponent,
  TooltipComponent,
  BrushComponent,
  ToolboxComponent,
  CanvasRenderer,
]);

const RANGE_TABS: Array<{ value: UptimeRange; label: string }> = [
  { value: "1h", label: "1H" },
  { value: "6h", label: "6H" },
  { value: "24h", label: "24H" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "90d", label: "90D" },
];

function formatPct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return "—";
  return `${pct.toFixed(2)}%`;
}

function formatBucketStep(seconds: number): string {
  if (seconds < 60) return `${seconds}s / bar`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m / bar`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h / bar`;
  return `${Math.round(seconds / 86400)}d / bar`;
}

function formatRangeSpanStart(range: UptimeRange): string {
  switch (range) {
    case "1h":
      return "1 hour ago";
    case "6h":
      return "6 hours ago";
    case "24h":
      return "24 hours ago";
    case "7d":
      return "7 days ago";
    case "30d":
      return "30 days ago";
    case "90d":
      return "90 days ago";
  }
}

function barColorClass(status: BucketStatus, selected: boolean): string {
  const ring = selected ? " ring-1 ring-inset ring-kumo-strong brightness-110" : "";
  switch (status) {
    case "operational":
      return `bg-emerald-500 hover:bg-emerald-400${ring}`;
    case "degraded":
      return `bg-amber-500 hover:bg-amber-400${ring}`;
    case "down":
      return `bg-rose-500 hover:bg-rose-400${ring}`;
    default:
      return `bg-neutral-300/65 dark:bg-neutral-700/70 hover:bg-neutral-400/75 dark:hover:bg-neutral-600/80${ring}`;
  }
}

function statusBadgeVariant(status: OverallStatus | BucketStatus): "success" | "warning" | "error" | "secondary" {
  switch (status) {
    case "operational":
      return "success";
    case "degraded":
      return "warning";
    case "down":
      return "error";
    default:
      return "secondary";
  }
}

function statusLabel(status: OverallStatus | BucketStatus): string {
  switch (status) {
    case "operational":
      return "Operational";
    case "degraded":
      return "Partial Outage";
    case "down":
      return "Offline / Outage";
    case "nodata":
      return "No Data";
    default:
      return "Collecting Data";
  }
}

function heroBannerClasses(status: OverallStatus): {
  wrapper: string;
  dot: string;
  title: string;
} {
  switch (status) {
    case "operational":
      return {
        wrapper: "border-emerald-500/35 bg-emerald-500/10",
        dot: "bg-emerald-500",
        title: "Raspberry Pi Gateway Operational",
      };
    case "degraded":
      return {
        wrapper: "border-amber-500/35 bg-amber-500/10",
        dot: "bg-amber-500",
        title: "Intermittent Connectivity Detected",
      };
    case "down":
      return {
        wrapper: "border-rose-500/40 bg-rose-500/10",
        dot: "bg-rose-500",
        title: "Raspberry Pi Exit Gateway Unreachable",
      };
    default:
      return {
        wrapper: "border-kumo-hairline bg-kumo-base",
        dot: "bg-neutral-400",
        title: "Waiting for Initial Probe",
      };
  }
}

export function UptimePanel({ user }: { user: AuthUser }) {
  const { mode } = useThemeMode();
  const [range, setRange] = useState<UptimeRange>("24h");
  const [chartMetric, setChartMetric] = useState<"latency" | "availability">("latency");
  const [report, setReport] = useState<RaspiUptimeReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const loadReport = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);
      try {
        const res = await fetch(`/api/uptime?range=${encodeURIComponent(range)}`, {
          cache: "no-store",
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(payload.error || "Unable to load uptime telemetry.");
        }
        const data = (await res.json()) as RaspiUptimeReport;
        setReport(data);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Unable to load uptime telemetry.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [range]
  );

  useEffect(() => {
    setHoveredIdx(null);
    loadReport(false);
  }, [loadReport]);

  useEffect(() => {
    const fetchTimer = setInterval(() => loadReport(true), 10_000);
    const clockTimer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => {
      clearInterval(fetchTimer);
      clearInterval(clockTimer);
    };
  }, [loadReport]);

  const rangeTotals = useMemo(() => {
    if (!report) {
      return { totalChecks: 0, upChecks: 0, downChecks: 0, uptimePct: null as number | null };
    }
    let total = 0;
    let up = 0;
    for (const b of report.buckets) {
      total += b.totalChecks;
      up += b.upChecks;
    }
    return {
      totalChecks: total,
      upChecks: up,
      downChecks: Math.max(0, total - up),
      uptimePct: total > 0 ? Number(((up / total) * 100).toFixed(2)) : null,
    };
  }, [report]);

  const activeBucket: UptimeBucket | null = useMemo(() => {
    if (!report || report.buckets.length === 0) return null;
    if (hoveredIdx !== null && report.buckets[hoveredIdx]) {
      return report.buckets[hoveredIdx];
    }
    for (let i = report.buckets.length - 1; i >= 0; i -= 1) {
      if (report.buckets[i].totalChecks > 0) return report.buckets[i];
    }
    return report.buckets[report.buckets.length - 1];
  }, [report, hoveredIdx]);

  const chartSeries = useMemo(() => {
    const pts = report?.latencySeries || [];
    if (pts.length === 0) return [];
    if (chartMetric === "availability") {
      return [
        {
          name: "Availability (%)",
          color: "#10B981",
          data: pts.map((p) => [p.timestampMs, Number(p.uptimePct.toFixed(2))] as [number, number]),
        },
      ];
    }
    const validLatency = pts.filter((p) => p.latencyMs !== null);
    if (validLatency.length === 0) return [];
    return [
      {
        name: "Ping Latency (ms)",
        color: "#086FFF",
        data: validLatency.map((p) => [p.timestampMs, p.latencyMs as number] as [number, number]),
      },
    ];
  }, [report?.latencySeries, chartMetric]);

  const streakDurationText = useMemo(() => {
    if (!report?.current.currentStateSince) return null;
    const sinceMs = new Date(report.current.currentStateSince).getTime();
    if (!Number.isFinite(sinceMs)) return null;
    const diffSec = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
    return formatDuration(diffSec);
  }, [report?.current.currentStateSince, nowMs]);

  const lastCheckedAgoText = useMemo(() => {
    if (!report?.current.lastCheckedAt) return null;
    const checkedMs = new Date(report.current.lastCheckedAt).getTime();
    if (!Number.isFinite(checkedMs)) return null;
    const diffSec = Math.max(0, Math.floor((nowMs - checkedMs) / 1000));
    return `${diffSec}s ago`;
  }, [report?.current.lastCheckedAt, nowMs]);

  const selectBucketFromPointer = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!report || report.buckets.length === 0) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(0.999999, (e.clientX - rect.left) / rect.width));
      const idx = Math.floor(ratio * report.buckets.length);
      setHoveredIdx(idx);
    },
    [report]
  );

  const hero = heroBannerClasses(report?.current.status ?? "unknown");

  return (
    <PortalShell user={user}>
      <div className="space-y-5 sm:space-y-6 min-w-0">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">
              Raspberry Pi Status &amp; Uptime
            </h1>
            <p className="mt-1 text-sm text-kumo-subtle">
              Live ZeroTier exit gateway availability probed every{" "}
              {report?.checkIntervalSeconds ?? 10} seconds.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline">Auto-refresh: 10s</Badge>
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              onClick={() => loadReport(true)}
              icon={<ArrowClockwiseIcon size={15} />}
            >
              Refresh
            </Button>
          </div>
        </div>

        {/* Statuspage Hero Status Banner */}
        <div className={`rounded-xl border px-5 py-4 transition-colors ${hero.wrapper}`}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <span className="relative flex size-3.5 shrink-0">
                {report?.current.status === "operational" && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                )}
                <span className={`relative inline-flex size-3.5 rounded-full ${hero.dot}`} />
              </span>
              <div>
                <div className="text-base font-semibold text-kumo-strong">{hero.title}</div>
                <div className="text-xs text-kumo-subtle flex flex-wrap items-center gap-x-3 gap-y-1 mt-0.5">
                  <span>
                    Target:{" "}
                    <span className="font-mono text-kumo-default">
                      {report?.current.targetIp || "192.168.194.50"}
                    </span>
                  </span>
                  {streakDurationText && (
                    <span>
                      {report?.current.isUp ? "Continuous uptime" : "Ongoing outage"}:{" "}
                      <strong className="text-kumo-default">{streakDurationText}</strong>
                    </span>
                  )}
                  {report?.current.lastCheckedAt && (
                    <span>
                      Last probe: {formatDateTimeWithSeconds(report.current.lastCheckedAt)}
                      {lastCheckedAgoText ? ` (${lastCheckedAgoText})` : ""}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 self-start sm:self-center">
              {report?.current.latencyMs !== null && report?.current.latencyMs !== undefined && (
                <Badge variant="outline">RTT {report.current.latencyMs.toFixed(1)} ms</Badge>
              )}
              <Badge variant={statusBadgeVariant(report?.current.status ?? "unknown")}>
                {statusLabel(report?.current.status ?? "unknown")}
              </Badge>
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-600 dark:text-rose-300">
            {error}
          </div>
        )}

        {/* Summary KPI Cards */}
        <Grid variant="4up" gap="base">
          <LayerCard>
            <LayerCard.Primary className="p-5 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-kumo-subtle">
                <span>Last 1 Hour</span>
                <PulseIcon size={15} className="text-kumo-brand" />
              </div>
              <div className="text-2xl font-semibold text-kumo-strong">
                {formatPct(report?.windows.h1.uptimePct ?? null)}
              </div>
              <div className="text-xs text-kumo-subtle">
                {report
                  ? `${report.windows.h1.upChecks} / ${report.windows.h1.totalChecks} checks passed`
                  : "Loading..."}
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-5 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-kumo-subtle">
                <span>Last 24 Hours</span>
                <CheckCircleIcon size={15} className="text-kumo-brand" />
              </div>
              <div className="text-2xl font-semibold text-kumo-strong">
                {formatPct(report?.windows.h24.uptimePct ?? null)}
              </div>
              <div className="text-xs text-kumo-subtle">
                {report
                  ? `${report.windows.h24.downChecks} failed probes`
                  : "Loading..."}
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-5 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-kumo-subtle">
                <span>7 Days / 30 Days</span>
                <ClockCounterClockwiseIcon size={15} className="text-kumo-brand" />
              </div>
              <div className="text-2xl font-semibold text-kumo-strong">
                {formatPct(report?.windows.d7.uptimePct ?? null)}
              </div>
              <div className="text-xs text-kumo-subtle">
                30d: {formatPct(report?.windows.d30.uptimePct ?? null)} · 90d:{" "}
                {formatPct(report?.windows.d90.uptimePct ?? null)}
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-5 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-kumo-subtle">
                <span>Average Latency (24h)</span>
                <ChartLineUpIcon size={15} className="text-kumo-brand" />
              </div>
              <div className="text-2xl font-semibold text-kumo-strong">
                {report?.windows.h24.avgLatencyMs !== null &&
                report?.windows.h24.avgLatencyMs !== undefined
                  ? `${report.windows.h24.avgLatencyMs.toFixed(1)} ms`
                  : "—"}
              </div>
              <div className="text-xs text-kumo-subtle">
                1h:{" "}
                {report?.windows.h1.avgLatencyMs !== null &&
                report?.windows.h1.avgLatencyMs !== undefined
                  ? `${report.windows.h1.avgLatencyMs.toFixed(1)} ms`
                  : "—"}{" "}
                · 7d:{" "}
                {report?.windows.d7.avgLatencyMs !== null &&
                report?.windows.d7.avgLatencyMs !== undefined
                  ? `${report.windows.d7.avgLatencyMs.toFixed(1)} ms`
                  : "—"}
              </div>
            </LayerCard.Primary>
          </LayerCard>
        </Grid>

        {/* Statuspage Uptime Timeline Bars */}
        <LayerCard className="overflow-hidden">
          <LayerCard.Secondary className="flex flex-col gap-3 px-4 py-3.5 sm:px-6 sm:py-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <PulseIcon size={17} className="text-kumo-brand shrink-0" />
              <span className="text-sm font-semibold text-kumo-strong">
                Uptime History ({report?.rangeLabel ?? "24 Hours"})
              </span>
              {report && (
                <Badge
                  variant={
                    rangeTotals.uptimePct === null
                      ? "secondary"
                      : rangeTotals.uptimePct >= 99.9
                        ? "success"
                        : rangeTotals.uptimePct >= 95
                          ? "warning"
                          : "error"
                  }
                >
                  {formatPct(rangeTotals.uptimePct)} uptime
                </Badge>
              )}
              {report && (
                <span className="text-xs text-kumo-subtle">
                  ({report.buckets.length} bars · {formatBucketStep(report.bucketSeconds)})
                </span>
              )}
            </div>

            <div className="max-w-full overflow-x-auto">
              <Tabs
                variant="segmented"
                size="sm"
                value={range}
                onValueChange={(v) => setRange(v as UptimeRange)}
                tabs={RANGE_TABS}
              />
            </div>
          </LayerCard.Secondary>

          <LayerCard.Primary className="p-3.5 sm:p-5 space-y-4">
            {loading && !report ? (
              <div className="py-10 text-center text-sm text-kumo-subtle">
                Loading status timeline...
              </div>
            ) : report ? (
              <>
                <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 sm:p-4 space-y-3 overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-kumo-subtle">
                    <span className="font-medium text-kumo-strong truncate">
                      Raspberry Pi ZeroTier Exit Node ({report.current.targetIp || "192.168.194.50"})
                    </span>
                    <span className="font-mono shrink-0">
                      {rangeTotals.upChecks} / {rangeTotals.totalChecks} checks UP
                    </span>
                  </div>

                  {/* Typical Statuspage vertical segmented status bars */}
                  <div
                    className="grid h-10 sm:h-12 w-full items-stretch gap-px sm:gap-[3px] overflow-hidden touch-pan-y select-none"
                    style={{
                      gridTemplateColumns: `repeat(${Math.max(1, report.buckets.length)}, minmax(0, 1fr))`,
                    }}
                    onMouseLeave={() => setHoveredIdx(null)}
                    onPointerDown={selectBucketFromPointer}
                    onPointerMove={(e) => {
                      if (e.pointerType === "mouse" || e.buttons > 0) {
                        selectBucketFromPointer(e);
                      }
                    }}
                  >
                    {report.buckets.map((bucket, idx) => (
                      <button
                        key={bucket.startMs}
                        type="button"
                        aria-label={`${formatDateTimeWithSeconds(new Date(bucket.startMs))}: ${statusLabel(bucket.status)}`}
                        onMouseEnter={() => setHoveredIdx(idx)}
                        onFocus={() => setHoveredIdx(idx)}
                        onClick={() => setHoveredIdx(idx)}
                        className={`block h-full w-full min-w-0 appearance-none border-0 p-0 rounded-[1px] sm:rounded-[2px] transition-colors focus:outline-none ${barColorClass(
                          bucket.status,
                          hoveredIdx === idx
                        )}`}
                      />
                    ))}
                  </div>

                  {/* Timeline axis footer */}
                  <div className="flex items-center justify-between gap-2 text-[11px] text-kumo-subtle">
                    <span className="truncate">{formatRangeSpanStart(report.range)}</span>
                    <span className="hidden sm:inline border-t border-dashed border-kumo-hairline flex-1 mx-2" />
                    <span className="font-medium text-kumo-default shrink-0">
                      {formatPct(rangeTotals.uptimePct)} uptime
                    </span>
                    <span className="hidden sm:inline border-t border-dashed border-kumo-hairline flex-1 mx-2" />
                    <span className="shrink-0">Now</span>
                  </div>
                </div>

                {/* Hovered / Selected Bucket Inspector + Legend */}
                <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-elevated/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  {activeBucket ? (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                      <Badge variant={statusBadgeVariant(activeBucket.status)}>
                        {statusLabel(activeBucket.status)}
                      </Badge>
                      <span className="font-medium text-kumo-strong">
                        {formatDateTimeWithSeconds(new Date(activeBucket.startMs))} →{" "}
                        {formatDateTimeWithSeconds(new Date(activeBucket.endMs))}
                      </span>
                      <span className="text-kumo-subtle">
                        {activeBucket.totalChecks > 0
                          ? `${formatPct(activeBucket.uptimePct)} (${activeBucket.upChecks}/${activeBucket.totalChecks} up` +
                            (activeBucket.downChecks > 0
                              ? `, ${activeBucket.downChecks} failed`
                              : "") +
                            ")"
                          : "No probes recorded in this window"}
                      </span>
                      {activeBucket.avgLatencyMs !== null && (
                        <span className="font-mono text-kumo-subtle">
                          avg {activeBucket.avgLatencyMs.toFixed(1)} ms
                          {activeBucket.maxLatencyMs !== null
                            ? ` / max ${activeBucket.maxLatencyMs.toFixed(1)} ms`
                            : ""}
                        </span>
                      )}
                    </div>
                  ) : (
                    <span className="text-xs text-kumo-subtle">
                      Hover or tap any bar to inspect interval details.
                    </span>
                  )}

                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-kumo-subtle shrink-0">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-xs bg-emerald-500" />
                      Operational
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-xs bg-amber-500" />
                      Partial
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-xs bg-rose-500" />
                      Downtime
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-xs bg-neutral-300/80 dark:bg-neutral-700" />
                      No Data
                    </span>
                  </div>
                </div>
              </>
            ) : null}
          </LayerCard.Primary>
        </LayerCard>

        {/* Latency & Availability Chart */}
        <LayerCard className="overflow-hidden">
          <LayerCard.Secondary className="flex flex-col gap-2 px-4 py-3.5 sm:px-6 sm:py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <ChartLineUpIcon size={17} className="text-kumo-brand shrink-0" />
              <span className="text-sm font-semibold text-kumo-strong truncate">
                Gateway Latency &amp; Availability ({report?.rangeLabel ?? "24 Hours"})
              </span>
            </div>
            <div className="max-w-full overflow-x-auto">
              <Tabs
                variant="segmented"
                size="sm"
                value={chartMetric}
                onValueChange={(v) => setChartMetric(v as "latency" | "availability")}
                tabs={[
                  { value: "latency", label: "Latency (ms)" },
                  { value: "availability", label: "Availability (%)" },
                ]}
              />
            </div>
          </LayerCard.Secondary>
          <LayerCard.Primary className="p-3.5 sm:p-5">
            {chartSeries.length > 0 ? (
              <div className="w-full min-w-0 overflow-hidden">
                <TimeseriesChart
                  echarts={echarts}
                  isDarkMode={mode === "dark"}
                  data={chartSeries}
                  gradient
                  height={280}
                  xAxisName="Time"
                  yAxisName={chartMetric === "latency" ? "RTT (ms)" : "Uptime (%)"}
                />
              </div>
            ) : (
              <div className="py-12 text-center text-sm text-kumo-subtle">
                Collecting initial 10-second probes... Chart populates automatically.
              </div>
            )}
          </LayerCard.Primary>
        </LayerCard>

        {/* Downtime Incidents History */}
        <LayerCard className="overflow-hidden">
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 sm:px-6 sm:py-4">
            <div className="flex items-center gap-2">
              <WarningCircleIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Recent Downtime Events (Last 30 Days)
              </span>
            </div>
            <Badge variant={(report?.incidents.length ?? 0) === 0 ? "success" : "warning"}>
              {report?.incidents.length ?? 0} incidents
            </Badge>
          </LayerCard.Secondary>

          {!report || report.incidents.length === 0 ? (
            <Empty
              icon={<CheckCircleIcon size={40} />}
              title="No downtime incidents recorded"
              description="The Raspberry Pi exit gateway has maintained 100% reachability over the recorded 30-day window."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Status</Table.Head>
                    <Table.Head>Detected At</Table.Head>
                    <Table.Head>Recovered At</Table.Head>
                    <Table.Head>Duration</Table.Head>
                    <Table.Head>Failed Probes</Table.Head>
                    <Table.Head>Details</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {report.incidents.map((inc) => (
                    <Table.Row key={inc.id}>
                      <Table.Cell>
                        <Badge variant={inc.ongoing ? "error" : "secondary"}>
                          {inc.ongoing ? "Ongoing" : "Resolved"}
                        </Badge>
                      </Table.Cell>
                      <Table.Cell className="text-xs whitespace-nowrap text-kumo-strong">
                        {formatDateTimeWithSeconds(inc.startedAt)}
                      </Table.Cell>
                      <Table.Cell className="text-xs whitespace-nowrap text-kumo-subtle">
                        {inc.endedAt ? formatDateTimeWithSeconds(inc.endedAt) : "In progress"}
                      </Table.Cell>
                      <Table.Cell className="text-xs font-mono text-kumo-strong whitespace-nowrap">
                        {formatDuration(inc.durationSeconds)}
                      </Table.Cell>
                      <Table.Cell className="text-xs font-mono text-kumo-subtle">
                        {inc.failedChecks}
                      </Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle max-w-[260px] truncate">
                        {inc.error || "ICMP echo timeout"}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>
      </div>
    </PortalShell>
  );
}
