import net from "net";
import { query } from "./db";
import { getExitNodeProbe, getVpnLiveStatus, type VpnLiveStatus } from "./vpn-helper";

export interface VpnConnectivityStatus {
  exitGatewayIp: string | null;
  exitInterface: string | null;
  exitNodeReachable: boolean;
  exitNodeLatencyMs: number | null;
  vpnInternetAvailable: boolean;
  exitPublicIp: string | null;
  exitColo: string | null;
  internetLatencyMs: number | null;
  upstreamDnsReachable: boolean;
  dnsmasqService: string;
  cloudflaredService: string;
  checkedAt: string;
}

const globalForTraffic = globalThis as unknown as {
  __vpnSyncPromise?: Promise<VpnLiveStatus>;
  __vpnLastSyncAt?: number;
  __vpnLastLiveStatus?: VpnLiveStatus;
  __ztExitIp?: string | null;
  __ztExitIpAt?: number;
  __ztExitIpPromise?: Promise<string | null>;
  __connectivityStatus?: VpnConnectivityStatus;
  __connectivityCheckedAt?: number;
  __connectivityPromise?: Promise<VpnConnectivityStatus>;
};

const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;

async function probeZeroTierExitHttps(): Promise<{
  ok: boolean;
  exitIp: string | null;
  colo: string | null;
  latencyMs: number | null;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  const startedAt = Date.now();
  try {
    const res = await fetch("https://cloudflare.com/cdn-cgi/trace", {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, exitIp: null, colo: null, latencyMs: null };
    }
    const body = await res.text();
    const latencyMs = Date.now() - startedAt;
    let ip: string | null = null;
    let colo: string | null = null;
    for (const line of body.split("\n")) {
      if (line.startsWith("ip=")) {
        const candidate = line.slice(3).trim();
        if (IPV4_REGEX.test(candidate)) ip = candidate;
      } else if (line.startsWith("colo=")) {
        colo = line.slice(5).trim() || null;
      }
    }
    if (ip) {
      globalForTraffic.__ztExitIp = ip;
      globalForTraffic.__ztExitIpAt = Date.now();
    }
    return { ok: Boolean(ip), exitIp: ip, colo, latencyMs };
  } catch {
    return { ok: false, exitIp: null, colo: null, latencyMs: null };
  } finally {
    clearTimeout(timer);
  }
}

