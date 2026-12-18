import { query } from "./db";
import { getRaspiProbe } from "./vpn-helper";

export type UptimeRange = "1h" | "6h" | "24h" | "7d" | "30d" | "90d";
export type BucketStatus = "operational" | "degraded" | "down" | "nodata";
export type OverallStatus = "operational" | "degraded" | "down" | "unknown";

export const CHECK_INTERVAL_SECONDS = 10;
const MIN_PROBE_GAP_MS = 8_000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const RANGE_SPECS: Record<
  UptimeRange,
  {
    label: string;
    bucketCount: number;
    bucketSeconds: number;
    latencyStepSeconds: number;
  }
> = {
  "1h": { label: "1 Hour", bucketCount: 60, bucketSeconds: 60, latencyStepSeconds: 0 },
  "6h": { label: "6 Hours", bucketCount: 72, bucketSeconds: 300, latencyStepSeconds: 60 },
  "24h": { label: "24 Hours", bucketCount: 96, bucketSeconds: 900, latencyStepSeconds: 300 },
  "7d": { label: "7 Days", bucketCount: 84, bucketSeconds: 7200, latencyStepSeconds: 1800 },
  "30d": { label: "30 Days", bucketCount: 60, bucketSeconds: 43200, latencyStepSeconds: 7200 },
  "90d": { label: "90 Days", bucketCount: 90, bucketSeconds: 86400, latencyStepSeconds: 21600 },
};

const globalForUptime = globalThis as unknown as {
  __raspiProbePromise?: Promise<void>;
  __raspiLastProbeAt?: number;
  __raspiLastPruneAt?: number;
};

export interface UptimeBucket {
  startMs: number;
  endMs: number;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  uptimePct: number | null;
  avgLatencyMs: number | null;
  maxLatencyMs: number | null;
  status: BucketStatus;
}

export interface UptimeWindowSummary {
  uptimePct: number | null;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  avgLatencyMs: number | null;
}

export interface LatencySeriesPoint {
  timestampMs: number;
  latencyMs: number | null;
  uptimePct: number;
}

export interface UptimeIncident {
  id: number;
  startedAt: string;
  endedAt: string | null;
  ongoing: boolean;
  durationSeconds: number;
  failedChecks: number;
  error: string | null;
}

export interface RaspiUptimeReport {
  range: UptimeRange;
  rangeLabel: string;
  bucketSeconds: number;
  rangeStartMs: number;
  rangeEndMs: number;
  checkIntervalSeconds: number;
  current: {
    status: OverallStatus;
    isUp: boolean | null;
    latencyMs: number | null;
    targetIp: string | null;
    lastCheckedAt: string | null;
    currentStateSince: string | null;
  };
  windows: {
    h1: UptimeWindowSummary;
    h24: UptimeWindowSummary;
    d7: UptimeWindowSummary;
    d30: UptimeWindowSummary;
    d90: UptimeWindowSummary;
  };
  buckets: UptimeBucket[];
  latencySeries: LatencySeriesPoint[];
  incidents: UptimeIncident[];
}

export function normalizeUptimeRange(raw: string | null | undefined): UptimeRange {
  if (raw && raw in RANGE_SPECS) {
    return raw as UptimeRange;
  }
  return "24h";
}

function classifyBucket(total: number, up: number, down: number): BucketStatus {
  if (total <= 0) return "nodata";
  if (down === 0) return "operational";
  const pct = (up / total) * 100;
  if (up === 0 || pct < 50) return "down";
  return "degraded";
}

function toWindowSummary(
  total: number,
  up: number,
  avgLatency: number | null
): UptimeWindowSummary {
  const down = Math.max(0, total - up);
  return {
    uptimePct: total > 0 ? Number(((up / total) * 100).toFixed(2)) : null,
    totalChecks: total,
    upChecks: up,
    downChecks: down,
    avgLatencyMs: avgLatency !== null && Number.isFinite(avgLatency) ? Number(avgLatency.toFixed(1)) : null,
  };
}

/**
 * Probes Raspberry Pi ZeroTier gateway reachability and records a 10s sample in PostgreSQL.
 */
