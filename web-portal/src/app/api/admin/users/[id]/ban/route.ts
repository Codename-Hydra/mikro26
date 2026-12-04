import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { getAdminEmail } from "@/lib/config";
import { withTransaction } from "@/lib/db";
import { revokeVpnClient } from "@/lib/vpn-helper";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BodySchema = z.object({
  reason: z.string().trim().max(240).optional(),
});

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid user ID." }, { status: 400 });
  }

  const json = await req.json().catch(() => ({}));
  const parsed = BodySchema.safeParse(json);
  const reason = parsed.success && parsed.data.reason ? parsed.data.reason : "Banned by administrator";
  const ip = await getRequestIp();

  try {
    const result = await withTransaction(async (client) => {
      const userRes = await client.query<{
        id: string;
        email: string;
        role: string;
        status: string;
      }>(`SELECT id, email, role, status FROM users WHERE id = $1 FOR UPDATE`, [id]);

      const target = userRes.rows[0];
      if (!target) {
        throw Object.assign(new Error("User not found."), { status: 404 });
      }
      if (target.id === admin.id || target.email.toLowerCase() === getAdminEmail()) {
        throw Object.assign(new Error("Administrator account cannot be banned."), { status: 400 });
      }

      const activeConfigs = await client.query<{ id: string; common_name: string }>(
        `SELECT id, common_name
         FROM vpn_configs
         WHERE user_id = $1 AND status = 'active'
         FOR UPDATE`,
        [target.id]
      );

      for (const cfg of activeConfigs.rows) {
        await revokeVpnClient(cfg.common_name);
      }

      await client.query(
        `UPDATE vpn_configs
         SET status = 'revoked',
             revoked_at = NOW(),
             revoked_by_user_id = $1,
             revoked_reason = 'user_banned'
         WHERE user_id = $2 AND status = 'active'`,
        [admin.id, target.id]
      );

      await client.query(
        `UPDATE vpn_sessions s
         SET is_active = FALSE,
             disconnected_at = COALESCE(disconnected_at, NOW())
         FROM vpn_configs c
         WHERE s.vpn_config_id = c.id
           AND c.user_id = $1
           AND s.is_active = TRUE`,
        [target.id]
      );

      await client.query(
        `UPDATE users
         SET status = 'banned',
             ban_reason = $1,
             banned_at = NOW()
         WHERE id = $2`,
        [reason, target.id]
      );

      return {
        userId: target.id,
        email: target.email,
        revokedCount: activeConfigs.rows.length,
      };
    });

    await recordAuditLog({
      actorUserId: admin.id,
      action: "user_banned",
      targetType: "user",
      targetId: result.userId,
      metadata: {
        email: result.email,
        reason,
        revokedConfigsCount: result.revokedCount,
      },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({ ok: true, revokedConfigs: result.revokedCount });
  } catch (err) {
    const status =
      typeof err === "object" && err !== null && "status" in err
        ? Number((err as { status: number }).status)
        : 500;
    const message = err instanceof Error ? err.message : "Failed to ban user.";
    return NextResponse.json({ error: message }, { status });
  }
}
