import { NextResponse } from "next/server";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { bumpFaceSyncVersion, UUID_REGEX } from "@/lib/faces";

export async function POST(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id: groupId } = await context.params;
  if (!UUID_REGEX.test(groupId)) {
    return NextResponse.json({ error: "Invalid group ID." }, { status: 400 });
  }

  const res = await withTransaction(async (client) => {
    const upd = await client.query<{ id: string; display_number: number }>(
      `UPDATE face_groups
       SET status = 'dismissed'
       WHERE id = $1
       RETURNING id, display_number`,
      [groupId]
    );
    if (!upd.rows[0]) {
      return null;
    }
    const syncVersion = await bumpFaceSyncVersion(client);
    return { displayNumber: upd.rows[0].display_number, syncVersion };
  });

  if (!res) {
    return NextResponse.json({ error: "Face group not found." }, { status: 404 });
  }

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "face_group_dismissed",
    targetType: "face_group",
    targetId: groupId,
    metadata: res,
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true, syncVersion: res.syncVersion });
}
