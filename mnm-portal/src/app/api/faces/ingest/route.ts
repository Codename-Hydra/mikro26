import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getFaceIngestToken } from "@/lib/config";
import { timingSafeEqualString } from "@/lib/crypto";
import { withTransaction } from "@/lib/db";
import {
  deleteFaceThumbnail,
  EMBEDDING_DIM,
  normalizeVec,
  recomputeGroupModel,
  recomputePersonModel,
  saveFaceThumbnail,
  touchJetsonFaceHeartbeat,
} from "@/lib/faces";

const MAX_SAMPLES_PER_GROUP = 25;
const MAX_SAMPLES_PER_PERSON = 40;

const SampleSchema = z.object({
  id: z.string().uuid().optional(),
  embedding: z.array(z.number().finite()).length(EMBEDDING_DIM),
  detScore: z.number().finite().min(0).max(1),
  matchCosine: z.number().finite().min(-1).max(1).nullable().optional(),
  matchConfidence: z.number().finite().min(0).max(1).nullable().optional(),
  qualityScore: z.number().finite().min(0).max(10_000),
  bboxNorm: z.array(z.number().finite().min(0).max(1)).length(4).optional(),
  imageBase64: z.string().min(100).max(220_000),
  capturedAt: z.string().datetime({ offset: true }).optional(),
});

const SightingEventSchema = z.object({
  kind: z.literal("sighting_upsert"),
  personId: z.string().uuid().nullable().optional(),
  groupId: z.string().uuid().nullable().optional(),
  firstSeenAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }),
  frameCount: z.number().int().min(1).max(100_000),
  detScoreAvg: z.number().finite().min(0).max(1),
  detScorePeak: z.number().finite().min(0).max(1),
  matchCosineAvg: z.number().finite().min(-1).max(1).nullable().optional(),
  matchConfidenceAvg: z.number().finite().min(0).max(1).nullable().optional(),
  matchConfidencePeak: z.number().finite().min(0).max(1).nullable().optional(),
  sample: SampleSchema.optional(),
});

const BodySchema = z.object({
  events: z.array(SightingEventSchema).min(1).max(50),
});

interface GroupLookupRow {
  id: string;
  status: "unidentified" | "identified" | "dismissed";
  person_id: string | null;
}

interface SightingLookupRow {
  id: string;
  frame_count: number;
  det_score_avg: number;
  det_score_peak: number;
  match_cosine_avg: number | null;
  match_confidence_avg: number | null;
  match_confidence_peak: number | null;
}

interface ActiveSampleRow {
  id: string;
  admin_verified: boolean;
  quality_score: number;
  image_path: string;
}

