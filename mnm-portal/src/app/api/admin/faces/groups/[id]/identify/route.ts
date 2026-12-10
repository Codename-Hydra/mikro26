import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { bumpFaceSyncVersion, recomputePersonModel, UUID_REGEX } from "@/lib/faces";

const BodySchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("new"),
    name: z.string().trim().min(1).max(80),
    note: z.string().trim().max(160).optional(),
  }),
  z.object({
    mode: z.literal("merge"),
    personId: z.string().uuid(),
  }),
]);

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id: groupId } = await context.params;
  if (!UUID_REGEX.test(groupId)) {
    return NextResponse.json({ error: "Invalid group ID." }, { status: 400 });
  }

  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid identification payload." }, { status: 400 });
  }

  try {
    const result = await withTransaction(async (client) => {
      const groupRes = await client.query<{
        id: string;
        display_number: number;
        status: string;
        cover_sample_id: string | null;
      }>(
        `SELECT id, display_number, status, cover_sample_id
         FROM face_groups
         WHERE id = $1
         LIMIT 1
         FOR UPDATE`,
        [groupId]
      );
      const group = groupRes.rows[0];
      if (!group) {
        return { status: 404 as const, error: "Face group not found." };
      }

      let targetPersonId: string;
      let targetName: string;

      if (parsed.data.mode === "new") {
        const cleanName = parsed.data.name.trim();
        const dupRes = await client.query<{ id: string }>(
          `SELECT id FROM face_people WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1`,
          [cleanName]
        );
        if (dupRes.rows.length > 0) {
          return {
            status: 409 as const,
            error: `A person named "${cleanName}" already exists. Use Merge instead or pick a unique name.`,
          };
        }

        const inserted = await client.query<{ id: string; name: string }>(
          `INSERT INTO face_people (name, note, cover_sample_id, created_by_user_id)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name`,
          [cleanName, parsed.data.note || null, group.cover_sample_id, admin.id]
        );
        targetPersonId = inserted.rows[0].id;
        targetName = inserted.rows[0].name;
      } else {
        const personRes = await client.query<{ id: string; name: string }>(
          `SELECT id, name FROM face_people WHERE id = $1 LIMIT 1`,
          [parsed.data.personId]
        );
        if (!personRes.rows[0]) {
          return { status: 404 as const, error: "Target person not found." };
        }
        targetPersonId = personRes.rows[0].id;
        targetName = personRes.rows[0].name;
      }

      await client.query(
        `UPDATE face_groups
         SET status = 'identified',
             person_id = $1
         WHERE id = $2`,
        [targetPersonId, groupId]
      );

      await client.query(
        `UPDATE face_samples
         SET person_id = $1,
             admin_verified = TRUE,
             match_confidence = COALESCE(match_confidence, 1.0)
         WHERE group_id = $2 AND status = 'active'`,
        [targetPersonId, groupId]
      );

      await client.query(
        `UPDATE face_sightings
         SET person_id = $1
         WHERE group_id = $2`,
        [targetPersonId, groupId]
      );

      await recomputePersonModel(client, targetPersonId);
      const syncVersion = await bumpFaceSyncVersion(client);

      return {
        status: 200 as const,
        personId: targetPersonId,
        personName: targetName,
        displayNumber: group.display_number,
        syncVersion,
      };
    });

    if ("error" in result) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: admin.id,
      action:
        parsed.data.mode === "new" ? "face_group_named" : "face_group_merged",
      targetType: "face_person",
      targetId: result.personId,
      metadata: {
        groupId,
        displayNumber: result.displayNumber,
        personName: result.personName,
        syncVersion: result.syncVersion,
      },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({
      ok: true,
      personId: result.personId,
      personName: result.personName,
      syncVersion: result.syncVersion,
    });
  } catch (err) {
    console.error("Identify group error:", err);
    return NextResponse.json({ error: "Failed to identify face group." }, { status: 500 });
  }
}
