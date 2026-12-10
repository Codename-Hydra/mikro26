"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ClockCounterClockwiseIcon,
  DownloadSimpleIcon,
  DropIcon,
  LightningIcon,
  PulseIcon,
  SunIcon,
  ThermometerIcon,
} from "@phosphor-icons/react";
import { formatDateTimeWithSeconds, formatDuration } from "@/lib/format";
import { useThemeMode } from "./providers";
import { EnvironmentHeatmap, type GridKey, type HeatmapPayload } from "./environment-heatmap";

echarts.use([
  LineChart,
  GridComponent,
  TooltipComponent,
  BrushComponent,
  ToolboxComponent,
  CanvasRenderer,
]);

type RangeKey = "15m" | "1h" | "6h" | "24h" | "7d" | "30d";

interface MetricStats {
  min: number | null;
  avg: number | null;
  max: number | null;
}

interface EnvReadingItem {
  id: string;
  recordedAt: string;
  deviceTsMs: number | null;
  source: string;
  dhtOk: boolean;
  tempC: number | null;
  humidityPct: number | null;
  dhtStatus: string | null;
  ldrOk: boolean;
  ldrRaw: number | null;
  ldrVoltage: number | null;
  lightPct: number | null;
  online?: boolean;
}

interface PirEventItem {
  id: string;
  recordedAt: string;
  deviceTsMs: number | null;
  source: string;
  motion: boolean;
  raw: number;
  durationSec: number | null;
}

interface EnvironmentApiResponse {
  range: RangeKey;
  serverTime: string;
  latest: EnvReadingItem | null;
  stats: {
    count: number;
    temp: MetricStats;
    humidity: MetricStats;
    light: MetricStats;
  };
  series: Array<{
    timestamp: number;
    tempC: number | null;
    humidityPct: number | null;
    lightPct: number | null;
  }>;
  heatmap?: HeatmapPayload | null;
  recentReadings: EnvReadingItem[];
  pir: {
    latest: {
      id: string;
      recordedAt: string;
      motion: boolean;
      raw: number;
    } | null;
    motionTriggersInRange: number;
    motionTriggers24h: number;
    lastMotionAt: string | null;
    eventsFromRange: boolean;
    events: PirEventItem[];
  };
}

