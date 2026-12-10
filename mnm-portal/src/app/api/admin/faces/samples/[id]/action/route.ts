import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import {
  bumpFaceSyncVersion,
  cosineToConfidence,
  deleteFaceThumbnail,
  dotVec,
  recomputeGroupModel,
  recomputePersonModel,
  UUID_REGEX,
} from "@/lib/faces";

const BodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("verify") }),
  z.object({ action: z.literal("unverify") }),
  z.object({ action: z.literal("split") }),
  z.object({ action: z.literal("discard") }),
  z.object({ action: z.literal("remove") }),
  z.object({ action: z.literal("move"), targetPersonId: z.string().uuid() }),
]);

interface SampleRow {
  id: string;
  group_id: string | null;
  person_id: string | null;
  status: string;
  admin_verified: boolean;
  embedding: number[];
  bbox_norm: number[] | null;
  image_path: string;
  captured_at: Date;
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id: sampleId } = await context.params;
  if (!UUID_REGEX.test(sampleId)) {
    return NextResponse.json({ error: "Invalid sample ID." }, { status: 400 });
  }

  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid sample curation action." }, { status: 400 });
  }

  let imagePathToDelete: string | null = null;

  try {
    const result = await withTransaction(async (client) => {
      const sampleRes = await client.query<SampleRow>(
        `SELECT id, group_id, person_id, status, admin_verified, embedding, bbox_norm, image_path, captured_at
         FROM face_samples
         WHERE id = $1
         LIMIT 1
         FOR UPDATE`,
        [sampleId]
      );
      const sample = sampleRes.rows[0];
      if (!sample || sample.status !== "active") {
        return { status: 404 as const, error: "Active face sample not found." };
      }

      const oldGroupId = sample.group_id;
      const oldPersonId = sample.person_id;

      if (parsed.data.action === "verify" || parsed.data.action === "unverify") {
        if (!oldPersonId) {
          return {
            status: 400 as const,
            error: "Only face samples assigned to a named person can be verified.",
          };
        }

        const wantVerified = parsed.data.action === "verify";
        if (wantVerified) {
          await client.query(
            `DELETE FROM face_negative_examples
             WHERE target_person_id = $1 AND sample_id = $2`,
            [oldPersonId, sample.id]
          );
        }

        const changed = sample.admin_verified !== wantVerified;
        let syncVersion: number;
        if (changed) {
          await client.query(
            `UPDATE face_samples
             SET admin_verified = $1
             WHERE id = $2`,
            [wantVerified, sample.id]
          );
          await recomputePersonModel(client, oldPersonId);
          syncVersion = await bumpFaceSyncVersion(client);
        } else {
          const verRes = await client.query<{ version: string }>(
            `SELECT version::text FROM face_sync_meta WHERE id = 1 LIMIT 1`
          );
          syncVersion = Number(verRes.rows[0]?.version ?? 1);
        }

        const personRes = await client.query<{
          name: string;
          verified_sample_count: number;
          match_threshold: number;
        }>(
          `SELECT name, verified_sample_count, match_threshold
           FROM face_people
           WHERE id = $1
           LIMIT 1`,
          [oldPersonId]
        );
        const pRow = personRes.rows[0];

        if (parsed.data.action === "verify") {
          return {
            status: 200 as const,
            action: "verify" as const,
            personId: oldPersonId,
            personName: pRow?.name ?? "Person",
            verifiedSampleCount: pRow?.verified_sample_count ?? 0,
            matchThreshold: pRow?.match_threshold ?? 0.42,
            alreadyVerified: !changed,
            syncVersion,
          };
        }

        return {
          status: 200 as const,
          action: "unverify" as const,
          personId: oldPersonId,
          personName: pRow?.name ?? "Person",
          verifiedSampleCount: pRow?.verified_sample_count ?? 0,
          matchThreshold: pRow?.match_threshold ?? 0.42,
          syncVersion,
        };
      }

      if (parsed.data.action === "split") {
        // Teach hard-negative against whichever identity this face didn't belong to.
        if (oldPersonId || oldGroupId) {
          await client.query(
            `INSERT INTO face_negative_examples (
               target_person_id, target_group_id, sample_id, embedding, created_by_user_id
             ) VALUES ($1, $2, $3, $4, $5)`,
            [
              oldPersonId,
              oldPersonId ? null : oldGroupId,
              sample.id,
              sample.embedding,
              admin.id,
            ]
          );
        }

        const newGroupId = crypto.randomUUID();
        const capIso = sample.captured_at.toISOString();
        await client.query(
          `INSERT INTO face_groups (
             id, status, cover_sample_id, centroid, sample_count, first_seen_at, last_seen_at
           ) VALUES ($1, 'unidentified', $2, $3, 1, $4, $4)`,
          [newGroupId, sample.id, sample.embedding, capIso]
        );

        await client.query(
          `UPDATE face_samples
           SET group_id = $1,
               person_id = NULL,
               admin_verified = FALSE,
               match_cosine = NULL,
               match_confidence = NULL
           WHERE id = $2`,
          [newGroupId, sample.id]
        );

        await client.query(
          `UPDATE face_sightings
           SET person_id = NULL,
               group_id = $1
           WHERE sample_id = $2`,
          [newGroupId, sample.id]
        );

        if (oldGroupId) await recomputeGroupModel(client, oldGroupId);
        if (oldPersonId) await recomputePersonModel(client, oldPersonId);
        await recomputeGroupModel(client, newGroupId);
        const syncVersion = await bumpFaceSyncVersion(client);

        return { status: 200 as const, action: "split", newGroupId, syncVersion };
      }

      if (parsed.data.action === "move") {
        const targetId = parsed.data.targetPersonId;
        const targetRes = await client.query<{
          id: string;
          name: string;
          centroid: number[] | null;
          match_threshold: number;
        }>(
          `SELECT id, name, centroid, match_threshold
           FROM face_people
           WHERE id = $1
           LIMIT 1`,
          [targetId]
        );
        const target = targetRes.rows[0];
        if (!target) {
          return { status: 404 as const, error: "Target person not found." };
        }

        if ((oldPersonId && oldPersonId !== targetId) || (!oldPersonId && oldGroupId)) {
          await client.query(
            `INSERT INTO face_negative_examples (
               target_person_id, target_group_id, sample_id, embedding, created_by_user_id
             ) VALUES ($1, $2, $3, $4, $5)`,
            [
              oldPersonId && oldPersonId !== targetId ? oldPersonId : null,
              !oldPersonId ? oldGroupId : null,
              sample.id,
              sample.embedding,
              admin.id,
            ]
          );
        }

        const sim = target.centroid ? dotVec(sample.embedding, target.centroid) : null;
        const conf = sim !== null ? cosineToConfidence(sim, target.match_threshold) : 1.0;

        await client.query(
          `UPDATE face_samples
           SET person_id = $1,
               group_id = NULL,
               admin_verified = TRUE,
               match_cosine = $2,
               match_confidence = $3
           WHERE id = $4`,
          [targetId, sim, conf ?? 1.0, sample.id]
        );

        await client.query(
          `UPDATE face_sightings
           SET person_id = $1
           WHERE sample_id = $2`,
          [targetId, sample.id]
        );

        await client.query(
          `DELETE FROM face_negative_examples
           WHERE target_person_id = $1 AND sample_id = $2`,
          [targetId, sample.id]
        );

        if (oldGroupId) await recomputeGroupModel(client, oldGroupId);
        if (oldPersonId && oldPersonId !== targetId) await recomputePersonModel(client, oldPersonId);
        await recomputePersonModel(client, targetId);
        const syncVersion = await bumpFaceSyncVersion(client);

        return {
          status: 200 as const,
          action: "move",
          targetPersonId: targetId,
          targetName: target.name,
          syncVersion,
        };
      }

      if (parsed.data.action === "remove") {
        // Delete crop neutrally without teaching negative/false-positive or bumping model sync.
        await client.query(
          `UPDATE face_samples
           SET status = 'removed'
           WHERE id = $1`,
          [sample.id]
        );

        await client.query(
          `UPDATE face_sightings
           SET sample_id = NULL
           WHERE sample_id = $1`,
          [sample.id]
        );

        if (oldGroupId) {
          const [remRes, grpRes] = await Promise.all([
            client.query<{ id: string }>(
              `SELECT id
               FROM face_samples
               WHERE group_id = $1 AND status = 'active'
               ORDER BY quality_score DESC, captured_at DESC`,
              [oldGroupId]
            ),
            client.query<{ cover_sample_id: string | null }>(
              `SELECT cover_sample_id FROM face_groups WHERE id = $1 LIMIT 1`,
              [oldGroupId]
            ),
          ]);
          const remaining = remRes.rows;
          if (remaining.length === 0) {
            await client.query(
              `UPDATE face_groups
               SET status = 'dismissed',
                   sample_count = 0,
                   cover_sample_id = NULL
               WHERE id = $1`,
              [oldGroupId]
            );
          } else {
            const currentCover = grpRes.rows[0]?.cover_sample_id ?? null;
            const nextCover =
              !currentCover || currentCover === sample.id ? remaining[0].id : currentCover;
            await client.query(
              `UPDATE face_groups
               SET sample_count = $1,
                   cover_sample_id = $2
               WHERE id = $3`,
              [remaining.length, nextCover, oldGroupId]
            );
          }
        }

        if (oldPersonId) {
          const [remRes, pRes] = await Promise.all([
            client.query<{ id: string; admin_verified: boolean }>(
              `SELECT id, admin_verified
               FROM face_samples
               WHERE person_id = $1 AND status = 'active'
               ORDER BY admin_verified DESC, quality_score DESC, captured_at DESC`,
              [oldPersonId]
            ),
            client.query<{ cover_sample_id: string | null }>(
              `SELECT cover_sample_id FROM face_people WHERE id = $1 LIMIT 1`,
              [oldPersonId]
            ),
          ]);
          const remaining = remRes.rows;
          const remainingVerifiedCount = remaining.filter((r) => r.admin_verified).length;
          const currentCover = pRes.rows[0]?.cover_sample_id ?? null;
          const nextCover =
            !currentCover || currentCover === sample.id ? (remaining[0]?.id ?? null) : currentCover;
          await client.query(
            `UPDATE face_people
             SET cover_sample_id = $1,
                 verified_sample_count = $2
             WHERE id = $3`,
            [nextCover, remainingVerifiedCount, oldPersonId]
          );
        }

        const verRes = await client.query<{ version: string }>(
          `SELECT version::text FROM face_sync_meta WHERE id = 1 LIMIT 1`
        );
        const syncVersion = Number(verRes.rows[0]?.version ?? 1);
        imagePathToDelete = sample.image_path;

        return { status: 200 as const, action: "remove" as const, syncVersion };
      }

      // action === "discard"
      await client.query(
        `UPDATE face_samples
         SET status = 'false_positive'
         WHERE id = $1`,
        [sample.id]
      );

      await client.query(
        `INSERT INTO face_false_positives (sample_id, embedding, bbox_norm, created_by_user_id)
         VALUES ($1, $2, $3, $4)`,
        [sample.id, sample.embedding, sample.bbox_norm, admin.id]
      );

      await client.query(
        `UPDATE face_sightings
         SET sample_id = NULL
         WHERE sample_id = $1`,
        [sample.id]
      );

      if (oldGroupId) await recomputeGroupModel(client, oldGroupId);
      if (oldPersonId) await recomputePersonModel(client, oldPersonId);
      const syncVersion = await bumpFaceSyncVersion(client);

      return { status: 200 as const, action: "discard", syncVersion };
    });

    if ("error" in result) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    if (imagePathToDelete) {
      await deleteFaceThumbnail(imagePathToDelete);
    }

    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: admin.id,
      action: `face_sample_${result.action}`,
      targetType: "face_sample",
      targetId: sampleId,
      metadata: result,
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error("Sample curation action error:", err);
    return NextResponse.json({ error: "Failed to process face sample action." }, { status: 500 });
  }
}
