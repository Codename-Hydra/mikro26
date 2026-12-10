import { NextResponse } from "next/server";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { getAdminEmail } from "@/lib/config";
import { query } from "@/lib/db";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid whitelist entry id." }, { status: 400 });
  }

  const targetRes = await query<{ id: string; email: string }>(
    `SELECT id, email FROM allowed_emails WHERE id = $1 LIMIT 1`,
    [id]
  );
  const target = targetRes.rows[0];
  if (!target) {
    return NextResponse.json({ error: "Whitelist entry not found." }, { status: 404 });
  }

  if (target.email.toLowerCase() === getAdminEmail()) {
    return NextResponse.json(
      { error: "Primary project administrator cannot be removed from the whitelist." },
      { status: 400 }
    );
  }

  await query(`DELETE FROM allowed_emails WHERE id = $1`, [id]);

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "whitelist_email_removed",
    targetType: "allowed_email",
    targetId: target.email,
    metadata: { email: target.email },
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true });
}
