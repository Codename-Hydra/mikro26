import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { bumpFaceSyncVersion, deleteFaceThumbnail, UUID_REGEX } from "@/lib/faces";

const PatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  note: z.string().trim().max(160).nullable().optional(),
  coverSampleId: z.string().uuid().optional(),
});

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id: personId } = await context.params;
  if (!UUID_REGEX.test(personId)) {
    return NextResponse.json({ error: "Invalid person ID." }, { status: 400 });
  }

  const json = await req.json().catch(() => null);
  const parsed = PatchSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid person update payload." }, { status: 400 });
  }

  try {
    const res = await withTransaction(async (client) => {
      const existingRes = await client.query<{
        id: string;
        name: string;
        note: string | null;
        cover_sample_id: string | null;
      }>(`SELECT id, name, note, cover_sample_id FROM face_people WHERE id = $1 LIMIT 1 FOR UPDATE`, [
        personId,
      ]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return { status: 404 as const, error: "Person not found." };
      }

      const nextName = parsed.data.name !== undefined ? parsed.data.name.trim() : existing.name;
      if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
        const dup = await client.query<{ id: string }>(
          `SELECT id FROM face_people WHERE LOWER(TRIM(name)) = LOWER($1) AND id <> $2 LIMIT 1`,
          [nextName, personId]
        );
        if (dup.rows.length > 0) {
          return {
            status: 409 as const,
            error: `A person named "${nextName}" already exists.`,
          };
        }
      }

      let nextCover = existing.cover_sample_id;
      if (parsed.data.coverSampleId) {
        const sRes = await client.query<{ id: string }>(
          `SELECT id FROM face_samples WHERE id = $1 AND person_id = $2 AND status = 'active' LIMIT 1`,
          [parsed.data.coverSampleId, personId]
        );
        if (sRes.rows[0]) {
          nextCover = sRes.rows[0].id;
        }
      }

      const nextNote = parsed.data.note !== undefined ? parsed.data.note : existing.note;

      await client.query(
        `UPDATE face_people
         SET name = $1,
             note = $2,
             cover_sample_id = $3,
             updated_at = NOW()
         WHERE id = $4`,
        [nextName, nextNote, nextCover, personId]
      );

      const syncVersion = await bumpFaceSyncVersion(client);
      return { status: 200 as const, name: nextName, note: nextNote, syncVersion };
    });

    if ("error" in res) {
      return NextResponse.json({ error: res.error }, { status: res.status });
    }

    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: admin.id,
      action: "face_person_updated",
      targetType: "face_person",
      targetId: personId,
      metadata: res,
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    console.error("Update person error:", err);
    return NextResponse.json({ error: "Failed to update person." }, { status: 500 });
  }
}

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id: personId } = await context.params;
  if (!UUID_REGEX.test(personId)) {
    return NextResponse.json({ error: "Invalid person ID." }, { status: 400 });
  }

  const deletedPaths: string[] = [];
  const res = await withTransaction(async (client) => {
    const pRes = await client.query<{ id: string; name: string }>(
      `SELECT id, name FROM face_people WHERE id = $1 LIMIT 1`,
      [personId]
    );
    const person = pRes.rows[0];
    if (!person) return null;

    const samplePathsRes = await client.query<{ image_path: string }>(
      `SELECT image_path FROM face_samples WHERE person_id = $1`,
      [personId]
    );
    for (const row of samplePathsRes.rows) {
      deletedPaths.push(row.image_path);
    }

    await client.query(`DELETE FROM face_sightings WHERE person_id = $1`, [personId]);
    await client.query(`DELETE FROM face_samples WHERE person_id = $1`, [personId]);
    await client.query(`DELETE FROM face_groups WHERE person_id = $1`, [personId]);
    await client.query(`DELETE FROM face_people WHERE id = $1`, [personId]);
    const syncVersion = await bumpFaceSyncVersion(client);
    return { name: person.name, syncVersion };
  });

  if (!res) {
    return NextResponse.json({ error: "Person not found." }, { status: 404 });
  }

  for (const img of deletedPaths) {
    await deleteFaceThumbnail(img);
  }

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "face_person_deleted",
    targetType: "face_person",
    targetId: personId,
    metadata: res,
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true, syncVersion: res.syncVersion });
}
