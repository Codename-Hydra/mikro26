import { NextResponse } from "next/server";
import { requireAuthorizedUser } from "@/lib/auth";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";

type RangeKey = "15m" | "1h" | "6h" | "24h" | "7d" | "30d";
type GridKey = "1m" | "5m" | "15m" | "30m" | "1h" | "6h" | "1d";

const RANGE_CONFIG: Record<RangeKey, { seconds: number; bucketSeconds: number }> = {
  "15m": { seconds: 15 * 60, bucketSeconds: 5 },
  "1h": { seconds: 60 * 60, bucketSeconds: 15 },
  "6h": { seconds: 6 * 60 * 60, bucketSeconds: 60 },
  "24h": { seconds: 24 * 60 * 60, bucketSeconds: 300 },
  "7d": { seconds: 7 * 24 * 60 * 60, bucketSeconds: 1800 },
  "30d": { seconds: 30 * 24 * 60 * 60, bucketSeconds: 7200 },
};

const GRID_SECONDS: Record<GridKey, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "6h": 21600,
  "1d": 86400,
};

const MAX_HEATMAP_BUCKETS = 720;

function alignBucketMs(epochMs: number, gridSeconds: number, offsetSec: number): number {
  const epochSec = Math.floor(epochMs / 1000);
  return (Math.floor((epochSec + offsetSec) / gridSeconds) * gridSeconds - offsetSec) * 1000;
}

function parseTzOffsetSec(raw: string | null): number {
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  const clampedMin = Math.max(-840, Math.min(840, Math.trunc(n)));
  return -clampedMin * 60;
}

interface EnvRow {
  id: string;
  recorded_at: Date;
  device_ts_ms: string | null;
  source: string;
  dht_ok: boolean;
  temp_c: number | null;
  humidity_pct: number | null;
  dht_status: string | null;
  ldr_ok: boolean;
  ldr_raw: number | null;
  ldr_voltage: number | null;
  light_pct: number | null;
}

interface StatsRow {
  total_count: string;
  temp_min: number | null;
  temp_avg: number | null;
  temp_max: number | null;
  hum_min: number | null;
  hum_avg: number | null;
  hum_max: number | null;
  light_min: number | null;
  light_avg: number | null;
  light_max: number | null;
}

interface SeriesBucketRow {
  bucket_ms: string;
  temp_c: number | null;
  humidity_pct: number | null;
  light_pct: number | null;
}

interface HeatmapEnvRow {
  bucket_ms: string;
  env_samples: string;
  temp_c: number | null;
  humidity_pct: number | null;
  light_pct: number | null;
}

interface HeatmapPirRow {
  bucket_ms: string;
  pir_motion_count: string;
  pir_total_events: string;
}

interface PirRow {
  id: string;
  recorded_at: Date;
  device_ts_ms: string | null;
  source: string;
  motion: boolean;
  raw: number;
}

interface PirSummaryRow {
  triggers_in_range: string;
  triggers_24h: string;
  last_motion_at: Date | null;
}