export async function POST(req: Request) {
  let expectedToken: string;
  try {
    expectedToken = getFaceIngestToken();
  } catch (err) {
    console.error("Face ingest misconfigured:", err);
    return NextResponse.json({ error: "Face ingest unavailable." }, { status: 500 });
  }

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (!token || !timingSafeEqualString(token, expectedToken)) {
    return NextResponse.json({ error: "Unauthorized face telemetry source." }, { status: 401 });
  }

  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid face telemetry payload." }, { status: 400 });
  }

  const createdFiles: string[] = [];
  const filesToDeleteAfterCommit: string[] = [];

  try {
    const summary = await withTransaction(async (client) => {
      await touchJetsonFaceHeartbeat(client);

      let insertedSamples = 0;
      let upsertedSightings = 0;
      const touchedGroups = new Set<string>();
      const touchedPeople = new Set<string>();

      for (const ev of parsed.data.events) {
        let resolvedPersonId: string | null = ev.personId ?? null;
        let resolvedGroupId: string | null = ev.groupId ?? null;

        if (resolvedPersonId) {
          const pCheck = await client.query<{ id: string }>(
            `SELECT id FROM face_people WHERE id = $1 LIMIT 1`,
            [resolvedPersonId]
          );
          if (pCheck.rows.length === 0) {
            resolvedPersonId = null;
          }
        }

        if (!resolvedPersonId && resolvedGroupId) {
          const gCheck = await client.query<GroupLookupRow>(
            `SELECT id, status, person_id FROM face_groups WHERE id = $1 LIMIT 1`,
            [resolvedGroupId]
          );
          const existingGroup = gCheck.rows[0];
          if (existingGroup) {
            if (existingGroup.person_id) {
              resolvedPersonId = existingGroup.person_id;
            } else if (existingGroup.status === "dismissed") {
              // Revive dismissed group if it appears again on camera cleanly as new or active?
              // Prefer assigning to a fresh group so dismissed clutter stays archived.
              resolvedGroupId = crypto.randomUUID();
            }
          }
        }

        if (!resolvedPersonId && !resolvedGroupId) {
          resolvedGroupId = crypto.randomUUID();
        }

        const firstSeen = new Date(ev.firstSeenAt);
        const lastSeen = new Date(ev.lastSeenAt);
        const safeFirstSeen = Number.isNaN(firstSeen.getTime()) ? new Date() : firstSeen;
        const safeLastSeen = Number.isNaN(lastSeen.getTime()) ? safeFirstSeen : lastSeen;

        if (!resolvedPersonId && resolvedGroupId) {
          await client.query(
            `INSERT INTO face_groups (id, status, first_seen_at, last_seen_at)
             VALUES ($1, 'unidentified', $2, $3)
             ON CONFLICT (id) DO UPDATE
               SET first_seen_at = LEAST(face_groups.first_seen_at, EXCLUDED.first_seen_at),
                   last_seen_at = GREATEST(face_groups.last_seen_at, EXCLUDED.last_seen_at)`,
            [resolvedGroupId, safeFirstSeen.toISOString(), safeLastSeen.toISOString()]
          );
          touchedGroups.add(resolvedGroupId);
        }

        let newSampleId: string | null = null;
        if (ev.sample) {
          const cap = resolvedPersonId ? MAX_SAMPLES_PER_PERSON : MAX_SAMPLES_PER_GROUP;
          const existingSamplesRes = await client.query<ActiveSampleRow>(
            resolvedPersonId
              ? `SELECT id, admin_verified, quality_score, image_path
                 FROM face_samples
                 WHERE person_id = $1 AND status = 'active'
                 ORDER BY admin_verified ASC, quality_score ASC, captured_at ASC`
              : `SELECT id, admin_verified, quality_score, image_path
                 FROM face_samples
                 WHERE group_id = $1 AND status = 'active'
                 ORDER BY admin_verified ASC, quality_score ASC, captured_at ASC`,
            [resolvedPersonId ?? resolvedGroupId]
          );

          let allowInsert = existingSamplesRes.rows.length < cap;
          if (!allowInsert) {
            const weakestUnverified = existingSamplesRes.rows.find((s) => !s.admin_verified);
            if (weakestUnverified && ev.sample.qualityScore > weakestUnverified.quality_score) {
              await client.query(`UPDATE face_samples SET status = 'removed' WHERE id = $1`, [
                weakestUnverified.id,
              ]);
              filesToDeleteAfterCommit.push(weakestUnverified.image_path);
              allowInsert = true;
            }
          }

          if (allowInsert) {
            const candidateId = ev.sample.id ?? crypto.randomUUID();
            const dupCheck = await client.query<{ id: string }>(
              `SELECT id FROM face_samples WHERE id = $1 LIMIT 1`,
              [candidateId]
            );
            const finalSampleId = dupCheck.rows.length > 0 ? crypto.randomUUID() : candidateId;
            const imageFilename = await saveFaceThumbnail(finalSampleId, ev.sample.imageBase64);
            createdFiles.push(imageFilename);

            const normalizedEmb = normalizeVec(ev.sample.embedding);
            const capturedAt = ev.sample.capturedAt ? new Date(ev.sample.capturedAt) : safeLastSeen;

            await client.query(
              `INSERT INTO face_samples (
                 id, group_id, person_id, status, admin_verified,
                 embedding, det_score, match_cosine, match_confidence,
                 quality_score, bbox_norm, image_path, captured_at
               ) VALUES ($1, $2, $3, 'active', FALSE, $4, $5, $6, $7, $8, $9, $10, $11)`,
              [
                finalSampleId,
                resolvedPersonId ? null : resolvedGroupId,
                resolvedPersonId,
                normalizedEmb,
                ev.sample.detScore,
                ev.sample.matchCosine ?? null,
                ev.sample.matchConfidence ?? null,
                ev.sample.qualityScore,
                ev.sample.bboxNorm ?? null,
                imageFilename,
                (Number.isNaN(capturedAt.getTime()) ? safeLastSeen : capturedAt).toISOString(),
              ]
            );
            newSampleId = finalSampleId;
            insertedSamples += 1;

            if (resolvedPersonId) touchedPeople.add(resolvedPersonId);
            else if (resolvedGroupId) touchedGroups.add(resolvedGroupId);
          }
        }

        // Upsert sighting within a 65s continuity window.
        const mergeCutoffIso = new Date(safeFirstSeen.getTime() - 65_000).toISOString();
        const existingSightingRes = await client.query<SightingLookupRow>(
          resolvedPersonId
            ? `SELECT id::text, frame_count, det_score_avg, det_score_peak,
                      match_cosine_avg, match_confidence_avg, match_confidence_peak
               FROM face_sightings
               WHERE person_id = $1 AND last_seen_at >= $2
               ORDER BY last_seen_at DESC
               LIMIT 1
               FOR UPDATE`
            : `SELECT id::text, frame_count, det_score_avg, det_score_peak,
                      match_cosine_avg, match_confidence_avg, match_confidence_peak
               FROM face_sightings
               WHERE person_id IS NULL AND group_id = $1 AND last_seen_at >= $2
               ORDER BY last_seen_at DESC
               LIMIT 1
               FOR UPDATE`,
          [resolvedPersonId ?? resolvedGroupId, mergeCutoffIso]
        );

        const existingSighting = existingSightingRes.rows[0];
        if (existingSighting) {
          const prevFrames = existingSighting.frame_count;
          const totalFrames = prevFrames + ev.frameCount;
          const detAvg =
            (existingSighting.det_score_avg * prevFrames + ev.detScoreAvg * ev.frameCount) /
            totalFrames;
          const detPeak = Math.max(existingSighting.det_score_peak, ev.detScorePeak);

          const cosineAvg =
            ev.matchCosineAvg !== null && ev.matchCosineAvg !== undefined
              ? existingSighting.match_cosine_avg !== null
                ? (existingSighting.match_cosine_avg * prevFrames +
                    ev.matchCosineAvg * ev.frameCount) /
                  totalFrames
                : ev.matchCosineAvg
              : existingSighting.match_cosine_avg;

          const confAvg =
            ev.matchConfidenceAvg !== null && ev.matchConfidenceAvg !== undefined
              ? existingSighting.match_confidence_avg !== null
                ? (existingSighting.match_confidence_avg * prevFrames +
                    ev.matchConfidenceAvg * ev.frameCount) /
                  totalFrames
                : ev.matchConfidenceAvg
              : existingSighting.match_confidence_avg;

          const confPeak =
            ev.matchConfidencePeak !== null && ev.matchConfidencePeak !== undefined
              ? existingSighting.match_confidence_peak !== null
                ? Math.max(existingSighting.match_confidence_peak, ev.matchConfidencePeak)
                : ev.matchConfidencePeak
              : existingSighting.match_confidence_peak;

          await client.query(
            `UPDATE face_sightings
             SET first_seen_at = LEAST(first_seen_at, $1),
                 last_seen_at = GREATEST(last_seen_at, $2),
                 frame_count = $3,
                 det_score_avg = $4,
                 det_score_peak = $5,
                 match_cosine_avg = $6,
                 match_confidence_avg = $7,
                 match_confidence_peak = $8,
                 sample_id = COALESCE(sample_id, $9)
             WHERE id = $10`,
            [
              safeFirstSeen.toISOString(),
              safeLastSeen.toISOString(),
              totalFrames,
              detAvg,
              detPeak,
              cosineAvg,
              confAvg,
              confPeak,
              newSampleId,
              existingSighting.id,
            ]
          );
        } else {
          await client.query(
            `INSERT INTO face_sightings (
               person_id, group_id, sample_id, first_seen_at, last_seen_at,
               frame_count, det_score_avg, det_score_peak,
               match_cosine_avg, match_confidence_avg, match_confidence_peak
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              resolvedPersonId,
              resolvedGroupId,
              newSampleId,
              safeFirstSeen.toISOString(),
              safeLastSeen.toISOString(),
              ev.frameCount,
              ev.detScoreAvg,
              ev.detScorePeak,
              ev.matchCosineAvg ?? null,
              ev.matchConfidenceAvg ?? null,
              ev.matchConfidencePeak ?? null,
            ]
          );
        }
        upsertedSightings += 1;
      }

      for (const gid of touchedGroups) {
        await recomputeGroupModel(client, gid);
      }
      for (const pid of touchedPeople) {
        await recomputePersonModel(client, pid);
      }

      return { insertedSamples, upsertedSightings };
    });

    for (const oldFile of filesToDeleteAfterCommit) {
      await deleteFaceThumbnail(oldFile);
    }

    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    for (const f of createdFiles) {
      await deleteFaceThumbnail(f);
    }
    console.error("Face ingest error:", err);
    return NextResponse.json({ error: "Failed to persist face telemetry." }, { status: 500 });
  }
}