export async function probeAndRecordRaspiUptime(): Promise<void> {
  const now = Date.now();
  if (globalForUptime.__raspiLastProbeAt && now - globalForUptime.__raspiLastProbeAt < MIN_PROBE_GAP_MS) {
    return;
  }
  if (globalForUptime.__raspiProbePromise) {
    return globalForUptime.__raspiProbePromise;
  }

  globalForUptime.__raspiProbePromise = (async () => {
    const latestRes = await query<{ checked_at: Date }>(
      `SELECT checked_at FROM raspi_uptime_checks ORDER BY checked_at DESC LIMIT 1`
    );
    const latest = latestRes.rows[0]?.checked_at;
    if (latest && Date.now() - latest.getTime() < MIN_PROBE_GAP_MS) {
      globalForUptime.__raspiLastProbeAt = latest.getTime();
      return;
    }

    let isUp = false;
    let latencyMs: number | null = null;
    let targetIp: string | null = null;
    let error: string | null = null;

    try {
      const probe = await getRaspiProbe();
      isUp = Boolean(probe.reachable);
      latencyMs =
        typeof probe.latencyMs === "number" && Number.isFinite(probe.latencyMs)
          ? probe.latencyMs
          : null;
      targetIp = probe.targetIp || null;
      error = isUp ? null : probe.error || "ICMP timeout";
    } catch (err) {
      isUp = false;
      error = err instanceof Error ? err.message.slice(0, 160) : "Probe execution error";
    }

    await query(
      `INSERT INTO raspi_uptime_checks (checked_at, is_up, latency_ms, target_ip, error)
       VALUES (NOW(), $1, $2, $3, $4)`,
      [isUp, latencyMs, targetIp, error]
    );

    const finishedAt = Date.now();
    globalForUptime.__raspiLastProbeAt = finishedAt;

    if (!globalForUptime.__raspiLastPruneAt || finishedAt - globalForUptime.__raspiLastPruneAt >= PRUNE_INTERVAL_MS) {
      globalForUptime.__raspiLastPruneAt = finishedAt;
      await query(
        `DELETE FROM raspi_uptime_checks WHERE checked_at < NOW() - INTERVAL '95 days'`
      ).catch(() => undefined);
    }
  })().finally(() => {
    globalForUptime.__raspiProbePromise = undefined;
  });

  return globalForUptime.__raspiProbePromise;
}