function roundOrNull(val: number | null | undefined, digits = 1): number | null {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function csvEscape(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export async function GET(req: Request) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;

  const { searchParams } = new URL(req.url);
  const rawRange = (searchParams.get("range") || "1h").trim() as RangeKey;
  const range: RangeKey = rawRange in RANGE_CONFIG ? rawRange : "1h";
  const rawGrid = (searchParams.get("grid") || "").trim();
  const grid: GridKey | null = rawGrid in GRID_SECONDS ? (rawGrid as GridKey) : null;
  const offsetSec = parseTzOffsetSec(searchParams.get("tzOffsetMin"));
  const format = searchParams.get("format");
  const { seconds, bucketSeconds } = RANGE_CONFIG[range];
  const nowMs = Date.now();
  const since = new Date(nowMs - seconds * 1000);
  const since24h = new Date(nowMs - 24 * 60 * 60 * 1000);

  const heatmapMeta = grid
    ? (() => {
        const gridSeconds = GRID_SECONDS[grid];
        const maxSpanSec = gridSeconds * MAX_HEATMAP_BUCKETS;
        const effectiveSeconds = Math.min(seconds, maxSpanSec);
        const endMs = alignBucketMs(nowMs, gridSeconds, offsetSec);
        const startMs = alignBucketMs(nowMs - effectiveSeconds * 1000, gridSeconds, offsetSec);
        return {
          grid,
          gridSeconds,
          startMs,
          endMs,
          capped: seconds > maxSpanSec,
          sinceIso: new Date(startMs).toISOString(),
        };
      })()
    : null;

  if (format === "csv") {
    const csvRes = await query<EnvRow>(
      `SELECT id::text, recorded_at, device_ts_ms::text, source,
              dht_ok, temp_c, humidity_pct, dht_status,
              ldr_ok, ldr_raw, ldr_voltage, light_pct
       FROM env_readings
       WHERE recorded_at >= $1
       ORDER BY recorded_at DESC
       LIMIT 10000`,
      [since.toISOString()]
    );

    const header = [
      "id",
      "recorded_at",
      "device_ts_ms",
      "source",
      "dht_ok",
      "temp_c",
      "humidity_pct",
      "dht_status",
      "ldr_ok",
      "ldr_raw",
      "ldr_voltage",
      "light_pct",
    ].join(",");

    const lines = csvRes.rows.map((r) =>
      [
        r.id,
        r.recorded_at.toISOString(),
        r.device_ts_ms ?? "",
        r.source,
        r.dht_ok,
        r.temp_c ?? "",
        r.humidity_pct ?? "",
        r.dht_status ?? "",
        r.ldr_ok,
        r.ldr_raw ?? "",
        r.ldr_voltage ?? "",
        r.light_pct ?? "",
      ]
        .map(csvEscape)
        .join(",")
    );

    return new NextResponse([header, ...lines].join("\r\n"), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="environment-${range}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const [
    latestEnvRes,
    statsRes,
    seriesRes,
    recentEnvRes,
    pirLatestRes,
    pirSummaryRes,
    pirEventsRes,
    heatmapQueriesRes,
  ] = await Promise.all([
    query<EnvRow>(
      `SELECT id::text, recorded_at, device_ts_ms::text, source,
              dht_ok, temp_c, humidity_pct, dht_status,
              ldr_ok, ldr_raw, ldr_voltage, light_pct
       FROM env_readings
       ORDER BY recorded_at DESC
       LIMIT 1`
    ),
    query<StatsRow>(
      `SELECT COUNT(*)::text AS total_count,
              MIN(temp_c) FILTER (WHERE dht_ok) AS temp_min,
              AVG(temp_c) FILTER (WHERE dht_ok) AS temp_avg,
              MAX(temp_c) FILTER (WHERE dht_ok) AS temp_max,
              MIN(humidity_pct) FILTER (WHERE dht_ok) AS hum_min,
              AVG(humidity_pct) FILTER (WHERE dht_ok) AS hum_avg,
              MAX(humidity_pct) FILTER (WHERE dht_ok) AS hum_max,
              MIN(light_pct) FILTER (WHERE ldr_ok) AS light_min,
              AVG(light_pct) FILTER (WHERE ldr_ok) AS light_avg,
              MAX(light_pct) FILTER (WHERE ldr_ok) AS light_max
       FROM env_readings
       WHERE recorded_at >= $1`,
      [since.toISOString()]
    ),
    query<SeriesBucketRow>(
      `SELECT (FLOOR(EXTRACT(EPOCH FROM recorded_at) / $2) * $2 * 1000)::bigint::text AS bucket_ms,
              AVG(temp_c) FILTER (WHERE dht_ok) AS temp_c,
              AVG(humidity_pct) FILTER (WHERE dht_ok) AS humidity_pct,
              AVG(light_pct) FILTER (WHERE ldr_ok) AS light_pct
       FROM env_readings
       WHERE recorded_at >= $1
       GROUP BY 1
       ORDER BY 1 ASC`,
      [since.toISOString(), bucketSeconds]
    ),
    query<EnvRow>(
      `SELECT id::text, recorded_at, device_ts_ms::text, source,
              dht_ok, temp_c, humidity_pct, dht_status,
              ldr_ok, ldr_raw, ldr_voltage, light_pct
       FROM env_readings
       ORDER BY recorded_at DESC
       LIMIT 25`
    ),
    query<PirRow>(
      `SELECT id::text, recorded_at, device_ts_ms::text, source, motion, raw
       FROM pir_events
       ORDER BY recorded_at DESC
       LIMIT 1`
    ),
    query<PirSummaryRow>(
      `SELECT
         COUNT(*) FILTER (WHERE motion = TRUE AND recorded_at >= $1)::text AS triggers_in_range,
         COUNT(*) FILTER (WHERE motion = TRUE AND recorded_at >= $2)::text AS triggers_24h,
         MAX(recorded_at) FILTER (WHERE motion = TRUE) AS last_motion_at
       FROM pir_events`,
      [since.toISOString(), since24h.toISOString()]
    ),
    query<PirRow>(
      `SELECT id::text, recorded_at, device_ts_ms::text, source, motion, raw
       FROM pir_events
       WHERE recorded_at >= $1
       ORDER BY recorded_at DESC, id DESC
       LIMIT 100`,
      [since.toISOString()]
    ),
    heatmapMeta
      ? Promise.all([
          query<HeatmapEnvRow>(
            `SELECT
               ((FLOOR((EXTRACT(EPOCH FROM recorded_at) + $3) / $2) * $2 - $3) * 1000)::bigint::text AS bucket_ms,
               COUNT(*)::text AS env_samples,
               AVG(temp_c) FILTER (WHERE dht_ok) AS temp_c,
               AVG(humidity_pct) FILTER (WHERE dht_ok) AS humidity_pct,
               AVG(light_pct) FILTER (WHERE ldr_ok) AS light_pct
             FROM env_readings
             WHERE recorded_at >= $1
             GROUP BY 1
             ORDER BY 1 ASC`,
            [heatmapMeta.sinceIso, heatmapMeta.gridSeconds, offsetSec]
          ),
          query<HeatmapPirRow>(
            `SELECT
               ((FLOOR((EXTRACT(EPOCH FROM recorded_at) + $3) / $2) * $2 - $3) * 1000)::bigint::text AS bucket_ms,
               COUNT(*) FILTER (WHERE motion = TRUE)::text AS pir_motion_count,
               COUNT(*)::text AS pir_total_events
             FROM pir_events
             WHERE recorded_at >= $1
             GROUP BY 1
             ORDER BY 1 ASC`,
            [heatmapMeta.sinceIso, heatmapMeta.gridSeconds, offsetSec]
          ),
        ])
      : Promise.resolve(null),
  ]);

  let pirEventsRows = pirEventsRes.rows;
  let pirEventsFromRange = true;
  if (pirEventsRows.length === 0) {
    const fallbackPirRes = await query<PirRow>(
      `SELECT id::text, recorded_at, device_ts_ms::text, source, motion, raw
       FROM pir_events
       ORDER BY recorded_at DESC, id DESC
       LIMIT 20`
    );
    pirEventsRows = fallbackPirRes.rows;
    pirEventsFromRange = false;
  }

  let heatmap: {
    grid: GridKey;
    gridSeconds: number;
    startMs: number;
    endMs: number;
    capped: boolean;
    buckets: Array<{
      timestamp: number;
      envSamples: number;
      tempC: number | null;
      humidityPct: number | null;
      lightPct: number | null;
      pirMotionCount: number | null;
    }>;
  } | null = null;

  if (heatmapMeta && heatmapQueriesRes) {
    const [hmEnvRes, hmPirRes] = heatmapQueriesRes;
    const mergedMap = new Map<
      number,
      {
        timestamp: number;
        envSamples: number;
        tempC: number | null;
        humidityPct: number | null;
        lightPct: number | null;
        pirMotionCount: number;
        pirTotalEvents: number;
      }
    >();

    for (const r of hmEnvRes.rows) {
      const ts = Number(r.bucket_ms);
      mergedMap.set(ts, {
        timestamp: ts,
        envSamples: Number(r.env_samples),
        tempC: roundOrNull(r.temp_c, 2),
        humidityPct: roundOrNull(r.humidity_pct, 2),
        lightPct: roundOrNull(r.light_pct, 2),
        pirMotionCount: 0,
        pirTotalEvents: 0,
      });
    }

    for (const p of hmPirRes.rows) {
      const ts = Number(p.bucket_ms);
      const existing = mergedMap.get(ts);
      const motionCount = Number(p.pir_motion_count);
      const totalEvents = Number(p.pir_total_events);
      if (existing) {
        existing.pirMotionCount = motionCount;
        existing.pirTotalEvents = totalEvents;
      } else {
        mergedMap.set(ts, {
          timestamp: ts,
          envSamples: 0,
          tempC: null,
          humidityPct: null,
          lightPct: null,
          pirMotionCount: motionCount,
          pirTotalEvents: totalEvents,
        });
      }
    }

    const sortedBuckets = Array.from(mergedMap.values()).sort((a, b) => a.timestamp - b.timestamp);
    heatmap = {
      grid: heatmapMeta.grid,
      gridSeconds: heatmapMeta.gridSeconds,
      startMs: heatmapMeta.startMs,
      endMs: heatmapMeta.endMs,
      capped: heatmapMeta.capped,
      buckets: sortedBuckets.map((b) => ({
        timestamp: b.timestamp,
        envSamples: b.envSamples,
        tempC: b.tempC,
        humidityPct: b.humidityPct,
        lightPct: b.lightPct,
        pirMotionCount: b.envSamples > 0 || b.pirTotalEvents > 0 ? b.pirMotionCount : null,
      })),
    };
  }

  const latestEnvRow = latestEnvRes.rows[0] ?? null;
  const statsRow = statsRes.rows[0];
  const pirLatestRow = pirLatestRes.rows[0] ?? null;
  const pirSummary = pirSummaryRes.rows[0];

  const pirEvents = pirEventsRows.map((ev, idx) => {
    let durationSec: number | null = null;
    if (ev.motion && idx > 0) {
      const newer = pirEventsRows[idx - 1];
      if (!newer.motion) {
        const diffSec = Math.max(
          0,
          Math.round((newer.recorded_at.getTime() - ev.recorded_at.getTime()) / 1000)
        );
        durationSec = diffSec;
      }
    }
    return {
      id: ev.id,
      recordedAt: ev.recorded_at.toISOString(),
      deviceTsMs: ev.device_ts_ms ? Number(ev.device_ts_ms) : null,
      source: ev.source,
      motion: ev.motion,
      raw: ev.raw,
      durationSec,
    };
  });

  return NextResponse.json({
    range,
    serverTime: new Date(nowMs).toISOString(),
    latest: latestEnvRow
      ? {
          id: latestEnvRow.id,
          recordedAt: latestEnvRow.recorded_at.toISOString(),
          deviceTsMs: latestEnvRow.device_ts_ms ? Number(latestEnvRow.device_ts_ms) : null,
          source: latestEnvRow.source,
          dhtOk: latestEnvRow.dht_ok,
          tempC: latestEnvRow.temp_c,
          humidityPct: latestEnvRow.humidity_pct,
          dhtStatus: latestEnvRow.dht_status,
          ldrOk: latestEnvRow.ldr_ok,
          ldrRaw: latestEnvRow.ldr_raw,
          ldrVoltage: latestEnvRow.ldr_voltage,
          lightPct: latestEnvRow.light_pct,
          online: nowMs - latestEnvRow.recorded_at.getTime() <= 30_000,
        }
      : null,
    stats: {
      count: Number(statsRow?.total_count ?? 0),
      temp: {
        min: roundOrNull(statsRow?.temp_min),
        avg: roundOrNull(statsRow?.temp_avg),
        max: roundOrNull(statsRow?.temp_max),
      },
      humidity: {
        min: roundOrNull(statsRow?.hum_min),
        avg: roundOrNull(statsRow?.hum_avg),
        max: roundOrNull(statsRow?.hum_max),
      },
      light: {
        min: roundOrNull(statsRow?.light_min),
        avg: roundOrNull(statsRow?.light_avg),
        max: roundOrNull(statsRow?.light_max),
      },
    },
    series: seriesRes.rows.map((b) => ({
      timestamp: Number(b.bucket_ms),
      tempC: roundOrNull(b.temp_c, 2),
      humidityPct: roundOrNull(b.humidity_pct, 2),
      lightPct: roundOrNull(b.light_pct, 2),
    })),
    heatmap,
    recentReadings: recentEnvRes.rows.map((r) => ({
      id: r.id,
      recordedAt: r.recorded_at.toISOString(),
      deviceTsMs: r.device_ts_ms ? Number(r.device_ts_ms) : null,
      source: r.source,
      dhtOk: r.dht_ok,
      tempC: r.temp_c,
      humidityPct: r.humidity_pct,
      dhtStatus: r.dht_status,
      ldrOk: r.ldr_ok,
      ldrRaw: r.ldr_raw,
      ldrVoltage: r.ldr_voltage,
      lightPct: r.light_pct,
    })),
    pir: {
      latest: pirLatestRow
        ? {
            id: pirLatestRow.id,
            recordedAt: pirLatestRow.recorded_at.toISOString(),
            motion: pirLatestRow.motion,
            raw: pirLatestRow.raw,
          }
        : null,
      motionTriggersInRange: Number(pirSummary?.triggers_in_range ?? 0),
      motionTriggers24h: Number(pirSummary?.triggers_24h ?? 0),
      lastMotionAt: pirSummary?.last_motion_at ? pirSummary.last_motion_at.toISOString() : null,
      eventsFromRange: pirEventsFromRange,
      events: pirEvents,
    },
  });
}
