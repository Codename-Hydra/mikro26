"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Badge,
  Banner,
  Button,
  Empty,
  LayerCard,
  Tabs,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  CheckCircleIcon,
  ClipboardTextIcon,
  CodeIcon,
  CrosshairIcon,
  FileCodeIcon,
  FileImageIcon,
  FlaskIcon,
  PlayIcon,
  TrashIcon,
  UploadSimpleIcon,
  UserPlusIcon,
  WarningCircleIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { formatDateTimeWithSeconds } from "@/lib/format";
import type {
  ExtractedTrainFace,
  TestedFaceResult,
  TestInferenceResponse,
} from "./model-types";

interface Props {
  jetsonInferAvailable: boolean;
  detectorProvider?: string | null;
  onTestedFacesChange: (faces: TestedFaceResult[]) => void;
  onOpenPcaTab: () => void;
  onSendFaceToTrain: (face: ExtractedTrainFace) => void;
}

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_EMBEDDING_FILE_BYTES = 2 * 1024 * 1024;
const EXPECTED_EMBEDDING_DIM = 512;

interface ParsedEmbeddingInput {
  ok: true;
  embedding: number[];
  norm: number;
  model: string | null;
  capturedAt: string | null;
  biometricScore: number | null;
  grade: string | null;
  sourceLabel: string | null;
}

interface ParsedEmbeddingError {
  ok: false;
  error: string;
}

