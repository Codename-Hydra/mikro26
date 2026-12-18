export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const g = globalThis as unknown as { __vpnTelemetryStarted?: boolean };
  if (g.__vpnTelemetryStarted) return;
  g.__vpnTelemetryStarted = true;

  const { ensureSchema } = await import("./lib/db");
  const { syncDnsQueries } = await import("./lib/dns-sync");
  const { probeAndRecordRaspiUptime } = await import("./lib/raspi-uptime");
  const {
    checkVpnConnectivity,
    getZeroTierExitPublicIp,
    syncVpnTraffic,
  } = await import("./lib/traffic-sync");

  await ensureSchema().catch((err) => {
    console.error("Failed to ensure PostgreSQL schema on startup:", err);
  });

  getZeroTierExitPublicIp().catch(() => undefined);
  checkVpnConnectivity(true).catch(() => undefined);
  probeAndRecordRaspiUptime().catch(() => undefined);

  setInterval(() => {
    syncVpnTraffic(true)
      .then(() => syncDnsQueries())
      .catch(() => undefined);
    checkVpnConnectivity(true).catch(() => undefined);
  }, 15_000);

  setInterval(() => {
    probeAndRecordRaspiUptime().catch(() => undefined);
  }, 10_000);
}
