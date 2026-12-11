import { getFaceIngestToken } from "./config";
import { resolveJetsonInferUrl } from "./face-infer";
import { UUID_REGEX } from "./faces";

export interface BiometricSubScores {
  det: number;
  pose: number;
  sharpness: number;
  framing: number;
  lighting: number;
}

export interface BiometricFaceMetrics {
  score: number;
  grade: string;
  subScores: BiometricSubScores;
  detScore: number;
  rollDeg: number;
  yawErr: number;
  pitchErr: number;
  laplacianVar: number;
  faceWidthPx: number;
  faceHeightPx: number;
  meanLuma: number;
  contrastStd: number;
  edgeMarginOk: boolean;
  bboxNorm: [number, number, number, number];
}

export interface BiometricEmbeddingStats {
  min: number;
  max: number;
  mean: number;
  std: number;
  norm: number;
  bins64: number[];
}

export interface BiometricEmbeddingPayload {
  ok: true;
  format: string;
  model: string;
  detector: string;
  dimensions: number;
  normalized: boolean;
  sessionId: string;
  capturedAt: string | null;
  expiresAt: string | null;
  biometricScore: number | null;
  grade: string | null;
  embedding: number[];
  embeddingStats: BiometricEmbeddingStats;
}

export interface BiometricSession {
  id: string;
  status: "capturing" | "completed" | "no_face";
  stopReason: string | null;
  startedAt: string;
  completedAt: string | null;
  expiresAt: string | null;
  expiresInSec: number | null;
  ttlSec: number;
  targetScore: number;
  maxDurationSec: number;
  settleSec: number;
  elapsedSec: number;
  remainingCaptureSec: number;
  framesAnalyzed: number;
  facesEvaluated: number;
  currentScore: number | null;
  currentFaceCount: number;
  bestScore: number | null;
  bestRevision: number;
  bestCapturedAt: string | null;
  bestMetrics: BiometricFaceMetrics | null;
  hasBestImage: boolean;
  portraitBytes: number;
  fullFrameBytes: number;
  hasEmbedding: boolean;
  embeddingDim: number;
  embeddingStats: BiometricEmbeddingStats | null;
}

export interface BiometricCurrentResponse {
  jetsonOnline: boolean;
  detectorProvider: string | null;
  session: BiometricSession | null;
}

const BIOMETRIC_TIMEOUT_MS = 8_000;

export async function proxyJetsonBiometricJson<T = Record<string, unknown>>(
  method: "GET" | "POST" | "DELETE",
  subpath: string,
  body?: unknown
): Promise<{ status: number; data?: T; error?: string }> {
  const url = await resolveJetsonInferUrl();
  if (!url) {
    return {
      status: 503,
      error:
        "Jetson Orin biometric GPU service is not registered yet. Wait for the 15s sync heartbeat.",
    };
  }

  let token: string;
  try {
    token = getFaceIngestToken();
  } catch {
    return { status: 500, error: "Face API token misconfigured on VPS." };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  let bodyStr: string | undefined;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyStr = JSON.stringify(body);
  }

  let resp: Response;
  try {
    resp = await fetch(`${url}${subpath}`, {
      method,
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(BIOMETRIC_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (err) {
    return {
      status: 502,
      error: `Could not reach Jetson Orin GPU (${url}): ${
        err instanceof Error ? err.message : "network error"
      }`,
    };
  }

  const text = await resp.text();
  let parsed: (T & { error?: string }) | null = null;
  try {
    parsed = JSON.parse(text) as T & { error?: string };
  } catch {
    parsed = null;
  }

  if (!resp.ok) {
    return {
      status: resp.status,
      error: parsed?.error || `Jetson biometric endpoint returned HTTP ${resp.status}.`,
    };
  }

  if (!parsed) {
    return { status: 502, error: "Malformed JSON returned by Jetson biometric endpoint." };
  }

  return { status: resp.status, data: parsed };
}

export async function fetchJetsonBiometricImage(
  sessionId: string,
  variant: "portrait" | "full"
): Promise<{ status: number; bytes?: Buffer; error?: string }> {
  if (!UUID_REGEX.test(sessionId)) {
    return { status: 400, error: "Invalid biometric session ID." };
  }

  const url = await resolveJetsonInferUrl();
  if (!url) {
    return { status: 503, error: "Jetson Orin GPU service offline." };
  }

  let token: string;
  try {
    token = getFaceIngestToken();
  } catch {
    return { status: 500, error: "Face API token misconfigured." };
  }

  let resp: Response;
  try {
    resp = await fetch(`${url}/biometric/${sessionId}/image?variant=${variant}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(BIOMETRIC_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (err) {
    return {
      status: 502,
      error: `Could not reach Jetson Orin GPU: ${
        err instanceof Error ? err.message : "network error"
      }`,
    };
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    let errMsg = `Image unavailable (HTTP ${resp.status}).`;
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error) errMsg = parsed.error;
    } catch {
      // ignore non-json error body
    }
    return { status: resp.status, error: errMsg };
  }

  const ab = await resp.arrayBuffer();
  return { status: 200, bytes: Buffer.from(ab) };
}
