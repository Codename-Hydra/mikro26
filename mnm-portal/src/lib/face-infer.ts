import { spawn } from "child_process";
import fs from "fs/promises";
import path from "path";
import {
  getFaceInferPython,
  getFaceInferScript,
  getFaceModelDir,
} from "./config";

export const MAX_UPLOAD_IMAGE_BYTES = 8 * 1024 * 1024;
const MIN_UPLOAD_IMAGE_BYTES = 100;
const INFER_TIMEOUT_MS = 25_000;
const MAX_STDOUT_BYTES = 12 * 1024 * 1024;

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
  inputs: OnnxTensorDescriptor[];
  outputs: OnnxTensorDescriptor[];
  layers: OnnxLayerInfo[];
}

export interface OnnxInspectResult {
  ok: boolean;
  liveInspected: boolean;
  models: OnnxModelSpec[];
}

const globalForInfer = globalThis as unknown as {
  __mnmInferQueue?: Promise<unknown>;
  __mnmOnnxInspectCache?: OnnxInspectResult;
};

function withInferMutex<T>(fn: () => Promise<T>): Promise<T> {
  const prev = globalForInfer.__mnmInferQueue ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  globalForInfer.__mnmInferQueue = next.catch(() => undefined);
  return next;
}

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

export async function isFaceInferAvailable(): Promise<boolean> {
  const pythonBin = getFaceInferPython();
  const scriptPath = getFaceInferScript();
  const modelDir = getFaceModelDir();
  try {
    await Promise.all([
      fs.access(pythonBin),
      fs.access(scriptPath),
      fs.access(path.join(modelDir, "det_500m.onnx")),
      fs.access(path.join(modelDir, "w600k_mbf.onnx")),
    ]);
    return true;
  } catch {
    return false;
  }
}

function runPythonSubprocess(
  args: string[],
  stdinBuf?: Buffer
): Promise<{ stdout: string; stderr: string }> {
  const pythonBin = getFaceInferPython();
  const scriptPath = getFaceInferScript();
  const modelDir = getFaceModelDir();

  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, [scriptPath, ...args], {
      env: {
        ...process.env,
        FACE_MODEL_DIR: modelDir,
        OMP_NUM_THREADS: "2",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`ONNX inference timed out after ${INFER_TIMEOUT_MS}ms.`));
    }, INFER_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(new Error("ONNX inference output exceeded limit."));
        }
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.reduce((s, c) => s + c.length, 0) < 64 * 1024) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        let msg = `Inference process exited with code ${code}.`;
        try {
          const parsedErr = JSON.parse(stderr) as { error?: string };
          if (parsedErr.error) msg = parsedErr.error;
        } catch {
          if (stderr.trim()) msg = stderr.trim().slice(0, 300);
        }
        reject(new Error(msg));
        return;
      }
      resolve({ stdout, stderr });
    });

    if (stdinBuf) {
      child.stdin.write(stdinBuf);
    }
    child.stdin.end();
  });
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

  const available = await isFaceInferAvailable();
  if (!available) {
    throw new Error("VPS ONNX face inference runtime is not configured.");
  }

  const detThresh = Math.max(0.2, Math.min(0.9, options?.detThresh ?? 0.45));
  const maxFaces = Math.max(1, Math.min(20, options?.maxFaces ?? 12));

  return withInferMutex(async () => {
    const { stdout } = await runPythonSubprocess(
      [
        "infer",
        "--det-thresh",
        detThresh.toFixed(2),
        "--max-faces",
        String(maxFaces),
      ],
      imageBuffer
    );
    const parsed = JSON.parse(stdout) as FaceInferenceResult;
    if (!parsed.ok || !Array.isArray(parsed.faces)) {
      throw new Error("Malformed output returned by ONNX inference.");
    }
    return parsed;
  });
}

const FALLBACK_INSPECT_RESULT: OnnxInspectResult = {
  ok: true,
  liveInspected: false,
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
      inputs: [{ name: "input.1", shape: ["None", "3", "112", "112"], type: "tensor(float)" }],
      outputs: [{ name: "516", shape: ["1", "512"], type: "tensor(float)" }],
      layers: [],
    },
  ],
};

export async function inspectOnnxModels(): Promise<OnnxInspectResult> {
  if (globalForInfer.__mnmOnnxInspectCache) {
    return globalForInfer.__mnmOnnxInspectCache;
  }

  const available = await isFaceInferAvailable();
  if (!available) {
    return FALLBACK_INSPECT_RESULT;
  }

  try {
    const res = await withInferMutex(async () => {
      const { stdout } = await runPythonSubprocess(["inspect"]);
      return JSON.parse(stdout) as OnnxInspectResult;
    });
    if (res.ok && Array.isArray(res.models) && res.models.length > 0) {
      globalForInfer.__mnmOnnxInspectCache = res;
      return res;
    }
  } catch (err) {
    console.error("Failed live ONNX model inspect:", err);
  }

  return FALLBACK_INSPECT_RESULT;
}
