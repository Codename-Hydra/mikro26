import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";
import { syncVpnTraffic } from "@/lib/traffic-sync";

interface AdminUserRow {
  id: string;
  email: string;
  full_name: string;
  role: "admin" | "user";
  status: "pending_invite" | "authorized" | "banned";
  ban_reason: string | null;
  banned_at: Date | null;
  authorized_at: Date | null;
  created_at: Date;
  last_login_at: Date;
  invite_code: string | null;
  active_configs: string;
  total_configs: string;
  total_rx: string;
  total_tx: string;
  online_tunnels: string;
}

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  await syncVpnTraffic().catch(() => undefined);

  const res = await query<AdminUserRow>(`
    SELECT
      u.id,
      u.email,
      u.full_name,
      u.role,
      u.status,
      u.ban_reason,
      u.banned_at,
      u.authorized_at,
      u.created_at,
      u.last_login_at,
      ic.code AS invite_code,
      COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'active')::text AS active_configs,
      COUNT(DISTINCT c.id)::text AS total_configs,
      COALESCE(SUM(s.bytes_rx), 0)::text AS total_rx,
      COALESCE(SUM(s.bytes_tx), 0)::text AS total_tx,
      COUNT(DISTINCT s.id) FILTER (WHERE s.is_active)::text AS online_tunnels
    FROM users u
    LEFT JOIN invite_codes ic ON ic.id = u.invited_by_code_id
    LEFT JOIN vpn_configs c ON c.user_id = u.id
    LEFT JOIN vpn_sessions s ON s.vpn_config_id = c.id
    GROUP BY u.id, ic.code
    ORDER BY (u.role = 'admin') DESC, u.created_at DESC
  `);

  return NextResponse.json({
    users: res.rows.map((r) => ({
      id: r.id,
      email: r.email,
      fullName: r.full_name,
      role: r.role,
      status: r.status,
      banReason: r.ban_reason,
      bannedAt: r.banned_at ? r.banned_at.toISOString() : null,
      authorizedAt: r.authorized_at ? r.authorized_at.toISOString() : null,
      createdAt: r.created_at.toISOString(),
      lastLoginAt: r.last_login_at.toISOString(),
      inviteCode: r.invite_code,
      activeConfigs: Number(r.active_configs),
      totalConfigs: Number(r.total_configs),
      totalRx: Number(r.total_rx),
      totalTx: Number(r.total_tx),
      onlineTunnels: Number(r.online_tunnels),
    })),
  });
}