function parseEmbeddingText(
  raw: string,
  fallbackLabel?: string | null
): ParsedEmbeddingInput | ParsedEmbeddingError | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let vecCandidate: unknown = null;
  let model: string | null = null;
  let capturedAt: string | null = null;
  let biometricScore: number | null = null;
  let grade: string | null = null;
  let sourceLabel: string | null = fallbackLabel?.trim() || null;

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsedJson = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsedJson)) {
        vecCandidate = parsedJson;
      } else if (parsedJson && typeof parsedJson === "object") {
        const obj = parsedJson as Record<string, unknown>;
        if (!Array.isArray(obj.embedding)) {
          return {
            ok: false,
            error: "JSON object is missing an 'embedding' array.",
          };
        }
        vecCandidate = obj.embedding;
        if (typeof obj.model === "string") model = obj.model;
        if (typeof obj.capturedAt === "string") capturedAt = obj.capturedAt;
        if (
          typeof obj.biometricScore === "number" &&
          Number.isFinite(obj.biometricScore)
        ) {
          biometricScore = obj.biometricScore;
        }
        if (typeof obj.grade === "string") grade = obj.grade;
        if (typeof obj.sourceLabel === "string" && obj.sourceLabel.trim()) {
          sourceLabel = obj.sourceLabel.trim();
        } else if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
          sourceLabel = `Biometric ${obj.sessionId.slice(0, 8)}`;
        }
      } else {
        return {
          ok: false,
          error: "JSON must be a 512-float array or { embedding: [...] } object.",
        };
      }
    } catch {
      if (trimmed.startsWith("{")) {
        return { ok: false, error: "Invalid JSON object syntax." };
      }
      // Fall through to delimiter parsing if `[` failed JSON.parse
    }
  }

  if (vecCandidate === null) {
    const stripped = trimmed.replace(/^\[/, "").replace(/\]$/, "");
    const tokens = stripped
      .split(/[\s,;]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    const nums: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const n = Number(tokens[i]);
      if (!Number.isFinite(n)) {
        return {
          ok: false,
          error: `Token '${tokens[i].slice(0, 24)}' at index ${i} is not a valid finite float.`,
        };
      }
      nums.push(n);
    }
    vecCandidate = nums;
  }

  const arr = vecCandidate as unknown[];
  if (arr.length !== EXPECTED_EMBEDDING_DIM) {
    return {
      ok: false,
      error: `Found ${arr.length} numbers — expected ${EXPECTED_EMBEDDING_DIM} floats.`,
    };
  }

  const floats: number[] = [];
  let normSq = 0;
  for (let i = 0; i < arr.length; i += 1) {
    const val = arr[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      return {
        ok: false,
        error: `Non-finite element at index ${i}.`,
      };
    }
    floats.push(val);
    normSq += val * val;
  }

  const norm = Math.sqrt(normSq);
  if (norm <= 1e-6) {
    return { ok: false, error: "Embedding vector cannot be all zeros." };
  }

  return {
    ok: true,
    embedding: floats,
    norm,
    model,
    capturedAt,
    biometricScore,
    grade,
    sourceLabel,
  };
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${Math.round(v * 100)}%`;
}

function verdictStyle(verdict: TestedFaceResult["classification"]["verdict"]): {
  label: string;
  color: string;
  badge: "success" | "warning" | "info" | "secondary";
} {
  switch (verdict) {
    case "matched_person":
      return { label: "Matched Person", color: "#10B981", badge: "success" };
    case "matched_group":
      return { label: "Matched Unidentified Group", color: "#06B6D4", badge: "info" };
    case "false_positive_suppressed":
      return { label: "Suppressed False Positive", color: "#EF4444", badge: "secondary" };
    default:
      return { label: "Unidentified Face", color: "#F59E0B", badge: "warning" };
  }
}

function FingerprintStrip({
  label,
  bins,
}: {
  label: string;
  bins: number[];
}) {
  if (bins.length === 0) return null;
  const maxAbs = Math.max(0.05, ...bins.map((b) => Math.abs(b)));
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px] text-kumo-subtle">
        <span>{label}</span>
        <span className="font-mono">64×8D mean activations</span>
      </div>
      <div className="grid grid-cols-[repeat(64,minmax(0,1fr))] gap-[1px] h-6 rounded border border-kumo-hairline bg-kumo-elevated p-1 items-center">
        {bins.map((v, idx) => {
          const norm = Math.min(1, Math.abs(v) / maxAbs);
          const bg =
            v >= 0
              ? `rgba(16, 185, 129, ${(0.25 + 0.75 * norm).toFixed(2)})`
              : `rgba(239, 68, 68, ${(0.25 + 0.75 * norm).toFixed(2)})`;
          return (
            <div
              key={idx}
              className="h-full rounded-[1px]"
              style={{ backgroundColor: bg }}
              title={`Dim [${idx * 8}..${idx * 8 + 7}]: ${v.toFixed(4)}`}
            />
          );
        })}
      </div>
    </div>
  );
}

export function ModelTestTab({
  jetsonInferAvailable,
  detectorProvider,
  onTestedFacesChange,
  onOpenPcaTab,
  onSendFaceToTrain,
}: Props) {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const embeddingFileRef = useRef<HTMLInputElement | null>(null);

  const [inputMode, setInputMode] = useState<"image" | "embedding">("image");
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [detThresh, setDetThresh] = useState<number>(0.45);
  const [embeddingText, setEmbeddingText] = useState<string>("");
  const [embeddingFileName, setEmbeddingFileName] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<TestInferenceResponse | null>(null);
  const [selectedIdx, setSelectedIdx] = useState<number>(0);

  const parsedEmbedding = useMemo(
    () => parseEmbeddingText(embeddingText, embeddingFileName),
    [embeddingText, embeddingFileName]
  );

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleModeChange = (next: string) => {
    const mode = next === "embedding" ? "embedding" : "image";
    setInputMode(mode);
    if (result && (result.inputMode ?? "image") !== mode) {
      setResult(null);
      setSelectedIdx(0);
      onTestedFacesChange([]);
    }
  };

  const handleSelectFile = (f: File | null) => {
    if (!f) return;
    if (f.size > MAX_FILE_BYTES) {
      toastRef.current.add({
        title: "Image too large",
        description: "Maximum image size is 8 MB.",
        variant: "error",
      });
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(f);
    setPreviewUrl(URL.createObjectURL(f));
    setResult(null);
    setSelectedIdx(0);
    onTestedFacesChange([]);
  };

  const handleSelectEmbeddingFile = async (f: File | null) => {
    if (!f) return;
    if (f.size > MAX_EMBEDDING_FILE_BYTES) {
      toastRef.current.add({
        title: "Embedding file too large",
        description: "Expected a JSON or text file under 2 MB.",
        variant: "error",
      });
      return;
    }
    try {
      const text = await f.text();
      setEmbeddingText(text);
      setEmbeddingFileName(f.name);
      if (result?.inputMode === "embedding") {
        setResult(null);
        setSelectedIdx(0);
        onTestedFacesChange([]);
      }
    } catch {
      toastRef.current.add({
        title: "Read failed",
        description: "Could not read embedding file.",
        variant: "error",
      });
    }
  };

  const handlePasteEmbeddingClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        toastRef.current.add({
          title: "Clipboard empty",
          description: "Copy the 512-D embedding from Biometric Capture first.",
          variant: "warning",
        });
        return;
      }
      setEmbeddingText(text);
      setEmbeddingFileName(null);
    } catch {
      toastRef.current.add({
        title: "Clipboard access blocked",
        description: "Paste directly into the text box with Ctrl+V / Cmd+V.",
        variant: "warning",
      });
    }
  };

  const handleRunTest = async (targetFile?: File) => {
    const activeFile = targetFile ?? file;
    if (!activeFile) return;

    setRunning(true);
    try {
      const fd = new FormData();
      fd.set("image", activeFile);
      fd.set("detThresh", detThresh.toFixed(2));
      const res = await fetch("/api/admin/model/test", {
        method: "POST",
        body: fd,
      });
      const json = (await res.json()) as TestInferenceResponse & { error?: string };
      if (!res.ok) {
        throw new Error(json.error || "Face recognition test failed.");
      }
      setResult(json);
      setSelectedIdx(0);
      onTestedFacesChange(json.faces);
      if (json.faces.length === 0) {
        toastRef.current.add({
          title: "No faces detected",
          description: `SCRFD found 0 faces above det=${detThresh.toFixed(2)}. Try lowering the threshold.`,
          variant: "warning",
        });
      }
    } catch (err) {
      toastRef.current.add({
        title: "Inference failed",
        description: err instanceof Error ? err.message : "Could not run ONNX inference.",
        variant: "error",
      });
    } finally {
      setRunning(false);
    }
  };

  const handleRunEmbeddingTest = async () => {
    if (!parsedEmbedding || !parsedEmbedding.ok) return;

    setRunning(true);
    try {
      const res = await fetch("/api/admin/model/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          embedding: parsedEmbedding.embedding,
          model: parsedEmbedding.model,
          capturedAt: parsedEmbedding.capturedAt,
          biometricScore: parsedEmbedding.biometricScore,
          grade: parsedEmbedding.grade,
          sourceLabel:
            parsedEmbedding.sourceLabel ||
            embeddingFileName ||
            "Pasted 512-D ArcFace Embedding",
        }),
      });
      const json = (await res.json()) as TestInferenceResponse & { error?: string };
      if (!res.ok) {
        throw new Error(json.error || "Embedding classification test failed.");
      }
      setResult(json);
      setSelectedIdx(0);
      onTestedFacesChange(json.faces);
    } catch (err) {
      toastRef.current.add({
        title: "Embedding test failed",
        description:
          err instanceof Error ? err.message : "Could not classify 512-D embedding.",
        variant: "error",
      });
    } finally {
      setRunning(false);
    }
  };

  const selectedFace: TestedFaceResult | null = result?.faces[selectedIdx] ?? null;
  const isEmbeddingResult =
    inputMode === "embedding" && result?.inputMode === "embedding";
  const showResultsGrid =
    (inputMode === "image" && Boolean(previewUrl)) || isEmbeddingResult;

  return (
    <div className="space-y-6">
      {inputMode === "image" && !jetsonInferAvailable && (
        <Banner
          variant="default"
          icon={<WarningCircleIcon weight="fill" />}
          title="Jetson Orin GPU Inference API Offline"
          description="Ensure jetson-face-recog.service is running on the Jetson (port 8775) and wait for its 15s sync heartbeat. Direct 512-D Embedding testing still works offline."
        />
      )}

      {/* Upload & Inference Controls */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <FlaskIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                {inputMode === "image"
                  ? "Jetson Orin GPU Sandbox (SCRFD-500M + ArcFace MobileFaceNet, Read-Only)"
                  : "Direct 512-D ArcFace Embedding Classifier (Read-Only)"}
              </span>
            </div>
            <Tabs
              variant="segmented"
              size="sm"
              value={inputMode}
              onValueChange={handleModeChange}
              tabs={[
                { value: "image", label: "Upload Photo" },
                { value: "embedding", label: "512-D Embedding" },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {inputMode === "image" && detectorProvider && (
              <Badge variant="info">{detectorProvider}</Badge>
            )}
            {inputMode === "embedding" && (
              <Badge variant="info">Matches Biometric Capture Output</Badge>
            )}
            <Badge variant="outline">Does not modify database or Jetson model</Badge>
          </div>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-5">
          {inputMode === "image" ? (
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files?.[0] ?? null;
                  handleSelectFile(dropped);
                }}
                onClick={() => inputRef.current?.click()}
                className="flex flex-1 cursor-pointer items-center gap-4 rounded-lg border-2 border-dashed border-kumo-hairline bg-kumo-elevated/40 px-4 py-4 transition-colors hover:border-kumo-brand"
              >
                <input
                  ref={inputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="hidden"
                  onChange={(e) => handleSelectFile(e.target.files?.[0] ?? null)}
                />
                <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-kumo-base border border-kumo-hairline text-kumo-brand">
                  <UploadSimpleIcon size={22} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-kumo-strong">
                    {file ? file.name : "Drop or click to upload a photo (JPEG, PNG, WebP)"}
                  </div>
                  <div className="text-xs text-kumo-subtle">
                    {file
                      ? `${(file.size / 1024).toFixed(1)} KB · Ready to test against live Jetson GPU prototypes`
                      : "Forwards image directly to Jetson Orin GPU (SCRFD + ArcFace) over ZeroTier (max 8 MB)"}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4">
                <div className="min-w-[190px] space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-kumo-subtle">Detection Gate</span>
                    <span className="font-mono font-medium text-kumo-strong">
                      {detThresh.toFixed(2)}{" "}
                      <span className="text-[10px] text-kumo-subtle">(live 0.65)</span>
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.25}
                    max={0.85}
                    step={0.05}
                    value={detThresh}
                    onChange={(e) => setDetThresh(Number(e.target.value))}
                    className="w-full accent-blue-600"
                  />
                </div>

                <Button
                  variant="primary"
                  loading={running}
                  disabled={!file || !jetsonInferAvailable || running}
                  icon={<PlayIcon size={15} weight="fill" />}
                  onClick={() => void handleRunTest()}
                >
                  Run Recognition Test
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <input
                ref={embeddingFileRef}
                type="file"
                accept=".json,.txt,application/json,text/plain"
                className="hidden"
                onChange={(e) => {
                  const chosen = e.target.files?.[0] ?? null;
                  e.target.value = "";
                  void handleSelectEmbeddingFile(chosen);
                }}
              />
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files?.[0] ?? null;
                  void handleSelectEmbeddingFile(dropped);
                }}
              >
                <textarea
                  value={embeddingText}
                  onChange={(e) => {
                    setEmbeddingText(e.target.value);
                    setEmbeddingFileName(null);
                  }}
                  rows={5}
                  spellCheck={false}
                  placeholder={
                    'Paste copied JSON from Biometric Capture ({"format":"mnm-arcface-embedding-v1","embedding":[...]}), a raw 512-float JSON array [...], or 512 comma/whitespace-separated numbers. You can also drop a .json file here.'
                  }
                  className="w-full rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-3 font-mono text-xs text-kumo-default placeholder:text-kumo-subtle focus:border-kumo-brand focus:outline-none"
                />
              </div>

              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  {parsedEmbedding === null ? (
                    <Badge variant="outline">Waiting for 512-D ArcFace vector</Badge>
                  ) : parsedEmbedding.ok ? (
                    <Badge variant="success">
                      Valid 512-D ArcFace vector · L2={parsedEmbedding.norm.toFixed(3)}
                      {parsedEmbedding.model ? ` · ${parsedEmbedding.model}` : ""}
                      {parsedEmbedding.biometricScore !== null
                        ? ` · Score ${parsedEmbedding.biometricScore.toFixed(1)}`
                        : ""}
                    </Badge>
                  ) : (
                    <Badge variant="warning">{parsedEmbedding.error}</Badge>
                  )}
                  {embeddingFileName && (
                    <span className="font-mono text-[11px] text-kumo-subtle">
                      File: {embeddingFileName}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={running}
                    icon={<FileCodeIcon size={14} />}
                    onClick={() => embeddingFileRef.current?.click()}
                  >
                    Load File (.json/.txt)
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={running}
                    icon={<ClipboardTextIcon size={14} />}
                    onClick={() => void handlePasteEmbeddingClipboard()}
                  >
                    Paste Clipboard
                  </Button>
                  {embeddingText.trim().length > 0 && (
                    <Button
                      size="sm"
                      variant="secondary-destructive"
                      disabled={running}
                      icon={<TrashIcon size={14} />}
                      onClick={() => {
                        setEmbeddingText("");
                        setEmbeddingFileName(null);
                        if (result?.inputMode === "embedding") {
                          setResult(null);
                          setSelectedIdx(0);
                          onTestedFacesChange([]);
                        }
                      }}
                    >
                      Clear
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    loading={running}
                    disabled={!parsedEmbedding?.ok || running}
                    icon={<PlayIcon size={15} weight="fill" />}
                    onClick={() => void handleRunEmbeddingTest()}
                  >
                    Run Embedding Test
                  </Button>
                </div>
              </div>
            </div>
          )}
        </LayerCard.Primary>
      </LayerCard>

      {/* Results Area */}
      {!showResultsGrid ? (
        <LayerCard>
          <Empty
            icon={
              inputMode === "image" ? (
                <FileImageIcon size={36} />
              ) : (
                <CodeIcon size={36} />
              )
            }
            title={
              inputMode === "image"
                ? "Upload an image to test the face recognition pipeline"
                : "Paste or load a 512-D ArcFace embedding to test matching"
            }
            description={
              inputMode === "image"
                ? "See SCRFD bounding boxes, 5-point facial landmarks, aligned 112x112 tensor inputs, top candidate scores, hard-negative vetoes, and PCA embedding projection."
                : "Copy or download the 512-D embedding from Biometric Capture, then paste or load it above to score against live centroids, prototypes, hard negatives, and 2D PCA space."
            }
          />
        </LayerCard>
      ) : (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          {/* Left Panel: Photo Overlay OR Embedding Input Summary */}
          {isEmbeddingResult && selectedFace ? (
            <LayerCard className="xl:col-span-6 overflow-hidden">
              <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <CodeIcon size={17} className="text-kumo-brand" />
                  <span className="text-sm font-semibold text-kumo-strong">
                    512-D ArcFace Embedding Input Summary
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-kumo-subtle">
                  <Badge variant="info">512-D Unit Vector</Badge>
                  <span>· {result.timingMs.total.toFixed(1)} ms</span>
                </div>
              </LayerCard.Secondary>

              <LayerCard.Primary className="p-5 space-y-4">
                <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
                  <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 space-y-0.5">
                    <div className="text-[11px] text-kumo-subtle">Source Label</div>
                    <div className="truncate font-medium text-kumo-strong">
                      {selectedFace.sourceLabel || "512-D ArcFace Embedding"}
                    </div>
                  </div>
                  <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 space-y-0.5">
                    <div className="text-[11px] text-kumo-subtle">Extractor Model</div>
                    <div className="truncate font-mono font-medium text-kumo-strong">
                      {selectedFace.embeddingMeta?.model || "w600k_mbf.onnx"}
                    </div>
                  </div>
                  <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 space-y-0.5">
                    <div className="text-[11px] text-kumo-subtle">Biometric Score</div>
                    <div className="font-mono font-medium text-kumo-strong">
                      {selectedFace.embeddingMeta?.biometricScore != null
                        ? `${selectedFace.embeddingMeta.biometricScore.toFixed(1)}/100${
                            selectedFace.embeddingMeta.grade
                              ? ` (${selectedFace.embeddingMeta.grade})`
                              : ""
                          }`
                        : "Direct vector input"}
                    </div>
                  </div>
                  <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 space-y-0.5">
                    <div className="text-[11px] text-kumo-subtle">L2 Norm (Raw / Unit)</div>
                    <div className="font-mono font-medium text-kumo-strong">
                      {selectedFace.embeddingMeta?.rawNorm?.toFixed(4) ?? "1.0000"} /{" "}
                      {selectedFace.embeddingStats.norm.toFixed(4)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 space-y-0.5">
                    <div className="text-[11px] text-kumo-subtle">Value Range</div>
                    <div className="font-mono font-medium text-kumo-strong">
                      [{selectedFace.embeddingStats.min.toFixed(3)},{" "}
                      {selectedFace.embeddingStats.max.toFixed(3)}]
                    </div>
                  </div>
                  <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 space-y-0.5">
                    <div className="text-[11px] text-kumo-subtle">Mean / Std Dev</div>
                    <div className="font-mono font-medium text-kumo-strong">
                      {selectedFace.embeddingStats.mean.toFixed(4)} /{" "}
                      {selectedFace.embeddingStats.std.toFixed(4)}
                    </div>
                  </div>
                </div>

                {selectedFace.embeddingMeta?.capturedAt && (
                  <div className="text-xs text-kumo-subtle">
                    Original Capture Timestamp:{" "}
                    <span className="font-mono text-kumo-default">
                      {formatDateTimeWithSeconds(selectedFace.embeddingMeta.capturedAt)}
                    </span>
                  </div>
                )}

                <div className="rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-3.5">
                  <FingerprintStrip
                    label="Normalized 512-D Input Vector Activations"
                    bins={selectedFace.embeddingStats.bins64}
                  />
                </div>

                <div className="flex flex-wrap gap-2 text-[11px] font-mono text-kumo-subtle border-t border-kumo-hairline pt-2.5">
                  <span>Direct cosine classification (no image decode)</span>
                  <span>· Classify {result.timingMs.total.toFixed(1)} ms</span>
                  <span>· Sync Model v{result.syncVersion}</span>
                </div>
              </LayerCard.Primary>
            </LayerCard>
          ) : (
            <LayerCard className="xl:col-span-6 overflow-hidden">
              <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <CrosshairIcon size={17} className="text-kumo-brand" />
                  <span className="text-sm font-semibold text-kumo-strong">
                    Detection &amp; 5-Point Landmark Overlay
                  </span>
                </div>
                {result && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-kumo-subtle">
                    <Badge variant="info">{result.faces.length} faces</Badge>
                    <span>
                      {result.imageWidth}×{result.imageHeight}
                    </span>
                    <span>· {result.timingMs.total.toFixed(0)} ms</span>
                  </div>
                )}
              </LayerCard.Secondary>

              <LayerCard.Primary className="p-4 space-y-3">
                <div className="flex items-center justify-center overflow-hidden rounded-lg border border-kumo-hairline bg-black/90 p-1">
                  <div className="relative inline-block max-w-full">
                    <img
                      src={previewUrl || ""}
                      alt="Uploaded test preview"
                      className="block max-h-[520px] max-w-full w-auto h-auto"
                    />
                    {result && result.imageWidth > 0 && result.imageHeight > 0 && (
                      <svg
                        viewBox={`0 0 ${result.imageWidth} ${result.imageHeight}`}
                        className="absolute inset-0 h-full w-full"
                      >
                        {result.faces.map((f, idx) => {
                          const [x1, y1, x2, y2] = f.bboxPx;
                          const isSelected = idx === selectedIdx;
                          const st = verdictStyle(f.classification.verdict);
                          const strokeW = Math.max(2, result.imageWidth * 0.004);
                          const dotR = Math.max(2.5, result.imageWidth * 0.005);
                          const labelFont = Math.max(12, Math.round(result.imageWidth * 0.02));
                          const landmarkColors = ["#22D3EE", "#22D3EE", "#FACC15", "#F472B6", "#F472B6"];

                          return (
                            <g
                              key={f.index}
                              onClick={() => setSelectedIdx(idx)}
                              className="cursor-pointer"
                            >
                              <rect
                                x={x1}
                                y={y1}
                                width={Math.max(1, x2 - x1)}
                                height={Math.max(1, y2 - y1)}
                                fill={isSelected ? `${st.color}22` : "transparent"}
                                stroke={st.color}
                                strokeWidth={isSelected ? strokeW * 1.5 : strokeW}
                                strokeDasharray={
                                  f.classification.verdict === "unidentified_new" ? "8,5" : undefined
                                }
                              />
                              <text
                                x={x1}
                                y={Math.max(labelFont + 4, y1 - 6)}
                                fill={st.color}
                                stroke="#0f172a"
                                strokeWidth={Math.max(2, labelFont * 0.16)}
                                paintOrder="stroke"
                                fontSize={labelFont}
                                fontWeight="700"
                              >
                                #{idx + 1}
                              </text>
                              {f.landmarksPx.map((pt, lIdx) => (
                                <circle
                                  key={lIdx}
                                  cx={pt[0]}
                                  cy={pt[1]}
                                  r={dotR}
                                  fill={landmarkColors[lIdx] ?? "#ffffff"}
                                  stroke="#0f172a"
                                  strokeWidth={Math.max(1, dotR * 0.35)}
                                />
                              ))}
                            </g>
                          );
                        })}
                      </svg>
                    )}
                  </div>
                </div>

                {/* Face selector pills + Landmark Legend */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {result?.faces.map((f, idx) => {
                      const st = verdictStyle(f.classification.verdict);
                      return (
                        <Button
                          key={f.index}
                          size="xs"
                          variant={idx === selectedIdx ? "primary" : "secondary"}
                          onClick={() => setSelectedIdx(idx)}
                        >
                          #{idx + 1}:{" "}
                          {f.classification.verdict === "matched_person"
                            ? f.classification.topMatch.name
                            : st.label}{" "}
                          ({fmtPct(f.classification.topMatch.confidence)})
                        </Button>
                      );
                    })}
                  </div>
                  {result && result.faces.length > 0 && (
                    <div className="flex items-center gap-3 text-[11px] text-kumo-subtle">
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-full bg-cyan-400" /> Eyes
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-full bg-yellow-400" /> Nose
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-full bg-pink-400" /> Mouth
                      </span>
                    </div>
                  )}
                </div>

                {result && (
                  <div className="flex flex-wrap gap-2 text-[11px] font-mono text-kumo-subtle border-t border-kumo-hairline pt-2.5">
                    <span>Decode {result.timingMs.decode.toFixed(1)} ms</span>
                    <span>· SCRFD Detect {result.timingMs.detect.toFixed(1)} ms</span>
                    <span>· Align+ArcFace {result.timingMs.alignEmbed.toFixed(1)} ms</span>
                    <span>· Sync Model v{result.syncVersion}</span>
                  </div>
                )}
              </LayerCard.Primary>
            </LayerCard>
          )}

          {/* Selected Face Classification Breakdown */}
          <LayerCard className="xl:col-span-6 overflow-hidden">
            <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
              <span className="text-sm font-semibold text-kumo-strong">
                {selectedFace?.inputMode === "embedding"
                  ? "512-D Vector Neural Inspection & Match Ranking"
                  : `Face #${selectedIdx + 1} Neural Inspection & Match Ranking`}
              </span>
              {selectedFace && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={onOpenPcaTab}
                  >
                    View in 2D PCA Space
                  </Button>
                  {selectedFace.inputMode !== "embedding" && (
                    <Button
                      size="xs"
                      variant="primary"
                      icon={<UserPlusIcon size={13} />}
                      onClick={() => {
                        if (!selectedFace) return;
                        onSendFaceToTrain({
                          key: `test-${selectedFace.index}-${Date.now()}`,
                          sourceFileName: file?.name || "test-upload.jpg",
                          index: selectedFace.index,
                          detScore: selectedFace.detScore,
                          bboxPx: selectedFace.bboxPx,
                          bboxNorm: selectedFace.bboxNorm,
                          faceWidthPx: selectedFace.faceWidthPx,
                          faceHeightPx: selectedFace.faceHeightPx,
                          eyeDistRatio: selectedFace.eyeDistRatio,
                          poseOk: selectedFace.poseOk,
                          laplacianVar: selectedFace.laplacianVar,
                          qualityScore: selectedFace.qualityScore,
                          passedLiveDetGate: selectedFace.passedLiveDetGate,
                          passedLiveQualityGate: selectedFace.passedLiveQualityGate,
                          qualityIssues: selectedFace.qualityIssues,
                          cropBase64: selectedFace.cropBase64,
                          alignedBase64: selectedFace.alignedBase64,
                          embedding: selectedFace.embedding,
                          currentPrediction: {
                            verdict: selectedFace.classification.verdict,
                            name: selectedFace.classification.topMatch.name,
                            fusedScore: selectedFace.classification.topMatch.fusedScore,
                            confidence: selectedFace.classification.topMatch.confidence,
                          },
                        });
                      }}
                    >
                      Enroll in Train
                    </Button>
                  )}
                </div>
              )}
            </LayerCard.Secondary>

            <LayerCard.Primary className="p-5 space-y-5">
              {!result ? (
                <Empty
                  icon={<PlayIcon size={30} />}
                  title="Ready to run inference"
                  description="Click 'Run Recognition Test' to extract embeddings and match candidates."
                />
              ) : !selectedFace ? (
                <Empty
                  icon={<XCircleIcon size={30} />}
                  title="No face selected"
                  description="Upload a clearer photo or lower the detection threshold slider above."
                />
              ) : (
                <>
                  {/* Verdict Summary */}
                  {(() => {
                    const st = verdictStyle(selectedFace.classification.verdict);
                    const tm = selectedFace.classification.topMatch;
                    return (
                      <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-3.5 sm:flex-row sm:items-center sm:justify-between">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={st.badge}>{st.label}</Badge>
                            <span className="text-base font-semibold text-kumo-strong">
                              {tm.name}
                            </span>
                          </div>
                          <div className="text-xs font-mono text-kumo-subtle">
                            Fused {tm.fusedScore.toFixed(3)} · Cosine {tm.cosine.toFixed(3)} ·
                            Threshold {tm.threshold.toFixed(2)} · Confidence{" "}
                            {fmtPct(tm.confidence)}
                            {selectedFace.classification.decisionMargin !== null &&
                              ` · Margin ${selectedFace.classification.decisionMargin >= 0 ? "+" : ""}${selectedFace.classification.decisionMargin.toFixed(3)}`}
                          </div>
                        </div>
                        <div className="text-xs font-mono text-kumo-subtle">
                          PCA ({selectedFace.pcaPoint.x.toFixed(2)},{" "}
                          {selectedFace.pcaPoint.y.toFixed(2)})
                        </div>
                      </div>
                    );
                  })()}

                  {/* Triptych (Image Mode) OR 2-Column Summary (Embedding Mode) */}
                  {selectedFace.inputMode === "embedding" ? (
                    <div className="grid grid-cols-2 gap-3">
                      <div className="flex flex-col items-center justify-center rounded-lg border border-kumo-hairline bg-kumo-base p-3 text-center space-y-1.5">
                        <div className="flex size-16 items-center justify-center rounded-lg border border-kumo-hairline bg-kumo-elevated text-kumo-brand">
                          <CodeIcon size={28} />
                        </div>
                        <div className="text-[11px] font-medium text-kumo-strong">
                          Query 512-D Vector
                        </div>
                        <div className="text-[10px] text-kumo-subtle font-mono">
                          {selectedFace.embeddingMeta?.model || "ArcFace MBF"} · L2=
                          {selectedFace.embeddingStats.norm.toFixed(3)}
                        </div>
                      </div>

                      <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 text-center space-y-1.5">
                        {selectedFace.classification.topMatch.coverSampleId ? (
                          <img
                            src={`/api/faces/samples/${selectedFace.classification.topMatch.coverSampleId}/image`}
                            alt={selectedFace.classification.topMatch.name}
                            className="mx-auto aspect-square w-20 rounded object-cover border border-kumo-hairline"
                          />
                        ) : (
                          <div className="mx-auto flex aspect-square w-20 items-center justify-center rounded border border-dashed border-kumo-hairline text-xs text-kumo-subtle">
                            None
                          </div>
                        )}
                        <div className="text-[11px] font-medium text-kumo-strong truncate">
                          {selectedFace.classification.topMatch.coverSampleId
                            ? selectedFace.classification.topMatch.name
                            : "No Match"}
                        </div>
                        <div className="text-[10px] text-kumo-subtle font-mono">
                          Matched Stored Prototype
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-3 gap-3">
                      <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-2 text-center space-y-1.5">
                        <img
                          src={`data:image/jpeg;base64,${selectedFace.cropBase64}`}
                          alt="160x160 padded crop"
                          className="mx-auto aspect-square w-24 rounded object-cover border border-kumo-hairline"
                        />
                        <div className="text-[11px] font-medium text-kumo-strong">
                          160×160 Crop
                        </div>
                        <div className="text-[10px] text-kumo-subtle font-mono">
                          {Math.round(selectedFace.faceWidthPx)}×
                          {Math.round(selectedFace.faceHeightPx)}px box
                        </div>
                      </div>

                      <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-2 text-center space-y-1.5">
                        <img
                          src={`data:image/jpeg;base64,${selectedFace.alignedBase64}`}
                          alt="112x112 LMEDS aligned"
                          className="mx-auto aspect-square w-24 rounded object-cover border border-kumo-hairline"
                        />
                        <div className="text-[11px] font-medium text-kumo-strong">
                          112×112 Aligned
                        </div>
                        <div className="text-[10px] text-kumo-subtle font-mono">
                          ArcFace MBF Input
                        </div>
                      </div>

                      <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-2 text-center space-y-1.5">
                        {selectedFace.classification.topMatch.coverSampleId ? (
                          <img
                            src={`/api/faces/samples/${selectedFace.classification.topMatch.coverSampleId}/image`}
                            alt={selectedFace.classification.topMatch.name}
                            className="mx-auto aspect-square w-24 rounded object-cover border border-kumo-hairline"
                          />
                        ) : (
                          <div className="mx-auto flex aspect-square w-24 items-center justify-center rounded border border-dashed border-kumo-hairline text-xs text-kumo-subtle">
                            None
                          </div>
                        )}
                        <div className="text-[11px] font-medium text-kumo-strong truncate">
                          {selectedFace.classification.topMatch.coverSampleId
                            ? selectedFace.classification.topMatch.name
                            : "No Match"}
                        </div>
                        <div className="text-[10px] text-kumo-subtle font-mono">
                          Stored Prototype
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Quality Gate Checklist OR Vector Integrity Check */}
                  {selectedFace.inputMode === "embedding" ? (
                    <div className="space-y-2">
                      <div className="text-xs font-semibold text-kumo-strong">
                        Vector Integrity Check (512-D Hypersphere)
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-xs">
                        {[
                          { label: "512-D Dimensions", ok: selectedFace.embedding.length === 512 },
                          {
                            label: "All Finite Floats",
                            ok: selectedFace.embedding.every((v) => Number.isFinite(v)),
                          },
                          {
                            label: `L2 Unit Normalized (${selectedFace.embeddingStats.norm.toFixed(4)})`,
                            ok: Math.abs(selectedFace.embeddingStats.norm - 1.0) <= 0.01,
                          },
                          { label: "No Image Required", ok: true },
                        ].map((gate) => (
                          <div
                            key={gate.label}
                            className="flex items-center gap-1.5 rounded border border-kumo-hairline bg-kumo-base px-2.5 py-1.5"
                          >
                            {gate.ok ? (
                              <CheckCircleIcon
                                size={14}
                                weight="fill"
                                className="shrink-0 text-emerald-500"
                              />
                            ) : (
                              <WarningCircleIcon
                                size={14}
                                weight="fill"
                                className="shrink-0 text-amber-500"
                              />
                            )}
                            <span className="truncate font-mono text-[11px] text-kumo-default">
                              {gate.label}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="text-xs font-semibold text-kumo-strong">
                        Live Jetson Quality Gates (Score {selectedFace.qualityScore.toFixed(1)})
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 text-xs">
                        {[
                          {
                            label: `Size ${Math.round(selectedFace.faceWidthPx)}×${Math.round(selectedFace.faceHeightPx)}`,
                            ok:
                              selectedFace.faceWidthPx >= 48 &&
                              selectedFace.faceHeightPx >= 48,
                          },
                          {
                            label: `Eye Ratio ${selectedFace.eyeDistRatio.toFixed(2)}`,
                            ok: selectedFace.eyeDistRatio >= 0.16,
                          },
                          {
                            label: selectedFace.poseOk ? "Pose Geometry OK" : "Pose Skewed",
                            ok: selectedFace.poseOk,
                          },
                          {
                            label: `Sharpness ${selectedFace.laplacianVar.toFixed(0)}`,
                            ok: selectedFace.laplacianVar >= 45,
                          },
                          {
                            label: `Det ${(selectedFace.detScore * 100).toFixed(0)}%`,
                            ok: selectedFace.passedLiveDetGate,
                          },
                        ].map((gate) => (
                          <div
                            key={gate.label}
                            className="flex items-center gap-1.5 rounded border border-kumo-hairline bg-kumo-base px-2.5 py-1.5"
                          >
                            {gate.ok ? (
                              <CheckCircleIcon
                                size={14}
                                weight="fill"
                                className="shrink-0 text-emerald-500"
                              />
                            ) : (
                              <WarningCircleIcon
                                size={14}
                                weight="fill"
                                className="shrink-0 text-amber-500"
                              />
                            )}
                            <span className="truncate font-mono text-[11px] text-kumo-default">
                              {gate.label}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Ranked Candidates */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs font-semibold text-kumo-strong">
                      <span>Ranked Identity Candidates (Top {selectedFace.classification.candidates.length})</span>
                      <span className="font-mono font-normal text-[11px] text-kumo-subtle">
                        Score = 0.45·Centroid + 0.55·MaxProto
                      </span>
                    </div>
                    {selectedFace.classification.candidates.length === 0 ? (
                      <div className="text-xs text-kumo-subtle">
                        No named identities in database yet.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {selectedFace.classification.candidates.map((cand) => {
                          const scorePct = Math.max(0, Math.min(100, cand.fusedScore * 100));
                          const thrPct = Math.max(0, Math.min(100, cand.threshold * 100));
                          return (
                            <div
                              key={cand.personId}
                              className="rounded-md border border-kumo-hairline bg-kumo-base p-2.5 space-y-1.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-kumo-strong">
                                    {cand.name}
                                  </span>
                                  {cand.blockedByNegative && (
                                    <Badge variant="warning">
                                      Blocked by Negative ({cand.maxNegativeSim?.toFixed(2)})
                                    </Badge>
                                  )}
                                  {cand.passedThreshold && (
                                    <Badge variant="success">
                                      Pass ({fmtPct(cand.confidence)})
                                    </Badge>
                                  )}
                                </div>
                                <div className="font-mono text-[11px] text-kumo-subtle">
                                  Fused {cand.fusedScore.toFixed(3)} · C{" "}
                                  {cand.centroidSim.toFixed(3)} · P{" "}
                                  {cand.maxProtoSim.toFixed(3)} · thr {cand.threshold.toFixed(2)}
                                </div>
                              </div>

                              <div className="relative h-2 w-full overflow-hidden rounded-full bg-kumo-elevated">
                                <div
                                  className="h-full rounded-full transition-all"
                                  style={{
                                    width: `${scorePct}%`,
                                    backgroundColor: cand.blockedByNegative
                                      ? "#EF4444"
                                      : cand.passedThreshold
                                        ? "#10B981"
                                        : "#64748B",
                                  }}
                                />
                                <div
                                  className="absolute top-0 bottom-0 w-0.5 bg-amber-400"
                                  style={{ left: `${thrPct}%` }}
                                  title={`Threshold ${cand.threshold.toFixed(2)}`}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 512-d Fingerprint Strip */}
                  <div className="space-y-2 border-t border-kumo-hairline pt-3">
                    <FingerprintStrip
                      label="Query 512-D Embedding Fingerprint"
                      bins={selectedFace.embeddingStats.bins64}
                    />
                    {selectedFace.classification.candidates[0]?.centroidBins64 && (
                      <FingerprintStrip
                        label={`Top Candidate Centroid (${selectedFace.classification.candidates[0].name})`}
                        bins={selectedFace.classification.candidates[0].centroidBins64}
                      />
                    )}
                  </div>
                </>
              )}
            </LayerCard.Primary>
          </LayerCard>
        </div>
      )}
    </div>
  );
}