function probeUpstreamDnsTcp(host = "8.8.8.8", port = 53, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

/**
 * Probes live ZeroTier exit-node reachability, outbound VPN internet availability
 * (via cloudflare.com routed through zt+), and upstream DNS reachability (8.8.8.8:53).
 */
export async function checkVpnConnectivity(force = false): Promise<VpnConnectivityStatus> {
  const now = Date.now();
  if (
    !force &&
    globalForTraffic.__connectivityStatus &&
    globalForTraffic.__connectivityCheckedAt &&
    now - globalForTraffic.__connectivityCheckedAt < 10_000
  ) {
    return globalForTraffic.__connectivityStatus;
  }

  if (globalForTraffic.__connectivityPromise) {
    return globalForTraffic.__connectivityPromise;
  }

  globalForTraffic.__connectivityPromise = (async () => {
    const [probe, httpProbe, dnsOk] = await Promise.all([
      getExitNodeProbe().catch(() => ({
        exitGatewayIp: null,
        exitInterface: null,
        exitNodeReachable: false,
        exitNodeLatencyMs: null,
        dnsmasqService: "unknown",
        cloudflaredService: "unknown",
      })),
      probeZeroTierExitHttps(),
      probeUpstreamDnsTcp("8.8.8.8", 53, 2000),
    ]);

    const status: VpnConnectivityStatus = {
      exitGatewayIp: probe.exitGatewayIp,
      exitInterface: probe.exitInterface,
      exitNodeReachable: probe.exitNodeReachable,
      exitNodeLatencyMs: probe.exitNodeLatencyMs,
      vpnInternetAvailable: httpProbe.ok,
      exitPublicIp: httpProbe.exitIp,
      exitColo: httpProbe.colo,
      internetLatencyMs: httpProbe.latencyMs,
      upstreamDnsReachable: dnsOk,
      dnsmasqService: probe.dnsmasqService,
      cloudflaredService: probe.cloudflaredService,
      checkedAt: new Date().toISOString(),
    };

    globalForTraffic.__connectivityStatus = status;
    globalForTraffic.__connectivityCheckedAt = Date.now();
    return status;
  })().finally(() => {
    globalForTraffic.__connectivityPromise = undefined;
  });

  return globalForTraffic.__connectivityPromise;
}

/**
 * Resolves the VPS's current ZeroTier exit public IPv4 via cloudflare.com/cdn-cgi/trace.
 * Note: Uses cloudflare.com (routed via zt+ default 0.0.0.0/1), avoiding 1.1.1.1 which
 * has a static /32 bypass route via ens3.
 */
export async function getZeroTierExitPublicIp(): Promise<string | null> {
  const now = Date.now();
  if (globalForTraffic.__ztExitIpAt && now - globalForTraffic.__ztExitIpAt < 60_000) {
    return globalForTraffic.__ztExitIp ?? null;
  }

  if (globalForTraffic.__ztExitIpPromise) {
    return globalForTraffic.__ztExitIpPromise;
  }

  globalForTraffic.__ztExitIpPromise = (async () => {
    const res = await probeZeroTierExitHttps();
    return res.exitIp ?? globalForTraffic.__ztExitIp ?? null;
  })().finally(() => {
    globalForTraffic.__ztExitIpPromise = undefined;
  });

  return globalForTraffic.__ztExitIpPromise;
}

export async function syncVpnTraffic(force = false): Promise<VpnLiveStatus> {
  const now = Date.now();
  if (
    !force &&
    globalForTraffic.__vpnLastLiveStatus &&
    globalForTraffic.__vpnLastSyncAt &&
    now - globalForTraffic.__vpnLastSyncAt < 4_000
  ) {
    return globalForTraffic.__vpnLastLiveStatus;
  }

  if (globalForTraffic.__vpnSyncPromise) {
    return globalForTraffic.__vpnSyncPromise;
  }

  globalForTraffic.__vpnSyncPromise = (async () => {
    const status = await getVpnLiveStatus();

    const configsRes = await query<{ id: string; common_name: string }>(
      `SELECT id, common_name FROM vpn_configs`
    );
    const configIdByCn = new Map<string, string>();
    for (const row of configsRes.rows) {
      configIdByCn.set(row.common_name, row.id);
    }

    const activePairs: string[] = [];

    for (const client of status.clients) {
      if (!client.commonName || !client.connectedSinceTs) continue;
      const connectedSince = new Date(client.connectedSinceTs * 1000);
      const connectedSinceIso = connectedSince.toISOString();
      const configId = configIdByCn.get(client.commonName) ?? null;

      activePairs.push(`${client.commonName}::${client.connectedSinceTs}`);

      await query(
        `INSERT INTO vpn_sessions (
           vpn_config_id, common_name, real_address, virtual_address, cipher,
           connected_since, last_seen_at, is_active, bytes_rx, bytes_tx
         )
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), TRUE, $7, $8)
         ON CONFLICT (common_name, connected_since)
         DO UPDATE SET
           vpn_config_id = COALESCE(EXCLUDED.vpn_config_id, vpn_sessions.vpn_config_id),
           real_address = EXCLUDED.real_address,
           virtual_address = EXCLUDED.virtual_address,
           cipher = EXCLUDED.cipher,
           last_seen_at = NOW(),
           disconnected_at = NULL,
           is_active = TRUE,
           bytes_rx = GREATEST(vpn_sessions.bytes_rx, EXCLUDED.bytes_rx),
           bytes_tx = GREATEST(vpn_sessions.bytes_tx, EXCLUDED.bytes_tx)`,
        [
          configId,
          client.commonName,
          client.realAddress,
          client.virtualAddress,
          client.cipher,
          connectedSinceIso,
          client.bytesReceived,
          client.bytesSent,
        ]
      );
    }

    if (activePairs.length === 0) {
      await query(
        `UPDATE vpn_sessions
         SET is_active = FALSE,
             disconnected_at = COALESCE(disconnected_at, NOW())
         WHERE is_active = TRUE`
      );
    } else {
      await query(
        `UPDATE vpn_sessions
         SET is_active = FALSE,
             disconnected_at = COALESCE(disconnected_at, NOW())
         WHERE is_active = TRUE
           AND NOT ((common_name || '::' || EXTRACT(EPOCH FROM connected_since)::bigint::text) = ANY($1::text[]))`,
        [activePairs]
      );
    }

    // Record periodic traffic sample (throttled to >= 12s)
    const totalsRes = await query<{ total_rx: string; total_tx: string }>(
      `SELECT COALESCE(SUM(bytes_rx), 0)::text AS total_rx,
              COALESCE(SUM(bytes_tx), 0)::text AS total_tx
       FROM vpn_sessions`
    );
    const totalRx = Number(totalsRes.rows[0]?.total_rx ?? 0);
    const totalTx = Number(totalsRes.rows[0]?.total_tx ?? 0);

    const lastSampleRes = await query<{
      sampled_at: Date;
      total_rx: string;
      total_tx: string;
    }>(
      `SELECT sampled_at, total_rx::text, total_tx::text
       FROM traffic_samples
       ORDER BY id DESC
       LIMIT 1`
    );

    const lastSample = lastSampleRes.rows[0];
    const shouldInsertSample =
      !lastSample || Date.now() - lastSample.sampled_at.getTime() >= 12_000;

    if (shouldInsertSample) {
      const prevRx = lastSample ? Number(lastSample.total_rx) : totalRx;
      const prevTx = lastSample ? Number(lastSample.total_tx) : totalTx;
      const deltaRx = Math.max(0, totalRx - prevRx);
      const deltaTx = Math.max(0, totalTx - prevTx);

      await query(
        `INSERT INTO traffic_samples (active_clients, delta_rx, delta_tx, total_rx, total_tx)
         VALUES ($1, $2, $3, $4, $5)`,
        [status.clients.length, deltaRx, deltaTx, totalRx, totalTx]
      );
    }

    globalForTraffic.__vpnLastLiveStatus = status;
    globalForTraffic.__vpnLastSyncAt = Date.now();
    return status;
  })().finally(() => {
    globalForTraffic.__vpnSyncPromise = undefined;
  });

  return globalForTraffic.__vpnSyncPromise;
}
