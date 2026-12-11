import { getFaceIngestToken, getJetsonFaceApiUrl } from "./config";
import { query } from "./db";
import { isValidPrivateJetsonUrl } from "./faces";

export const MAX_UPLOAD_IMAGE_BYTES = 8 * 1024 * 1024;
const MIN_UPLOAD_IMAGE_BYTES = 100;
const HEALTH_TIMEOUT_MS = 2_500;
const INSPECT_TIMEOUT_MS = 4_000;
const INFER_TIMEOUT_MS = 20_000;

export interface InferredFace {
  index: number;
  detScore: number;
  bboxPx: [number, number, number, number];
  bboxNorm: [number, number, number, number];
  landmarksPx: Array<[number, number]>;
  landmarksNorm: Array<[number, number]>;
  faceWidthPx: number;
  faceHeightPx: number;
  eyeDistRatio: number;
  poseOk: boolean;
  laplacianVar: number;
  qualityScore: number;
  passedLiveDetGate: boolean;
  passedLiveQualityGate: boolean;
  qualityIssues: string[];
  cropBase64: string;
  alignedBase64: string;
  embedding: number[];
  embeddingStats: {
    min: number;
    max: number;
    mean: number;
    std: number;
    norm: number;
    bins64: number[];
  };
}

export interface FaceInferenceResult {
  ok: true;
  imageWidth: number;
  imageHeight: number;
  timingMs: {
    decode: number;
    detect: number;
    alignEmbed: number;
    total: number;
  };
  providers?: {
    detector: string;
    embedder: string;
  };
  faces: InferredFace[];
}

export interface OnnxLayerInfo {
  index: number;
  name: string;
  opType: string;
  stage: string;
  weightShape: number[] | null;
  paramCount: number;
  summary: string;
}

export interface OnnxTensorDescriptor {
  name: string;
  shape: string[];
  type: string;
}

export interface OnnxModelSpec {
  id: string;
  filename: string;
  displayName: string;
  role: string;
  fileSizeBytes: number;
  irVersion: number;
  opsetVersion: number;
  nodeCount: number;
  initializerCount: number;
  parameterCount: number;
  opCounts: Record<string, number>;
  paramByOp: Record<string, number>;
  executionProvider?: string;
  inputs: OnnxTensorDescriptor[];
  outputs: OnnxTensorDescriptor[];
  layers: OnnxLayerInfo[];
}

export interface OnnxInspectResult {
  ok: boolean;
  liveInspected: boolean;
  source?: "jetson_live" | "jetson_cached" | "fallback";
  models: OnnxModelSpec[];
}

export interface JetsonInferStatus {
  available: boolean;
  url: string | null;
  detectorProvider: string | null;
  embedderProvider: string | null;
}

const globalForInfer = globalThis as unknown as {
  __mnmJetsonInspectCache?: { fetchedAt: number; payload: OnnxInspectResult };
};

export function isSupportedImageMagic(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  // WebP (RIFF....WEBP)
  if (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return true;
  }
  return false;
}

export async function resolveJetsonInferUrl(): Promise<string | null> {
  try {
    const res = await query<{ jetson_infer_url: string | null }>(
      `SELECT jetson_infer_url FROM face_sync_meta WHERE id = 1 LIMIT 1`
    );
    const dbUrl = res.rows[0]?.jetson_infer_url?.trim() || null;
    if (dbUrl && isValidPrivateJetsonUrl(dbUrl)) {
      return dbUrl;
    }
  } catch (err) {
    console.error("Failed reading jetson_infer_url:", err);
  }
  const envUrl = getJetsonFaceApiUrl();
  if (envUrl && isValidPrivateJetsonUrl(envUrl)) {
    return envUrl;
  }
  return null;
}

