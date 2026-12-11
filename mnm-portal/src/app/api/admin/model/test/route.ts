import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { MAX_UPLOAD_IMAGE_BYTES, runFaceInference } from "@/lib/face-infer";
import {
  computeEmbeddingBins64,
  EMBEDDING_DIM,
  normalizeVec,
} from "@/lib/faces";
import {
  classifyEmbeddingAgainstLiveModel,
  computePca2D,
  loadLiveFaceModelState,
} from "@/lib/model-analytics";

export const dynamic = "force-dynamic";

function computeVectorStats(vec: readonly number[]): {
  min: number;
  max: number;
  mean: number;
  std: number;
  norm: number;
} {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    normSq += v * v;
  }
  const mean = sum / vec.length;
  let varSum = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const d = vec[i] - mean;
    varSum += d * d;
  }
  return {
    min,
    max,
    mean,
    std: Math.sqrt(varSum / vec.length),
    norm: Math.sqrt(normSq),
  };
}

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const contentType = (req.headers.get("content-type") || "").toLowerCase();

  if (contentType.includes("application/json")) {
    const t0 = performance.now();
    try {
      const body = (await req.json().catch(() => null)) as
        | unknown[]
        | {
            embedding?: unknown;
            sourceLabel?: unknown;
            model?: unknown;
            capturedAt?: unknown;
            biometricScore?: unknown;
            grade?: unknown;
          }
        | null;

      if (!body || (typeof body !== "object" && !Array.isArray(body))) {
        return NextResponse.json(
          { error: "Invalid JSON embedding payload." },
          { status: 400 }
        );
      }

      const rawCandidate = Array.isArray(body) ? body : body.embedding;
      if (!Array.isArray(rawCandidate)) {
        return NextResponse.json(
          { error: "Payload must be a 512-element float array or { embedding: [...] }." },
          { status: 400 }
        );
      }

      if (rawCandidate.length !== EMBEDDING_DIM) {
        return NextResponse.json(
          {
            error: `Embedding must contain exactly ${EMBEDDING_DIM} finite numbers (received ${rawCandidate.length}).`,
          },
          { status: 400 }
        );
      }

      const rawVec: number[] = [];
      let rawNormSq = 0;
      for (let i = 0; i < rawCandidate.length; i += 1) {
        const val = rawCandidate[i];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          return NextResponse.json(
            { error: `Invalid non-finite value at embedding index ${i}.` },
            { status: 400 }
          );
        }
        rawVec.push(val);
        rawNormSq += val * val;
      }

      const rawNorm = Math.sqrt(rawNormSq);
      if (rawNorm <= 1e-6) {
        return NextResponse.json(
          { error: "Embedding vector cannot be all zeros." },
          { status: 400 }
        );
      }

      const normalized = normalizeVec(rawVec);
      const { min, max, mean, std, norm: unitNorm } = computeVectorStats(normalized);
      const bins64 = computeEmbeddingBins64(normalized);

      const state = await loadLiveFaceModelState();
      const pcaBasis = computePca2D(state.activeSamples.map((s) => s.embedding));
      const classification = classifyEmbeddingAgainstLiveModel({
        embedding: normalized,
        bboxNorm: null,
        state,
      });
      const pcaPoint = pcaBasis.project(normalized);

      const metaObj = Array.isArray(body) ? null : body;
      const sourceLabel =
        metaObj && typeof metaObj.sourceLabel === "string" && metaObj.sourceLabel.trim()
          ? metaObj.sourceLabel.trim().slice(0, 120)
          : "512-D ArcFace Embedding";
      const model =
        metaObj && typeof metaObj.model === "string" ? metaObj.model : null;
      const capturedAt =
        metaObj && typeof metaObj.capturedAt === "string" ? metaObj.capturedAt : null;
      const biometricScore =
        metaObj &&
        typeof metaObj.biometricScore === "number" &&
        Number.isFinite(metaObj.biometricScore)
          ? metaObj.biometricScore
          : null;
      const grade =
        metaObj && typeof metaObj.grade === "string" ? metaObj.grade : null;

      return NextResponse.json({
        inputMode: "embedding" as const,
        syncVersion: state.syncVersion,
        imageWidth: 0,
        imageHeight: 0,
        timingMs: {
          decode: 0,
          detect: 0,
          alignEmbed: 0,
          total: Number((performance.now() - t0).toFixed(1)),
        },
        detThresh: 0,
        faces: [
          {
            index: 0,
            inputMode: "embedding" as const,
            sourceLabel,
            embeddingMeta: {
              model,
              capturedAt,
              biometricScore,
              grade,
              rawNorm: Number(rawNorm.toFixed(6)),
            },
            detScore: 0,
            bboxPx: [0, 0, 0, 0] as [number, number, number, number],
            bboxNorm: [0, 0, 0, 0] as [number, number, number, number],
            landmarksPx: [],
            landmarksNorm: [],
            faceWidthPx: 0,
            faceHeightPx: 0,
            eyeDistRatio: 0,
            poseOk: true,
            laplacianVar: 0,
            qualityScore: biometricScore ?? 0,
            passedLiveDetGate: true,
            passedLiveQualityGate: true,
            qualityIssues: [],
            cropBase64: "",
            alignedBase64: "",
            embedding: normalized,
            embeddingStats: {
              min: Number(min.toFixed(5)),
              max: Number(max.toFixed(5)),
              mean: Number(mean.toFixed(5)),
              std: Number(std.toFixed(5)),
              norm: Number(unitNorm.toFixed(6)),
              bins64,
            },
            pcaPoint,
            classification,
          },
        ],
      });
    } catch (err) {
      console.error("Embedding test classification error:", err);
      return NextResponse.json(
        {
          error:
            err instanceof Error
              ? err.message
              : "Failed to classify 512-D embedding.",
        },
        { status: 500 }
      );
    }
  }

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

    const pcaBasis = computePca2D(state.activeSamples.map((s) => s.embedding));

    const testedFaces = inferRes.faces.map((face) => {
      const classification = classifyEmbeddingAgainstLiveModel({
        embedding: face.embedding,
        bboxNorm: face.bboxNorm,
        state,
      });
      const pcaPoint = pcaBasis.project(face.embedding);
      return {
        ...face,
        inputMode: "image" as const,
        pcaPoint,
        classification,
      };
    });

    return NextResponse.json({
      inputMode: "image" as const,
      syncVersion: state.syncVersion,
      imageWidth: inferRes.imageWidth,
      imageHeight: inferRes.imageHeight,
      timingMs: inferRes.timingMs,
      detThresh,
      faces: testedFaces,
    });
  } catch (err) {
    console.error("Model test inference error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to run face recognition test." },
      { status: 500 }
    );
  }
}
