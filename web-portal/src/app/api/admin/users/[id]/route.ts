import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";
import { syncDnsQueries } from "@/lib/dns-sync";
import { syncVpnTraffic } from "@/lib/traffic-sync";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid user ID." }, { status: 400 });
  }

  await syncVpnTraffic(true).catch(() => undefined);
  await syncDnsQueries().catch(() => undefined);

  const searchParams = req.nextUrl.searchParams;
  const dnsSearch = searchParams.get("dnsSearch")?.trim().slice(0, 120) || null;
  const rawDnsType = searchParams.get("dnsType")?.trim().toUpperCase().slice(0, 20) || null;
  const dnsType = rawDnsType && rawDnsType !== "ALL" ? rawDnsType : null;
  const rawConfigId = searchParams.get("dnsConfigId")?.trim() || null;
  const dnsConfigId = rawConfigId && UUID_REGEX.test(rawConfigId) ? rawConfigId : null;
  const rawLimit = Number(searchParams.get("dnsLimit") || "150");
  const dnsLimit = Number.isFinite(rawLimit)
    ? Math.max(25, Math.min(500, Math.floor(rawLimit)))
    : 150;

  const userRes = await query<{
    id: string;
    firebase_uid: string;
    email: string;
    domain: string;
    full_name: string;
    photo_url: string | null;
    role: "admin" | "user";
    status: "pending_invite" | "authorized" | "banned";
    ban_reason: string | null;
    banned_at: Date | null;
    authorized_at: Date | null;
    created_at: Date;
    last_login_at: Date;
    invite_code: string | null;
    invite_note: string | null;
    invite_redeemed_at: Date | null;
  }>(
    `SELECT u.id, u.firebase_uid, u.email, u.domain, u.full_name, u.photo_url,
            u.role, u.status, u.ban_reason, u.banned_at, u.authorized_at,
            u.created_at, u.last_login_at,
            ic.code AS invite_code, ic.note AS invite_note,
            ir.redeemed_at AS invite_redeemed_at
     FROM users u
     LEFT JOIN invite_codes ic ON ic.id = u.invited_by_code_id
     LEFT JOIN invite_redemptions ir ON ir.user_id = u.id
     WHERE u.id = $1
     LIMIT 1`,
    [id]
  );

  const u = userRes.rows[0];
  if (!u) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  const [
    configsRes,
    sessionsRes,
    sessionTotalsRes,
    observedIpsRes,
    dnsStatsRes,
    topDomainsRes,
    dnsTypesRes,
    dnsHistoryRes,
    auditRes,
  ] = await Promise.all([
    query<{
      id: string;
      label: string;
      common_name: string;
      cert_serial: string | null;
      status: "active" | "revoked";
      revoked_reason: string | null;
      created_at: Date;
      revoked_at: Date | null;
      total_rx: string;
      total_tx: string;
      is_online: boolean;
      virtual_address: string | null;
      real_address: string | null;
      last_seen_at: Date | null;
    }>(
      `SELECT c.id, c.label, c.common_name, c.cert_serial, c.status, c.revoked_reason,
              c.created_at, c.revoked_at,
              COALESCE(SUM(s.bytes_rx), 0)::text AS total_rx,
              COALESCE(SUM(s.bytes_tx), 0)::text AS total_tx,
              COALESCE(BOOL_OR(s.is_active), FALSE) AS is_online,
              MAX(CASE WHEN s.is_active THEN s.virtual_address ELSE NULL END) AS virtual_address,
              MAX(CASE WHEN s.is_active THEN s.real_address ELSE NULL END) AS real_address,
              MAX(s.last_seen_at) AS last_seen_at
       FROM vpn_configs c
       LEFT JOIN vpn_sessions s ON s.vpn_config_id = c.id
       WHERE c.user_id = $1
       GROUP BY c.id
       ORDER BY (c.status = 'active') DESC, is_online DESC, c.created_at DESC`,
      [u.id]
    ),
    query<{
      id: string;
      vpn_config_id: string;
      config_label: string;
      common_name: string;
      real_address: string | null;
      virtual_address: string | null;
      cipher: string | null;
      connected_since: Date;
      last_seen_at: Date;
      disconnected_at: Date | null;
      is_active: boolean;
      bytes_rx: string;
      bytes_tx: string;
    }>(
      `SELECT s.id, s.vpn_config_id, c.label AS config_label, s.common_name,
              s.real_address, s.virtual_address, s.cipher,
              s.connected_since, s.last_seen_at, s.disconnected_at,
              s.is_active, s.bytes_rx::text, s.bytes_tx::text
       FROM vpn_sessions s
       JOIN vpn_configs c ON c.id = s.vpn_config_id
       WHERE c.user_id = $1
       ORDER BY s.connected_since DESC
       LIMIT 100`,
      [u.id]
    ),
    query<{
      total_sessions: string;
      total_connected_seconds: string;
    }>(
      `SELECT COUNT(*)::text AS total_sessions,
              COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(s.disconnected_at, NOW()) - s.connected_since)))), 0)::bigint::text AS total_connected_seconds
       FROM vpn_sessions s
       JOIN vpn_configs c ON c.id = s.vpn_config_id
       WHERE c.user_id = $1`,
      [u.id]
    ),
    query<{
      ip: string;
      session_count: string;
      last_seen_at: Date;
    }>(
      `SELECT split_part(s.real_address, ':', 1) AS ip,
              COUNT(*)::text AS session_count,
              MAX(s.last_seen_at) AS last_seen_at
       FROM vpn_sessions s
       JOIN vpn_configs c ON c.id = s.vpn_config_id
       WHERE c.user_id = $1
         AND s.real_address IS NOT NULL
         AND s.real_address <> ''
       GROUP BY split_part(s.real_address, ':', 1)
       ORDER BY MAX(s.last_seen_at) DESC
       LIMIT 30`,
      [u.id]
    ),
    query<{
      total_queries: string;
      unique_domains: string;
      last_dns_at: Date | null;
    }>(
      `SELECT COUNT(*)::text AS total_queries,
              COUNT(DISTINCT domain)::text AS unique_domains,
              MAX(queried_at) AS last_dns_at
       FROM dns_query_logs
       WHERE user_id = $1`,
      [u.id]
    ),
    query<{
      domain: string;
      hit_count: string;
      last_queried_at: Date;
      query_types: string[] | null;
      devices: string[] | null;
    }>(
      `SELECT d.domain,
              COUNT(*)::text AS hit_count,
              MAX(d.queried_at) AS last_queried_at,
              ARRAY_AGG(DISTINCT d.query_type ORDER BY d.query_type) AS query_types,
              ARRAY_AGG(DISTINCT COALESCE(c.label, d.common_name))
                FILTER (WHERE COALESCE(c.label, d.common_name) IS NOT NULL) AS devices
       FROM dns_query_logs d
       LEFT JOIN vpn_configs c ON c.id = d.vpn_config_id
       WHERE d.user_id = $1
       GROUP BY d.domain
       ORDER BY COUNT(*) DESC, MAX(d.queried_at) DESC
       LIMIT 25`,
      [u.id]
    ),
    query<{ query_type: string }>(
      `SELECT DISTINCT query_type
       FROM dns_query_logs
       WHERE user_id = $1
       ORDER BY query_type ASC`,
      [u.id]
    ),
    query<{
      id: string;
      domain: string;
      query_type: string;
      client_ip: string;
      common_name: string | null;
      config_label: string | null;
      queried_at: Date;
    }>(
      `SELECT d.id::text, d.domain, d.query_type, d.client_ip, d.common_name,
              c.label AS config_label, d.queried_at
       FROM dns_query_logs d
       LEFT JOIN vpn_configs c ON c.id = d.vpn_config_id
       WHERE d.user_id = $1
         AND ($2::text IS NULL OR POSITION(LOWER($2) IN LOWER(d.domain)) > 0)
         AND ($3::text IS NULL OR d.query_type = $3)
         AND ($4::uuid IS NULL OR d.vpn_config_id = $4)
       ORDER BY d.queried_at DESC, d.id DESC
       LIMIT $5`,
      [u.id, dnsSearch, dnsType, dnsConfigId, dnsLimit]
    ),
    query<{
      id: string;
      action: string;
      target_type: string | null;
      target_id: string | null;
      metadata: Record<string, unknown>;
      ip_address: string | null;
      created_at: Date;
      actor_name: string | null;
      actor_email: string | null;
    }>(
      `SELECT a.id::text, a.action, a.target_type, a.target_id, a.metadata, a.ip_address,
              a.created_at, actor.full_name AS actor_name, actor.email AS actor_email
       FROM audit_logs a
       LEFT JOIN users actor ON actor.id = a.actor_user_id
       WHERE a.actor_user_id = $1
          OR (a.target_type = 'user' AND a.target_id = $1::text)
          OR (a.target_type = 'vpn_config' AND a.target_id IN (SELECT id::text FROM vpn_configs WHERE user_id = $1))
       ORDER BY a.id DESC
       LIMIT 100`,
      [u.id]
    ),
  ]);

  const configs = configsRes.rows.map((c) => ({
    id: c.id,
    label: c.label,
    commonName: c.common_name,
    certSerial: c.cert_serial,
    status: c.status,
    revokedReason: c.revoked_reason,
    createdAt: c.created_at.toISOString(),
    revokedAt: c.revoked_at ? c.revoked_at.toISOString() : null,
    totalRx: Number(c.total_rx),
    totalTx: Number(c.total_tx),
    isOnline: c.is_online,
    virtualAddress: c.virtual_address,
    realAddress: c.real_address,
    lastSeenAt: c.last_seen_at ? c.last_seen_at.toISOString() : null,
  }));

  const totalRx = configs.reduce((acc, c) => acc + c.totalRx, 0);
  const totalTx = configs.reduce((acc, c) => acc + c.totalTx, 0);

  return NextResponse.json({
    user: {
      id: u.id,
      firebaseUid: u.firebase_uid,
      email: u.email,
      domain: u.domain,
      fullName: u.full_name,
      photoUrl: u.photo_url,
      role: u.role,
      status: u.status,
      banReason: u.ban_reason,
      bannedAt: u.banned_at ? u.banned_at.toISOString() : null,
      authorizedAt: u.authorized_at ? u.authorized_at.toISOString() : null,
      createdAt: u.created_at.toISOString(),
      lastLoginAt: u.last_login_at.toISOString(),
      inviteCode: u.invite_code,
      inviteNote: u.invite_note,
      inviteRedeemedAt: u.invite_redeemed_at ? u.invite_redeemed_at.toISOString() : null,
    },
    stats: {
      totalRx,
      totalTx,
      activeConfigs: configs.filter((c) => c.status === "active").length,
      revokedConfigs: configs.filter((c) => c.status === "revoked").length,
      totalConfigs: configs.length,
      onlineTunnels: configs.filter((c) => c.isOnline).length,
      totalSessions: Number(sessionTotalsRes.rows[0]?.total_sessions ?? 0),
      totalConnectedSeconds: Number(sessionTotalsRes.rows[0]?.total_connected_seconds ?? 0),
      totalDnsQueries: Number(dnsStatsRes.rows[0]?.total_queries ?? 0),
      uniqueDomains: Number(dnsStatsRes.rows[0]?.unique_domains ?? 0),
      lastDnsAt: dnsStatsRes.rows[0]?.last_dns_at
        ? dnsStatsRes.rows[0].last_dns_at.toISOString()
        : null,
    },
    configs,
    sessions: sessionsRes.rows.map((s) => ({
      id: s.id,
      vpnConfigId: s.vpn_config_id,
      configLabel: s.config_label,
      commonName: s.common_name,
      realAddress: s.real_address,
      virtualAddress: s.virtual_address,
      cipher: s.cipher,
      connectedSince: s.connected_since.toISOString(),
      lastSeenAt: s.last_seen_at.toISOString(),
      disconnectedAt: s.disconnected_at ? s.disconnected_at.toISOString() : null,
      isActive: s.is_active,
      bytesRx: Number(s.bytes_rx),
      bytesTx: Number(s.bytes_tx),
    })),
    observedIps: observedIpsRes.rows.map((r) => ({
      ip: r.ip,
      sessionCount: Number(r.session_count),
      lastSeenAt: r.last_seen_at.toISOString(),
    })),
    availableDnsTypes: dnsTypesRes.rows.map((r) => r.query_type),
    topDomains: topDomainsRes.rows.map((d) => ({
      domain: d.domain,
      hitCount: Number(d.hit_count),
      lastQueriedAt: d.last_queried_at.toISOString(),
      queryTypes: d.query_types || [],
      devices: d.devices || [],
    })),
    dnsQueries: dnsHistoryRes.rows.map((q) => ({
      id: q.id,
      domain: q.domain,
      queryType: q.query_type,
      clientIp: q.client_ip,
      commonName: q.common_name,
      configLabel: q.config_label,
      queriedAt: q.queried_at.toISOString(),
    })),
    auditLogs: auditRes.rows.map((a) => ({
      id: a.id,
      action: a.action,
      targetType: a.target_type,
      targetId: a.target_id,
      metadata: a.metadata,
      ipAddress: a.ip_address,
      createdAt: a.created_at.toISOString(),
      actorName: a.actor_name,
      actorEmail: a.actor_email,
    })),
  });
}
