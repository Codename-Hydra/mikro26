import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { MAX_UPLOAD_IMAGE_BYTES, runFaceInference } from "@/lib/face-infer";
import {
  bumpFaceSyncVersion,
  cosineToConfidence,
  deleteFaceThumbnail,
  dotVec,
  EMBEDDING_DIM,
  normalizeVec,
  recomputePersonModel,
  saveFaceThumbnail,
} from "@/lib/faces";
import {
  buildSnapshotInput,
  classifyEmbeddingAgainstLiveModel,
  evaluateModelAnalytics,
  loadLiveFaceModelState,
  recordModelSnapshot,
} from "@/lib/model-analytics";

export const dynamic = "force-dynamic";

const EnrollFaceSchema = z.object({
  cropBase64: z.string().min(100).max(220_000),
  embedding: z.array(z.number().finite()).length(EMBEDDING_DIM),
  detScore: z.number().finite().min(0).max(1),
  qualityScore: z.number().finite().min(0).max(10_000),
  bboxNorm: z.array(z.number().finite().min(0).max(1)).length(4).optional(),
  passedLiveQualityGate: z.boolean(),
});

const EnrollBodySchema = z.object({
  targetMode: z.enum(["existing", "new"]),
  targetPersonId: z.string().uuid().optional(),
  newPersonName: z.string().trim().min(1).max(80).optional(),
  newPersonNote: z.string().trim().max(160).optional(),
  allowLowQuality: z.boolean().default(false),
  faces: z.array(EnrollFaceSchema).min(1).max(20),
});

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const contentType = (req.headers.get("content-type") || "").toLowerCase();

  // Branch A: Multipart photo upload -> Extract face crops, landmarks, quality & current predictions
  if (contentType.includes("multipart/form-data")) {
    try {
      const formData = await req.formData();
      const imageEntry = formData.get("image");
      if (!(imageEntry instanceof File)) {
        return NextResponse.json({ error: "Missing image file field." }, { status: 400 });
      }
      if (imageEntry.size <= 0 || imageEntry.size > MAX_UPLOAD_IMAGE_BYTES) {
        return NextResponse.json(
          { error: "Image must be non-empty and at most 8 MB." },
          { status: 400 }
        );
      }

      const detThreshRaw = formData.get("detThresh");
      const parsedThresh =
        typeof detThreshRaw === "string" ? Number.parseFloat(detThreshRaw) : 0.45;
      const detThresh = Number.isFinite(parsedThresh)
        ? Math.max(0.2, Math.min(0.9, parsedThresh))
        : 0.45;

      const buffer = Buffer.from(await imageEntry.arrayBuffer());
      const [inferRes, state] = await Promise.all([
        runFaceInference(buffer, { detThresh, maxFaces: 12 }),
        loadLiveFaceModelState(),
      ]);

      const faces = inferRes.faces.map((face) => {
        const cls = classifyEmbeddingAgainstLiveModel({
          embedding: face.embedding,
          bboxNorm: face.bboxNorm,
          state,
        });
        return {
          ...face,
          currentPrediction: {
            verdict: cls.verdict,
            name: cls.topMatch.name,
            fusedScore: cls.topMatch.fusedScore,
            confidence: cls.topMatch.confidence,
          },
        };
      });

      return NextResponse.json({
        imageWidth: inferRes.imageWidth,
        imageHeight: inferRes.imageHeight,
        timingMs: inferRes.timingMs,
        faces,
      });
    } catch (err) {
      console.error("Model train extract error:", err);
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Failed to extract faces from upload." },
        { status: 500 }
      );
    }
  }

  // Branch B: JSON enroll -> Save verified crops, update identity, recompute model, bump sync & snapshot
  const json = await req.json().catch(() => null);
  const parsed = EnrollBodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid training enrollment payload." },
      { status: 400 }
    );
  }

  const data = parsed.data;
  if (data.targetMode === "existing" && !data.targetPersonId) {
    return NextResponse.json(
      { error: "Target person is required when enrolling into an existing identity." },
      { status: 400 }
    );
  }
  if (data.targetMode === "new" && !data.newPersonName) {
    return NextResponse.json(
      { error: "Person name is required when creating a new identity." },
      { status: 400 }
    );
  }

  if (!data.allowLowQuality && data.faces.some((f) => !f.passedLiveQualityGate)) {
    return NextResponse.json(
      {
        error:
          "One or more selected faces failed the live sharpness/pose quality gate. Uncheck them or enable 'Allow low-quality face enrollment' to proceed.",
      },
      { status: 400 }
    );
  }

  const createdFiles: string[] = [];

  try {
    const res = await withTransaction(async (client) => {
      let personId: string;
      let personName: string;
      let existingCentroid: number[] | null = null;
      let existingThreshold = 0.42;

      if (data.targetMode === "new") {
        const cleanName = data.newPersonName!.trim();
        const dupRes = await client.query<{ id: string }>(
          `SELECT id FROM face_people WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1`,
          [cleanName]
        );
        if (dupRes.rows.length > 0) {
          return {
            status: 409 as const,
            error: `A person named "${cleanName}" already exists. Choose Existing Person instead.`,
          };
        }

        const inserted = await client.query<{ id: string; name: string }>(
          `INSERT INTO face_people (name, note, created_by_user_id)
           VALUES ($1, $2, $3)
           RETURNING id, name`,
          [cleanName, data.newPersonNote || null, admin.id]
        );
        personId = inserted.rows[0].id;
        personName = inserted.rows[0].name;
      } else {
        const pRes = await client.query<{
          id: string;
          name: string;
          centroid: number[] | null;
          match_threshold: number;
        }>(
          `SELECT id, name, centroid, match_threshold
           FROM face_people
           WHERE id = $1
           LIMIT 1
           FOR UPDATE`,
          [data.targetPersonId]
        );
        const existing = pRes.rows[0];
        if (!existing) {
          return { status: 404 as const, error: "Target person not found." };
        }
        personId = existing.id;
        personName = existing.name;
        existingCentroid = existing.centroid;
        existingThreshold = existing.match_threshold;
      }

      const sampleIds: string[] = [];
      for (const face of data.faces) {
        const sampleId = crypto.randomUUID();
        const filename = await saveFaceThumbnail(sampleId, face.cropBase64);
        createdFiles.push(filename);

        const normEmb = normalizeVec(face.embedding);
        const preCosine = existingCentroid
          ? Number(dotVec(normEmb, existingCentroid).toFixed(4))
          : null;
        const preConfidence =
          preCosine !== null
            ? cosineToConfidence(preCosine, existingThreshold)
            : 1.0;

        await client.query(
          `INSERT INTO face_samples (
             id, group_id, person_id, status, admin_verified,
             embedding, det_score, match_cosine, match_confidence,
             quality_score, bbox_norm, source, image_path, captured_at
           ) VALUES ($1, NULL, $2, 'active', TRUE, $3, $4, $5, $6, $7, $8, 'admin_upload', $9, NOW())`,
          [
            sampleId,
            personId,
            normEmb,
            face.detScore,
            preCosine,
            preConfidence ?? 1.0,
            face.qualityScore,
            face.bboxNorm ?? null,
            filename,
          ]
        );
        sampleIds.push(sampleId);
      }

      await recomputePersonModel(client, personId);
      const syncVersion = await bumpFaceSyncVersion(client);

      const updatedRes = await client.query<{
        verified_sample_count: number;
        match_threshold: number;
      }>(
        `SELECT verified_sample_count, match_threshold
         FROM face_people
         WHERE id = $1
         LIMIT 1`,
        [personId]
      );
      const updated = updatedRes.rows[0];

      return {
        status: 200 as const,
        personId,
        personName,
        enrolledCount: sampleIds.length,
        sampleIds,
        verifiedSampleCount: updated?.verified_sample_count ?? sampleIds.length,
        matchThreshold: updated?.match_threshold ?? 0.42,
        syncVersion,
      };
    });

    if ("error" in res) {
      for (const fn of createdFiles) {
        await deleteFaceThumbnail(fn);
      }
      return NextResponse.json({ error: res.error }, { status: res.status });
    }

    // Record updated analytics checkpoint & audit log non-fatally after commit.
    try {
      const freshState = await loadLiveFaceModelState();
      const freshAnalytics = evaluateModelAnalytics(freshState);
      await recordModelSnapshot(
        null,
        buildSnapshotInput(freshState, freshAnalytics, "admin_train_upload")
      );
    } catch (snapErr) {
      console.error("Snapshot after train upload failed:", snapErr);
    }

    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: admin.id,
      action: "face_sample_uploaded_train",
      targetType: "face_person",
      targetId: res.personId,
      metadata: {
        personName: res.personName,
        targetMode: data.targetMode,
        enrolledCount: res.enrolledCount,
        sampleIds: res.sampleIds,
        verifiedSampleCount: res.verifiedSampleCount,
        matchThreshold: res.matchThreshold,
        syncVersion: res.syncVersion,
      },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    for (const fn of createdFiles) {
      await deleteFaceThumbnail(fn);
    }
    console.error("Model train enroll error:", err);
    return NextResponse.json(
      { error: "Failed to enroll uploaded training faces." },
      { status: 500 }
    );
  }
}