export async function getJetsonInferStatus(): Promise<JetsonInferStatus> {
  const url = await resolveJetsonInferUrl();
  if (!url) {
    return {
      available: false,
      url: null,
      detectorProvider: null,
      embedderProvider: null,
    };
  }

  let token: string;
  try {
    token = getFaceIngestToken();
  } catch {
    return {
      available: false,
      url,
      detectorProvider: null,
      embedderProvider: null,
    };
  }

  try {
    const res = await fetch(`${url}/health`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!res.ok) {
      return {
        available: false,
        url,
        detectorProvider: null,
        embedderProvider: null,
      };
    }
    const json = (await res.json()) as {
      ok?: boolean;
      detectorProvider?: string;
      embedderProvider?: string;
    };
    return {
      available: Boolean(json.ok),
      url,
      detectorProvider: json.detectorProvider ?? null,
      embedderProvider: json.embedderProvider ?? null,
    };
  } catch {
    return {
      available: false,
      url,
      detectorProvider: null,
      embedderProvider: null,
    };
  }
}

export async function runFaceInference(
  imageBuffer: Buffer,
  options?: { detThresh?: number; maxFaces?: number }
): Promise<FaceInferenceResult> {
  if (
    imageBuffer.length < MIN_UPLOAD_IMAGE_BYTES ||
    imageBuffer.length > MAX_UPLOAD_IMAGE_BYTES
  ) {
    throw new Error("Uploaded image must be between 100 bytes and 8 MB.");
  }
  if (!isSupportedImageMagic(imageBuffer)) {
    throw new Error("Unsupported image format. Please upload JPEG, PNG, or WebP.");
  }

  const url = await resolveJetsonInferUrl();
  if (!url) {
    throw new Error(
      "Jetson Orin face inference API is not registered yet. Wait for the Jetson 15s sync heartbeat or check jetson-face-recog.service."
    );
  }

  const token = getFaceIngestToken();
  const detThresh = Math.max(0.2, Math.min(0.9, options?.detThresh ?? 0.45));
  const maxFaces = Math.max(1, Math.min(20, options?.maxFaces ?? 12));

  const qs = new URLSearchParams({
    det_thresh: detThresh.toFixed(2),
    max_faces: String(maxFaces),
  });

  let resp: Response;
  try {
    resp = await fetch(`${url}/infer?${qs.toString()}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(imageBuffer),
      signal: AbortSignal.timeout(INFER_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (err) {
    throw new Error(
      `Could not reach Jetson Orin GPU inference API (${url}): ${
        err instanceof Error ? err.message : "network timeout"
      }`
    );
  }

  const rawText = await resp.text();
  let parsed: (FaceInferenceResult & { error?: string }) | null = null;
  try {
    parsed = JSON.parse(rawText) as FaceInferenceResult & { error?: string };
  } catch {
    parsed = null;
  }

  if (!resp.ok) {
    throw new Error(parsed?.error || `Jetson inference returned HTTP ${resp.status}.`);
  }
  if (!parsed || !parsed.ok || !Array.isArray(parsed.faces)) {
    throw new Error("Malformed response returned by Jetson inference API.");
  }

  return parsed;
}

const FALLBACK_INSPECT_RESULT: OnnxInspectResult = {
  ok: true,
  liveInspected: false,
  source: "fallback",
  models: [
    {
      id: "scrfd_500m",
      filename: "det_500m.onnx",
      displayName: "SCRFD-500M (Buffalo_S Detector)",
      role: "Multi-scale anchor-free face bounding box & 5-point facial landmark detector",
      fileSizeBytes: 2524817,
      irVersion: 6,
      opsetVersion: 11,
      nodeCount: 146,
      initializerCount: 126,
      parameterCount: 626330,
      opCounts: {
        Conv: 60,
        Relu: 41,
        Transpose: 9,
        Reshape: 9,
        Shape: 6,
        Gather: 4,
        Unsqueeze: 4,
        Add: 4,
        Sigmoid: 3,
        Slice: 2,
        Concat: 2,
        Resize: 2,
      },
      paramByOp: { Conv: 626330 },
      executionProvider: "CUDAExecutionProvider",
      inputs: [{ name: "input.1", shape: ["1", "3", "?", "?"], type: "tensor(float)" }],
      outputs: [
        { name: "score_8", shape: ["12800", "1"], type: "tensor(float)" },
        { name: "score_16", shape: ["3200", "1"], type: "tensor(float)" },
        { name: "score_32", shape: ["800", "1"], type: "tensor(float)" },
        { name: "bbox_8", shape: ["12800", "4"], type: "tensor(float)" },
        { name: "bbox_16", shape: ["3200", "4"], type: "tensor(float)" },
        { name: "bbox_32", shape: ["800", "4"], type: "tensor(float)" },
        { name: "kps_8", shape: ["12800", "10"], type: "tensor(float)" },
        { name: "kps_16", shape: ["3200", "10"], type: "tensor(float)" },
        { name: "kps_32", shape: ["800", "10"], type: "tensor(float)" },
      ],
      layers: [],
    },
    {
      id: "arcface_mbf",
      filename: "w600k_mbf.onnx",
      displayName: "ArcFace MobileFaceNet (W600K_MBF)",
      role: "5-point affine aligned 112x112 face embedding extractor on S^511 hypersphere",
      fileSizeBytes: 13616099,
      irVersion: 6,
      opsetVersion: 11,
      nodeCount: 98,
      initializerCount: 138,
      parameterCount: 3400448,
      opCounts: {
        Conv: 49,
        PRelu: 34,
        Add: 12,
        Flatten: 1,
        Gemm: 1,
        BatchNormalization: 1,
      },
      paramByOp: { Conv: 2116224, Gemm: 1284096, BatchNormalization: 128 },
      executionProvider: "CUDAExecutionProvider",
      inputs: [{ name: "input.1", shape: ["None", "3", "112", "112"], type: "tensor(float)" }],
      outputs: [{ name: "516", shape: ["1", "512"], type: "tensor(float)" }],
      layers: [],
    },
  ],
};

export async function inspectOnnxModels(): Promise<OnnxInspectResult> {
  const cachedMem = globalForInfer.__mnmJetsonInspectCache;
  if (cachedMem && Date.now() - cachedMem.fetchedAt < 60_000) {
    return cachedMem.payload;
  }

  const url = await resolveJetsonInferUrl();
  if (url) {
    try {
      const token = getFaceIngestToken();
      const resp = await fetch(`${url}/inspect`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(INSPECT_TIMEOUT_MS),
        cache: "no-store",
      });
      if (resp.ok) {
        const payload = (await resp.json()) as OnnxInspectResult;
        if (payload.ok && Array.isArray(payload.models) && payload.models.length > 0) {
          const livePayload: OnnxInspectResult = {
            ok: true,
            liveInspected: true,
            source: "jetson_live",
            models: payload.models,
          };
          globalForInfer.__mnmJetsonInspectCache = {
            fetchedAt: Date.now(),
            payload: livePayload,
          };
          await query(
            `UPDATE face_sync_meta SET model_spec_json = $1::jsonb WHERE id = 1`,
            [JSON.stringify(livePayload)]
          ).catch(() => undefined);
          return livePayload;
        }
      }
    } catch (err) {
      console.error("Jetson ONNX /inspect unreachable:", err);
    }
  }

  try {
    const dbRes = await query<{ model_spec_json: OnnxInspectResult | null }>(
      `SELECT model_spec_json FROM face_sync_meta WHERE id = 1 LIMIT 1`
    );
    const dbSpec = dbRes.rows[0]?.model_spec_json;
    if (dbSpec && Array.isArray(dbSpec.models) && dbSpec.models.length > 0) {
      return {
        ok: true,
        liveInspected: false,
        source: "jetson_cached",
        models: dbSpec.models,
      };
    }
  } catch (err) {
    console.error("Failed reading cached model_spec_json:", err);
  }

  return FALLBACK_INSPECT_RESULT;
}
