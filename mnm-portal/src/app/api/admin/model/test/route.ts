import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { MAX_UPLOAD_IMAGE_BYTES, runFaceInference } from "@/lib/face-infer";
import {
  classifyEmbeddingAgainstLiveModel,
  computePca2D,
  loadLiveFaceModelState,
} from "@/lib/model-analytics";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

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
        pcaPoint,
        classification,
      };
    });

    return NextResponse.json({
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
