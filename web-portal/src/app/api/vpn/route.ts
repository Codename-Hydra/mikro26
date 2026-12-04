import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAuthorizedUser } from "@/lib/auth";
import { MAX_ACTIVE_VPN_CONFIGS_USER } from "@/lib/config";
import { encryptOvpnContent } from "@/lib/crypto";
import { query, withTransaction } from "@/lib/db";
import { syncVpnTraffic } from "@/lib/traffic-sync";
import { createVpnClient, generateSafeCommonName, revokeVpnClient } from "@/lib/vpn-helper";

const CreateSchema = z.object({
  label: z.string().trim().min(1, "Label is required").max(48, "Label max 48 characters"),
});

interface ConfigListRow {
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
}

export async function GET() {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;
  const user = authRes.user;

  await syncVpnTraffic().catch(() => undefined);

  const res = await query<ConfigListRow>(
    `SELECT
       c.id,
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
     LEFT JOIN vpn_sessions s ON s.vpn_config_id = c.id
     WHERE c.user_id = $1
     GROUP BY c.id
     ORDER BY (c.status = 'active') DESC, c.created_at DESC`,
    [user.id]
  );

  const configs = res.rows.map((r) => ({
    id: r.id,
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
  }));

  const activeCount = configs.filter((c) => c.status === "active").length;

  return NextResponse.json({
    configs,
    quota: {
      activeCount,
      maxActive: user.role === "admin" ? null : MAX_ACTIVE_VPN_CONFIGS_USER,
    },
  });
}

export async function POST(req: Request) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;
  const user = authRes.user;

  const json = await req.json().catch(() => null);
  const parsed = CreateSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid device label." },
      { status: 400 }
    );
  }

  const label = parsed.data.label.trim();
  const ip = await getRequestIp();
  let createdCn: string | null = null;

  try {
    const config = await withTransaction(async (client) => {
      const uRes = await client.query<{ id: string; role: string; status: string }>(
        `SELECT id, role, status FROM users WHERE id = $1 FOR UPDATE`,
        [user.id]
      );
      const lockedUser = uRes.rows[0];
      if (!lockedUser || lockedUser.status !== "authorized") {
        throw Object.assign(new Error("Account is not authorized to create VPN configurations."), {
          status: 403,
        });
      }

      if (lockedUser.role !== "admin") {
        const countRes = await client.query<{ active_count: string }>(
          `SELECT COUNT(*)::text AS active_count
           FROM vpn_configs
           WHERE user_id = $1 AND status = 'active'`,
          [user.id]
        );
        const activeCount = Number(countRes.rows[0]?.active_count ?? 0);
        if (activeCount >= MAX_ACTIVE_VPN_CONFIGS_USER) {
          throw Object.assign(
            new Error("Maximum limit of 2 active VPN configurations reached. Revoke an existing configuration first."),
            { status: 403 }
          );
        }
      }

      const commonName = generateSafeCommonName(user.email);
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
         VALUES ($1, $2, $3, $4, $5, $1)
         RETURNING id, label, common_name, cert_serial, status, created_at`,
        [user.id, label, pkiResult.commonName, pkiResult.serial, encryptedOvpn]
      );

      const row = insRes.rows[0];
      return {
        id: row.id,
        label: row.label,
        commonName: row.common_name,
        certSerial: row.cert_serial,
        status: row.status,
        createdAt: row.created_at.toISOString(),
      };
    });

    await recordAuditLog({
      actorUserId: user.id,
      action: "vpn_config_created",
      targetType: "vpn_config",
      targetId: config.id,
      metadata: { label: config.label, commonName: config.commonName },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({ config }, { status: 201 });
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
