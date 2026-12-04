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
    return NextResponse.json({ error: "Invalid invite ID." }, { status: 400 });
  }

  const res = await query<{ id: string; code: string }>(
    `UPDATE invite_codes
     SET is_revoked = TRUE,
         revoked_at = NOW()
     WHERE id = $1 AND NOT is_revoked
     RETURNING id, code`,
    [id]
  );

  const row = res.rows[0];
  if (!row) {
    return NextResponse.json({ error: "Active invite code not found." }, { status: 404 });
  }

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "invite_revoked",
    targetType: "invite_code",
    targetId: row.id,
    metadata: { code: row.code },
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true });
}
