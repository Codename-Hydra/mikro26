import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { encryptOvpnContent } from "@/lib/crypto";
import { query, withTransaction } from "@/lib/db";
import { syncVpnTraffic } from "@/lib/traffic-sync";
import { createVpnClient, generateSafeCommonName, revokeVpnClient } from "@/lib/vpn-helper";

const CreateAdminConfigSchema = z.object({
  label: z.string().trim().min(1).max(48),
  targetUserId: z.string().uuid().optional(),
});

interface AdminConfigRow {
  id: string;
  user_id: string;
  owner_name: string;
  owner_email: string;
  owner_status: string;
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
}

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  await syncVpnTraffic().catch(() => undefined);

  const res = await query<AdminConfigRow>(`
    SELECT
      c.id,
      c.user_id,
      u.full_name AS owner_name,
      u.email AS owner_email,
      u.status AS owner_status,
      c.label,
      c.common_name,
      c.cert_serial,
      c.status,
      c.revoked_reason,
      c.created_at,
      c.revoked_at,
      COALESCE(SUM(s.bytes_rx), 0)::text AS total_rx,
      COALESCE(SUM(s.bytes_tx), 0)::text AS total_tx,
      COALESCE(BOOL_OR(s.is_active), FALSE) AS is_online,
      MAX(CASE WHEN s.is_active THEN s.virtual_address ELSE NULL END) AS virtual_address,
      MAX(CASE WHEN s.is_active THEN s.real_address ELSE NULL END) AS real_address,
      MAX(s.last_seen_at) AS last_seen_at
    FROM vpn_configs c
    JOIN users u ON u.id = c.user_id
    LEFT JOIN vpn_sessions s ON s.vpn_config_id = c.id
    GROUP BY c.id, u.full_name, u.email, u.status
    ORDER BY (c.status = 'active') DESC, is_online DESC, c.created_at DESC
  `);

  return NextResponse.json({
    configs: res.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      ownerName: r.owner_name,
      ownerEmail: r.owner_email,
      ownerStatus: r.owner_status,
      label: r.label,
      commonName: r.common_name,
      certSerial: r.cert_serial,
      status: r.status,
      revokedReason: r.revoked_reason,
      createdAt: r.created_at.toISOString(),
      revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
      totalRx: Number(r.total_rx),
      totalTx: Number(r.total_tx),
      isOnline: r.is_online,
      virtualAddress: r.virtual_address,
      realAddress: r.real_address,
      lastSeenAt: r.last_seen_at ? r.last_seen_at.toISOString() : null,
    })),
  });
}

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const json = await req.json().catch(() => null);
  const parsed = CreateAdminConfigSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid request payload." },
      { status: 400 }
    );
  }

  const targetUserId = parsed.data.targetUserId || admin.id;
  const label = parsed.data.label.trim();
  const ip = await getRequestIp();
  let createdCn: string | null = null;

  try {
    const config = await withTransaction(async (client) => {
      const targetRes = await client.query<{ id: string; email: string; status: string }>(
        `SELECT id, email, status FROM users WHERE id = $1 FOR UPDATE`,
        [targetUserId]
      );
      const target = targetRes.rows[0];
      if (!target) {
        throw Object.assign(new Error("Target user not found."), { status: 404 });
      }
      if (target.status === "banned") {
        throw Object.assign(new Error("Cannot create VPN config for a banned user."), {
          status: 400,
        });
      }

      const commonName = generateSafeCommonName(target.email);
      const pkiResult = await createVpnClient(commonName);
      createdCn = pkiResult.commonName;
      const encryptedOvpn = encryptOvpnContent(pkiResult.ovpn);

      const insRes = await client.query<{
        id: string;
        label: string;
        common_name: string;
        cert_serial: string;
        status: "active" | "revoked";
        created_at: Date;
      }>(
        `INSERT INTO vpn_configs (user_id, label, common_name, cert_serial, ovpn_content, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, label, common_name, cert_serial, status, created_at`,
        [target.id, label, pkiResult.commonName, pkiResult.serial, encryptedOvpn, admin.id]
      );

      return {
        ...insRes.rows[0],
        ownerEmail: target.email,
      };
    });

    await recordAuditLog({
      actorUserId: admin.id,
      action: "admin_vpn_config_created",
      targetType: "vpn_config",
      targetId: config.id,
      metadata: {
        label: config.label,
        commonName: config.common_name,
        ownerEmail: config.ownerEmail,
      },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        config: {
          id: config.id,
          label: config.label,
          commonName: config.common_name,
          certSerial: config.cert_serial,
          status: config.status,
          createdAt: config.created_at.toISOString(),
        },
      },
      { status: 201 }
    );
  } catch (err) {
    if (createdCn) {
      await revokeVpnClient(createdCn).catch(() => undefined);
    }
    const status =
      typeof err === "object" && err !== null && "status" in err
        ? Number((err as { status: number }).status)
        : 500;
    const message = err instanceof Error ? err.message : "Failed to create VPN configuration.";
    return NextResponse.json({ error: message }, { status });
  }
}