function fmtNum(v: number | null | undefined, digits = 1, suffix = ""): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${v.toFixed(digits)}${suffix}`;
}

export function EnvironmentPanel() {
  const { mode } = useThemeMode();
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const [range, setRange] = useState<RangeKey>("1h");
  const [chartLayout, setChartLayout] = useState<"split" | "combined" | "heatmap">("split");
  const [grid, setGrid] = useState<GridKey>("5m");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [data, setData] = useState<EnvironmentApiResponse | null>(null);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);
      try {
        const params = new URLSearchParams({ range });
        if (chartLayout === "heatmap") {
          params.set("grid", grid);
          params.set("tzOffsetMin", String(new Date().getTimezoneOffset()));
        }
        const res = await fetch(`/api/environment?${params.toString()}`, { cache: "no-store" });
        const json = (await res.json()) as EnvironmentApiResponse & { error?: string };
        if (!res.ok) {
          throw new Error(json.error || "Failed to load environment telemetry.");
        }
        setData(json);
      } catch (err) {
        if (!silent) {
          toastRef.current.add({
            title: "Telemetry load failed",
            description:
              err instanceof Error ? err.message : "Could not load environment sensor logs.",
            variant: "error",
          });
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [range, chartLayout, grid]
  );

  useEffect(() => {
    void loadData(false);
    const id = setInterval(() => void loadData(true), 5_000);
    return () => clearInterval(id);
  }, [loadData]);

  const tempSeries = useMemo(() => {
    const pts = (data?.series ?? []).filter((s) => s.tempC !== null);
    if (pts.length === 0) return [];
    return [
      {
        name: "Temperature (°C)",
        color: "#F97316",
        data: pts.map((s) => [s.timestamp, s.tempC!] as [number, number]),
      },
    ];
  }, [data?.series]);

  const humLightSeries = useMemo(() => {
    const series = data?.series ?? [];
    const humPts = series.filter((s) => s.humidityPct !== null);
    const lightPts = series.filter((s) => s.lightPct !== null);
    const out: Array<{ name: string; color: string; data: Array<[number, number]> }> = [];
    if (humPts.length > 0) {
      out.push({
        name: "Humidity (%)",
        color: "#086FFF",
        data: humPts.map((s) => [s.timestamp, s.humidityPct!] as [number, number]),
      });
    }
    if (lightPts.length > 0) {
      out.push({
        name: "Light (%)",
        color: "#EAB308",
        data: lightPts.map((s) => [s.timestamp, s.lightPct!] as [number, number]),
      });
    }
    return out;
  }, [data?.series]);

  const combinedSeries = useMemo(() => {
    return [...tempSeries, ...humLightSeries];
  }, [tempSeries, humLightSeries]);

  const latest = data?.latest ?? null;
  const pirLatest = data?.pir.latest ?? null;
  const stats = data?.stats;

  return (
    <div className="space-y-6">
      {/* Controls & Status Strip */}
      <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-base px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-kumo-subtle">OpenCR Telemetry:</span>
          {latest ? (
            <Badge variant={latest.online ? "success" : "warning"}>
              {latest.online ? "Streaming (Live)" : "Stale (>30s)"}
            </Badge>
          ) : (
            <Badge variant="outline">No Data</Badge>
          )}
          <Badge variant={pirLatest?.motion ? "primary" : "secondary"}>
            PIR: {pirLatest ? (pirLatest.motion ? "Motion Detected" : "Clear") : "Unknown"}
          </Badge>
          {latest && (
            <span className="text-kumo-subtle">
              Updated {formatDateTimeWithSeconds(latest.recordedAt)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            variant="segmented"
            size="sm"
            value={range}
            onValueChange={(v) => setRange(v as RangeKey)}
            tabs={[
              { value: "15m", label: "15m" },
              { value: "1h", label: "1h" },
              { value: "6h", label: "6h" },
              { value: "24h", label: "24h" },
              { value: "7d", label: "7d" },
              { value: "30d", label: "30d" },
            ]}
          />
          <Button
            size="sm"
            variant="secondary"
            loading={refreshing}
            icon={<ArrowClockwiseIcon size={14} />}
            onClick={() => void loadData(true)}
          >
            Refresh
          </Button>
          <a
            href={`/api/environment?range=${range}&format=csv`}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-kumo-hairline bg-kumo-base px-3 text-xs font-medium text-kumo-strong hover:bg-kumo-tint no-underline"
          >
            <DownloadSimpleIcon size={14} />
            CSV
          </a>
        </div>
      </div>

      {/* 4-Up Current Telemetry KPI Cards */}
      <Grid variant="4up" gap="base">
        <LayerCard>
          <LayerCard.Primary className="p-5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-kumo-subtle">
              <span>Temperature (DHT)</span>
              <ThermometerIcon size={16} className="text-orange-500" />
            </div>
            <div className="text-2xl font-semibold text-kumo-strong">
              {fmtNum(latest?.tempC, 1, " °C")}
            </div>
            <div className="text-xs font-mono text-kumo-subtle">
              Min {fmtNum(stats?.temp.min, 1, "°")} · Avg {fmtNum(stats?.temp.avg, 1, "°")} · Max{" "}
              {fmtNum(stats?.temp.max, 1, "°")}
            </div>
          </LayerCard.Primary>
        </LayerCard>

        <LayerCard>
          <LayerCard.Primary className="p-5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-kumo-subtle">
              <span>Humidity (DHT)</span>
              <DropIcon size={16} className="text-kumo-brand" />
            </div>
            <div className="text-2xl font-semibold text-kumo-strong">
              {fmtNum(latest?.humidityPct, 1, "%")}
            </div>
            <div className="text-xs font-mono text-kumo-subtle">
              Min {fmtNum(stats?.humidity.min, 1, "%")} · Avg {fmtNum(stats?.humidity.avg, 1, "%")} · Max{" "}
              {fmtNum(stats?.humidity.max, 1, "%")}
            </div>
          </LayerCard.Primary>
        </LayerCard>

        <LayerCard>
          <LayerCard.Primary className="p-5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-kumo-subtle">
              <span>Ambient Light (LDR)</span>
              <SunIcon size={16} className="text-amber-500" />
            </div>
            <div className="text-2xl font-semibold text-kumo-strong">
              {fmtNum(latest?.lightPct, 1, "%")}
            </div>
            <div className="text-xs font-mono text-kumo-subtle">
              {latest?.ldrVoltage !== null && latest?.ldrVoltage !== undefined
                ? `${latest.ldrVoltage.toFixed(2)}V · raw ${latest.ldrRaw ?? "—"}`
                : `Min ${fmtNum(stats?.light.min, 1, "%")} · Max ${fmtNum(stats?.light.max, 1, "%")}`}
            </div>
          </LayerCard.Primary>
        </LayerCard>

        <LayerCard>
          <LayerCard.Primary className="p-5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-kumo-subtle">
              <span>PIR Motion ({range})</span>
              <LightningIcon size={16} className="text-kumo-brand" />
            </div>
            <div className="text-2xl font-semibold text-kumo-strong">
              {data?.pir.motionTriggersInRange ?? 0}{" "}
              <span className="text-sm font-normal text-kumo-subtle">triggers</span>
            </div>
            <div className="text-xs text-kumo-subtle truncate">
              {data?.pir.lastMotionAt
                ? `Last: ${formatDateTimeWithSeconds(data.pir.lastMotionAt)}`
                : "No motion recorded yet"}
            </div>
          </LayerCard.Primary>
        </LayerCard>
      </Grid>

      {/* Time-Series Charts */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-col gap-2 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <PulseIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Environment Telemetry Trends ({stats?.count ?? 0} logged samples)
            </span>
          </div>
          <Tabs
            variant="segmented"
            size="sm"
            value={chartLayout}
            onValueChange={(v) => setChartLayout(v as "split" | "combined" | "heatmap")}
            tabs={[
              { value: "split", label: "Split Axes" },
              { value: "combined", label: "Combined" },
              { value: "heatmap", label: "Grid Heatmap" },
            ]}
          />
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-5 space-y-6">
          {chartLayout === "heatmap" ? (
            <EnvironmentHeatmap
              heatmap={data?.heatmap ?? null}
              grid={grid}
              onGridChange={setGrid}
              isDarkMode={mode === "dark"}
              loading={loading}
            />
          ) : loading && !data ? (
            <div className="py-12 text-center text-sm text-kumo-subtle">
              Loading telemetry series from PostgreSQL...
            </div>
          ) : combinedSeries.length === 0 ? (
            <Empty
              icon={<PulseIcon size={36} />}
              title="No telemetry samples in this window"
              description="OpenCR sensor readings appear automatically every 5 seconds while the Jetson telemetry service is active."
            />
          ) : chartLayout === "split" ? (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <div className="space-y-2">
                <div className="text-xs font-medium text-kumo-subtle">
                  Temperature (°C)
                </div>
                {tempSeries.length > 0 ? (
                  <TimeseriesChart
                    echarts={echarts}
                    isDarkMode={mode === "dark"}
                    data={tempSeries}
                    gradient
                    height={260}
                    xAxisName="Time"
                    yAxisName="°C"
                    tooltipValueFormat={(v) => `${v.toFixed(1)} °C`}
                  />
                ) : (
                  <div className="py-10 text-center text-xs text-kumo-subtle">
                    No temperature samples in range.
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <div className="text-xs font-medium text-kumo-subtle">
                  Humidity (%) &amp; Light Intensity (%)
                </div>
                {humLightSeries.length > 0 ? (
                  <TimeseriesChart
                    echarts={echarts}
                    isDarkMode={mode === "dark"}
                    data={humLightSeries}
                    gradient
                    height={260}
                    xAxisName="Time"
                    yAxisName="%"
                    tooltipValueFormat={(v) => `${v.toFixed(1)} %`}
                  />
                ) : (
                  <div className="py-10 text-center text-xs text-kumo-subtle">
                    No humidity or light samples in range.
                  </div>
                )}
              </div>
            </div>
          ) : (
            <TimeseriesChart
              echarts={echarts}
              isDarkMode={mode === "dark"}
              data={combinedSeries}
              gradient
              height={320}
              xAxisName="Time"
              yAxisName="°C / %"
            />
          )}
        </LayerCard.Primary>
      </LayerCard>

      {/* PIR Motion Events + Recent Readings */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        <LayerCard className="lg:col-span-2 overflow-hidden">
          <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
            <div className="flex items-center gap-2">
              <LightningIcon size={16} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                PIR Motion Log
              </span>
            </div>
            <Badge variant="outline">
              {data?.pir.eventsFromRange ? `${range} window` : "Latest 20"}
            </Badge>
          </LayerCard.Secondary>

          {!data || data.pir.events.length === 0 ? (
            <Empty
              icon={<LightningIcon size={32} />}
              title="No PIR events logged yet"
              description="State changes from the OpenCR PIR sensor are recorded immediately in PostgreSQL."
            />
          ) : (
            <div className="max-h-[400px] overflow-y-auto overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Time</Table.Head>
                    <Table.Head>State</Table.Head>
                    <Table.Head>Raw</Table.Head>
                    <Table.Head>Duration</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {data.pir.events.map((ev) => (
                    <Table.Row key={ev.id}>
                      <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                        {formatDateTimeWithSeconds(ev.recordedAt)}
                      </Table.Cell>
                      <Table.Cell>
                        <Badge variant={ev.motion ? "primary" : "secondary"}>
                          {ev.motion ? "Motion" : "Clear"}
                        </Badge>
                      </Table.Cell>
                      <Table.Cell className="font-mono text-xs">{ev.raw}</Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle">
                        {ev.durationSec !== null ? formatDuration(ev.durationSec) : "—"}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>

        <LayerCard className="lg:col-span-3 overflow-hidden">
          <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
            <div className="flex items-center gap-2">
              <ClockCounterClockwiseIcon size={16} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Recent Environment Log (Latest 25)
              </span>
            </div>
            <Badge variant="outline">5s cadence</Badge>
          </LayerCard.Secondary>

          {!data || data.recentReadings.length === 0 ? (
            <Empty
              icon={<ClockCounterClockwiseIcon size={32} />}
              title="No environment readings yet"
              description="Readings will populate here as soon as the Jetson serial collector starts ingesting."
            />
          ) : (
            <div className="max-h-[400px] overflow-y-auto overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Time</Table.Head>
                    <Table.Head>Temp</Table.Head>
                    <Table.Head>Humidity</Table.Head>
                    <Table.Head>Light</Table.Head>
                    <Table.Head>LDR ADC</Table.Head>
                    <Table.Head>DHT</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {data.recentReadings.map((r) => (
                    <Table.Row key={r.id}>
                      <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                        {formatDateTimeWithSeconds(r.recordedAt)}
                      </Table.Cell>
                      <Table.Cell className="font-mono text-xs text-kumo-strong">
                        {fmtNum(r.tempC, 1, "°C")}
                      </Table.Cell>
                      <Table.Cell className="font-mono text-xs text-kumo-strong">
                        {fmtNum(r.humidityPct, 1, "%")}
                      </Table.Cell>
                      <Table.Cell className="font-mono text-xs text-kumo-strong">
                        {fmtNum(r.lightPct, 1, "%")}
                      </Table.Cell>
                      <Table.Cell className="font-mono text-xs text-kumo-subtle whitespace-nowrap">
                        {r.ldrVoltage !== null ? `${r.ldrVoltage.toFixed(2)}V` : "—"}{" "}
                        {r.ldrRaw !== null ? `(${r.ldrRaw})` : ""}
                      </Table.Cell>
                      <Table.Cell>
                        <Badge variant={r.dhtOk ? "success" : "error"}>
                          {r.dhtStatus || (r.dhtOk ? "OK" : "ERR")}
                        </Badge>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>
      </div>
    </div>
  );
}
