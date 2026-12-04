import { NextResponse } from "next/server";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";
import { kickVpnClient } from "@/lib/vpn-helper";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid configuration ID." }, { status: 400 });
  }

  const res = await query<{ id: string; common_name: string }>(
    `SELECT id, common_name FROM vpn_configs WHERE id = $1 LIMIT 1`,
    [id]
  );

  const row = res.rows[0];
  if (!row) {
    return NextResponse.json({ error: "VPN configuration not found." }, { status: 404 });
  }

  await kickVpnClient(row.common_name);

  await query(
    `UPDATE vpn_sessions
     SET is_active = FALSE,
         disconnected_at = COALESCE(disconnected_at, NOW())
     WHERE vpn_config_id = $1 AND is_active = TRUE`,
    [row.id]
  );

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "vpn_session_kicked",
    targetType: "vpn_config",
    targetId: row.id,
    metadata: { commonName: row.common_name },
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true });
}
