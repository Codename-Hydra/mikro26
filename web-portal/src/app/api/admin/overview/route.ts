import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";
import { checkVpnConnectivity, syncVpnTraffic } from "@/lib/traffic-sync";

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const [
    live,
    connectivity,
    usersStats,
    configsStats,
    inviteStats,
    trafficStats,
    samplesRes,
    configOwnersRes,
  ] = await Promise.all([
    syncVpnTraffic(true),
    checkVpnConnectivity(true),
    query<{
        total: string;
        authorized: string;
        pending: string;
        banned: string;
      }>(`
        SELECT
          COUNT(*)::text AS total,
          COUNT(*) FILTER (WHERE status = 'authorized')::text AS authorized,
          COUNT(*) FILTER (WHERE status = 'pending_invite')::text AS pending,
          COUNT(*) FILTER (WHERE status = 'banned')::text AS banned
        FROM users
      `),
      query<{ active: string; revoked: string }>(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'active')::text AS active,
          COUNT(*) FILTER (WHERE status = 'revoked')::text AS revoked
        FROM vpn_configs
      `),
      query<{ active_invites: string }>(`
        SELECT COUNT(*) FILTER (WHERE NOT is_revoked AND used_count < max_uses)::text AS active_invites
        FROM invite_codes
      `),
      query<{ total_rx: string; total_tx: string; total_sessions: string }>(`
        SELECT
          COALESCE(SUM(bytes_rx), 0)::text AS total_rx,
          COALESCE(SUM(bytes_tx), 0)::text AS total_tx,
          COUNT(*)::text AS total_sessions
        FROM vpn_sessions
      `),
      query<{
        sampled_at: Date;
        active_clients: number;
        delta_rx: string;
        delta_tx: string;
        total_rx: string;
        total_tx: string;
      }>(`
        SELECT sampled_at, active_clients, delta_rx::text, delta_tx::text, total_rx::text, total_tx::text
        FROM traffic_samples
        ORDER BY id DESC
        LIMIT 120
      `),
      query<{
        common_name: string;
        config_id: string;
        label: string;
        owner_user_id: string;
        owner_name: string;
        owner_email: string;
      }>(`
        SELECT c.common_name, c.id AS config_id, c.label, u.id AS owner_user_id, u.full_name AS owner_name, u.email AS owner_email
        FROM vpn_configs c
        JOIN users u ON u.id = c.user_id
      `),
    ]);

  const ownerByCn = new Map(
    configOwnersRes.rows.map((r) => [
      r.common_name,
      {
        configId: r.config_id,
        label: r.label,
        ownerUserId: r.owner_user_id,
        ownerName: r.owner_name,
        ownerEmail: r.owner_email,
      },
    ])
  );

  const liveClients = live.clients.map((c) => {
    const owner = ownerByCn.get(c.commonName);
    return {
      ...c,
      configId: owner?.configId ?? null,
      label: owner?.label ?? (c.commonName === "client1" ? "Bootstrap Profile" : c.commonName),
      ownerUserId: owner?.ownerUserId ?? null,
      ownerName: owner?.ownerName ?? "System / Unmanaged",
      ownerEmail: owner?.ownerEmail ?? null,
    };
  });

  const samples = samplesRes.rows
    .slice()
    .reverse()
    .map((s) => ({
      timestamp: s.sampled_at.getTime(),
      activeClients: s.active_clients,
      deltaRx: Number(s.delta_rx),
      deltaTx: Number(s.delta_tx),
      totalRx: Number(s.total_rx),
      totalTx: Number(s.total_tx),
    }));

  return NextResponse.json({
    services: {
      openvpnService: live.openvpnService,
      zerotierService: live.zerotierService,
      zerotierNetworks: live.zerotierNetworks,
    },
    connectivity,
    metrics: {
      totalUsers: Number(usersStats.rows[0]?.total ?? 0),
      authorizedUsers: Number(usersStats.rows[0]?.authorized ?? 0),
      pendingUsers: Number(usersStats.rows[0]?.pending ?? 0),
      bannedUsers: Number(usersStats.rows[0]?.banned ?? 0),
      activeConfigs: Number(configsStats.rows[0]?.active ?? 0),
      revokedConfigs: Number(configsStats.rows[0]?.revoked ?? 0),
      activeInvites: Number(inviteStats.rows[0]?.active_invites ?? 0),
      activeTunnels: liveClients.length,
      totalRx: Number(trafficStats.rows[0]?.total_rx ?? 0),
      totalTx: Number(trafficStats.rows[0]?.total_tx ?? 0),
      totalSessions: Number(trafficStats.rows[0]?.total_sessions ?? 0),
    },
    liveClients,
    samples,
  });
}