export async function getRaspiUptimeReport(rangeInput?: string | null): Promise<RaspiUptimeReport> {
  const range = normalizeUptimeRange(rangeInput);
  const spec = RANGE_SPECS[range];

  const nowSec = Math.floor(Date.now() / 1000);
  const alignedEndSec = (Math.floor(nowSec / spec.bucketSeconds) + 1) * spec.bucketSeconds;
  const alignedStartSec = alignedEndSec - spec.bucketCount * spec.bucketSeconds;

  const [recentRes, windowsRes, bucketsRes, latencyRes, incidentsRes] = await Promise.all([
    query<{
      checked_at: Date;
      is_up: boolean;
      latency_ms: number | null;
      target_ip: string | null;
    }>(
      `SELECT checked_at, is_up, latency_ms, target_ip
       FROM raspi_uptime_checks
       ORDER BY checked_at DESC, id DESC
       LIMIT 3`
    ),
    query<{
      t_1h: number;
      u_1h: number;
      l_1h: number | null;
      t_24h: number;
      u_24h: number;
      l_24h: number | null;
      t_7d: number;
      u_7d: number;
      l_7d: number | null;
      t_30d: number;
      u_30d: number;
      l_30d: number | null;
      t_90d: number;
      u_90d: number;
      l_90d: number | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '1 hour')::int AS t_1h,
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '1 hour' AND is_up)::int AS u_1h,
         AVG(latency_ms) FILTER (WHERE checked_at >= NOW() - INTERVAL '1 hour' AND is_up AND latency_ms IS NOT NULL)::real AS l_1h,
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '24 hours')::int AS t_24h,
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '24 hours' AND is_up)::int AS u_24h,
         AVG(latency_ms) FILTER (WHERE checked_at >= NOW() - INTERVAL '24 hours' AND is_up AND latency_ms IS NOT NULL)::real AS l_24h,
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '7 days')::int AS t_7d,
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '7 days' AND is_up)::int AS u_7d,
         AVG(latency_ms) FILTER (WHERE checked_at >= NOW() - INTERVAL '7 days' AND is_up AND latency_ms IS NOT NULL)::real AS l_7d,
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '30 days')::int AS t_30d,
         COUNT(*) FILTER (WHERE checked_at >= NOW() - INTERVAL '30 days' AND is_up)::int AS u_30d,
         AVG(latency_ms) FILTER (WHERE checked_at >= NOW() - INTERVAL '30 days' AND is_up AND latency_ms IS NOT NULL)::real AS l_30d,
         COUNT(*)::int AS t_90d,
         COUNT(*) FILTER (WHERE is_up)::int AS u_90d,
         AVG(latency_ms) FILTER (WHERE is_up AND latency_ms IS NOT NULL)::real AS l_90d
       FROM raspi_uptime_checks
       WHERE checked_at >= NOW() - INTERVAL '90 days'`
    ),
    query<{
      bucket_sec: string;
      total_checks: number;
      up_checks: number;
      down_checks: number;
      avg_latency_ms: number | null;
      max_latency_ms: number | null;
    }>(
      `SELECT
         (FLOOR(EXTRACT(EPOCH FROM checked_at) / $3)::bigint * $3)::text AS bucket_sec,
         COUNT(*)::int AS total_checks,
         COUNT(*) FILTER (WHERE is_up)::int AS up_checks,
         COUNT(*) FILTER (WHERE NOT is_up)::int AS down_checks,
         AVG(latency_ms) FILTER (WHERE is_up AND latency_ms IS NOT NULL)::real AS avg_latency_ms,
         MAX(latency_ms) FILTER (WHERE is_up AND latency_ms IS NOT NULL)::real AS max_latency_ms
       FROM raspi_uptime_checks
       WHERE checked_at >= to_timestamp($1)
         AND checked_at < to_timestamp($2)
       GROUP BY 1
       ORDER BY 1 ASC`,
      [alignedStartSec, alignedEndSec, spec.bucketSeconds]
    ),
    spec.latencyStepSeconds === 0
      ? query<{
          ts_ms: string;
          latency_ms: number | null;
          uptime_pct: number;
        }>(
          `SELECT
             (EXTRACT(EPOCH FROM checked_at) * 1000)::bigint::text AS ts_ms,
             latency_ms::real AS latency_ms,
             (CASE WHEN is_up THEN 100 ELSE 0 END)::real AS uptime_pct
           FROM raspi_uptime_checks
           WHERE checked_at >= to_timestamp($1)
             AND checked_at < to_timestamp($2)
           ORDER BY checked_at ASC
           LIMIT 400`,
          [alignedStartSec, alignedEndSec]
        )
      : query<{
          ts_ms: string;
          latency_ms: number | null;
          uptime_pct: number;
        }>(
          `SELECT
             ((FLOOR(EXTRACT(EPOCH FROM checked_at) / $3)::bigint * $3) * 1000)::text AS ts_ms,
             AVG(latency_ms) FILTER (WHERE is_up AND latency_ms IS NOT NULL)::real AS latency_ms,
             ROUND((COUNT(*) FILTER (WHERE is_up)::numeric / COUNT(*)::numeric) * 100, 2)::real AS uptime_pct
           FROM raspi_uptime_checks
           WHERE checked_at >= to_timestamp($1)
             AND checked_at < to_timestamp($2)
           GROUP BY 1
           ORDER BY 1 ASC`,
          [alignedStartSec, alignedEndSec, spec.latencyStepSeconds]
        ),
    query<{
      id: string;
      started_at: Date;
      recovered_at: Date | null;
      duration_seconds: number;
      failed_checks: number;
      error: string | null;
    }>(
      `WITH ordered AS (
         SELECT
           id,
           checked_at,
           is_up,
           error,
           LAG(is_up) OVER (ORDER BY checked_at ASC, id ASC) AS prev_up,
           CASE
             WHEN LEAD(is_up) OVER (ORDER BY checked_at ASC, id ASC) IS TRUE
             THEN LEAD(checked_at) OVER (ORDER BY checked_at ASC, id ASC)
             ELSE NULL
           END AS recovered_at
         FROM raspi_uptime_checks
         WHERE checked_at >= NOW() - INTERVAL '30 days'
       ),
       flagged AS (
         SELECT
           *,
           SUM(CASE WHEN is_up IS DISTINCT FROM prev_up THEN 1 ELSE 0 END)
             OVER (ORDER BY checked_at ASC, id ASC) AS grp
         FROM ordered
       )
       SELECT
         MIN(id)::text AS id,
         MIN(checked_at) AS started_at,
         MAX(recovered_at) AS recovered_at,
         GREATEST(
           10,
           ROUND(EXTRACT(EPOCH FROM COALESCE(MAX(recovered_at), NOW()) - MIN(checked_at)))
         )::int AS duration_seconds,
         COUNT(*)::int AS failed_checks,
         MAX(error) FILTER (WHERE error IS NOT NULL) AS error
       FROM flagged
       WHERE NOT is_up
       GROUP BY grp
       ORDER BY started_at DESC
       LIMIT 25`
    ),
  ]);

  const latestRow = recentRes.rows[0] ?? null;
  let currentStatus: OverallStatus = "unknown";
  let currentStateSince: string | null = null;

  if (latestRow) {
    if (!latestRow.is_up) {
      currentStatus = "down";
    } else if (recentRes.rows.some((r) => !r.is_up)) {
      currentStatus = "degraded";
    } else {
      currentStatus = "operational";
    }

    const oppRes = await query<{ checked_at: Date }>(
      `SELECT checked_at
       FROM raspi_uptime_checks
       WHERE is_up <> $1
       ORDER BY checked_at DESC, id DESC
       LIMIT 1`,
      [latestRow.is_up]
    );
    const lastOpposite = oppRes.rows[0]?.checked_at;
    if (lastOpposite) {
      const sinceRes = await query<{ started_at: Date | null }>(
        `SELECT MIN(checked_at) AS started_at
         FROM raspi_uptime_checks
         WHERE checked_at > $1 AND is_up = $2`,
        [lastOpposite, latestRow.is_up]
      );
      currentStateSince = sinceRes.rows[0]?.started_at?.toISOString() ?? latestRow.checked_at.toISOString();
    } else {
      const firstRes = await query<{ started_at: Date | null }>(
        `SELECT MIN(checked_at) AS started_at FROM raspi_uptime_checks`
      );
      currentStateSince = firstRes.rows[0]?.started_at?.toISOString() ?? latestRow.checked_at.toISOString();
    }
  }

  const bucketMap = new Map<
    number,
    {
      totalChecks: number;
      upChecks: number;
      downChecks: number;
      avgLatencyMs: number | null;
      maxLatencyMs: number | null;
    }
  >();
  for (const row of bucketsRes.rows) {
    bucketMap.set(Number(row.bucket_sec), {
      totalChecks: row.total_checks,
      upChecks: row.up_checks,
      downChecks: row.down_checks,
      avgLatencyMs:
        row.avg_latency_ms !== null && Number.isFinite(row.avg_latency_ms)
          ? Number(row.avg_latency_ms.toFixed(1))
          : null,
      maxLatencyMs:
        row.max_latency_ms !== null && Number.isFinite(row.max_latency_ms)
          ? Number(row.max_latency_ms.toFixed(1))
          : null,
    });
  }

  const buckets: UptimeBucket[] = [];
  for (let i = 0; i < spec.bucketCount; i += 1) {
    const startSec = alignedStartSec + i * spec.bucketSeconds;
    const hit = bucketMap.get(startSec);
    const total = hit?.totalChecks ?? 0;
    const up = hit?.upChecks ?? 0;
    const down = hit?.downChecks ?? 0;
    buckets.push({
      startMs: startSec * 1000,
      endMs: (startSec + spec.bucketSeconds) * 1000,
      totalChecks: total,
      upChecks: up,
      downChecks: down,
      uptimePct: total > 0 ? Number(((up / total) * 100).toFixed(2)) : null,
      avgLatencyMs: hit?.avgLatencyMs ?? null,
      maxLatencyMs: hit?.maxLatencyMs ?? null,
      status: classifyBucket(total, up, down),
    });
  }

  const w = windowsRes.rows[0];
  const latencySeries: LatencySeriesPoint[] = latencyRes.rows.map((r) => ({
    timestampMs: Number(r.ts_ms),
    latencyMs:
      r.latency_ms !== null && Number.isFinite(r.latency_ms) ? Number(r.latency_ms.toFixed(1)) : null,
    uptimePct: Number(r.uptime_pct ?? 0),
  }));

  const incidents: UptimeIncident[] = incidentsRes.rows.map((r) => ({
    id: Number(r.id),
    startedAt: r.started_at.toISOString(),
    endedAt: r.recovered_at ? r.recovered_at.toISOString() : null,
    ongoing: !r.recovered_at,
    durationSeconds: r.duration_seconds,
    failedChecks: r.failed_checks,
    error: r.error,
  }));

  return {
    range,
    rangeLabel: spec.label,
    bucketSeconds: spec.bucketSeconds,
    rangeStartMs: alignedStartSec * 1000,
    rangeEndMs: alignedEndSec * 1000,
    checkIntervalSeconds: CHECK_INTERVAL_SECONDS,
    current: {
      status: currentStatus,
      isUp: latestRow ? latestRow.is_up : null,
      latencyMs:
        latestRow?.latency_ms !== null &&
        latestRow?.latency_ms !== undefined &&
        Number.isFinite(latestRow.latency_ms)
          ? Number(latestRow.latency_ms.toFixed(1))
          : null,
      targetIp: latestRow?.target_ip ?? null,
      lastCheckedAt: latestRow ? latestRow.checked_at.toISOString() : null,
      currentStateSince,
    },
    windows: {
      h1: toWindowSummary(w?.t_1h ?? 0, w?.u_1h ?? 0, w?.l_1h ?? null),
      h24: toWindowSummary(w?.t_24h ?? 0, w?.u_24h ?? 0, w?.l_24h ?? null),
      d7: toWindowSummary(w?.t_7d ?? 0, w?.u_7d ?? 0, w?.l_7d ?? null),
      d30: toWindowSummary(w?.t_30d ?? 0, w?.u_30d ?? 0, w?.l_30d ?? null),
      d90: toWindowSummary(w?.t_90d ?? 0, w?.u_90d ?? 0, w?.l_90d ?? null),
    },
    buckets,
    latencySeries,
    incidents,
  };
}
