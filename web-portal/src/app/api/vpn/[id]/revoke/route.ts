import { NextResponse } from "next/server";
import { getRequestIp, recordAuditLog, requireAuthorizedUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { revokeVpnClient } from "@/lib/vpn-helper";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;
  const user = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid configuration ID." }, { status: 400 });
  }

  const body = await req.json().catch(() => ({})) as { reason?: string };
  const reason =
    typeof body?.reason === "string" && body.reason.trim()
      ? body.reason.trim().slice(0, 200)
      : user.role === "admin"
        ? "revoked_by_admin"
        : "revoked_by_user";

  const ip = await getRequestIp();

  try {
    const revoked = await withTransaction(async (client) => {
      const res = await client.query<{
        id: string;
        user_id: string;
        label: string;
        common_name: string;
        status: string;
      }>(
        `SELECT id, user_id, label, common_name, status
         FROM vpn_configs
         WHERE id = $1
         LIMIT 1
         FOR UPDATE`,
        [id]
      );

      const row = res.rows[0];
      if (!row) {
        throw Object.assign(new Error("VPN configuration not found."), { status: 404 });
      }
      if (row.user_id !== user.id && user.role !== "admin") {
        throw Object.assign(new Error("Forbidden."), { status: 403 });
      }
      if (row.status === "revoked") {
        throw Object.assign(new Error("Configuration is already revoked."), { status: 400 });
      }

      await revokeVpnClient(row.common_name);

      await client.query(
        `UPDATE vpn_configs
         SET status = 'revoked',
             revoked_at = NOW(),
             revoked_by_user_id = $1,
             revoked_reason = $2
         WHERE id = $3`,
        [user.id, reason, row.id]
      );

      await client.query(
        `UPDATE vpn_sessions
         SET is_active = FALSE,
             disconnected_at = COALESCE(disconnected_at, NOW())
         WHERE vpn_config_id = $1 AND is_active = TRUE`,
        [row.id]
      );

      return row;
    });

    await recordAuditLog({
      actorUserId: user.id,
      action: "vpn_config_revoked",
      targetType: "vpn_config",
      targetId: revoked.id,
      metadata: {
        commonName: revoked.common_name,
        ownerUserId: revoked.user_id,
        reason,
      },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({ ok: true });
  } catch (err) {
    const status =
      typeof err === "object" && err !== null && "status" in err
        ? Number((err as { status: number }).status)
        : 500;
    const message = err instanceof Error ? err.message : "Failed to revoke configuration.";
    return NextResponse.json({ error: message }, { status });
  }
}
