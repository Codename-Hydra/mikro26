import { NextResponse } from "next/server";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";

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
    return NextResponse.json({ error: "Invalid user ID." }, { status: 400 });
  }

  const res = await query<{ id: string; email: string }>(
    `UPDATE users
     SET status = 'authorized',
         authorized_at = COALESCE(authorized_at, NOW()),
         ban_reason = NULL,
         banned_at = NULL
     WHERE id = $1
     RETURNING id, email`,
    [id]
  );

  const row = res.rows[0];
  if (!row) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "user_authorized_manually",
    targetType: "user",
    targetId: row.id,
    metadata: { email: row.email },
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true });
}
