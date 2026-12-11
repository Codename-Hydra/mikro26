"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Badge,
  Banner,
  Button,
  Empty,
  Input,
  LayerCard,
  Select,
  Tabs,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  CheckCircleIcon,
  PlusIcon,
  SparkleIcon,
  TrashIcon,
  UploadSimpleIcon,
  UserPlusIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import type { ExtractedTrainFace, PersonHealthItem } from "./model-types";

interface Props {
  people: PersonHealthItem[];
  jetsonInferAvailable: boolean;
  seededFace: ExtractedTrainFace | null;
  onConsumeSeededFace: () => void;
  onEnrolled: () => Promise<void>;
}

const MAX_FILES_PER_BATCH = 10;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export function ModelTrainTab({
  people,
  jetsonInferAvailable,
  seededFace,
  onConsumeSeededFace,
  onEnrolled,
}: Props) {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [targetMode, setTargetMode] = useState<"existing" | "new">(
    people.length > 0 ? "existing" : "new"
  );
  const [targetPersonId, setTargetPersonId] = useState<string>(people[0]?.id ?? "");
  const [newPersonName, setNewPersonName] = useState("");
  const [newPersonNote, setNewPersonNote] = useState("");
  const [detThresh, setDetThresh] = useState(0.45);
  const [allowLowQuality, setAllowLowQuality] = useState(false);

  const [extractingText, setExtractingText] = useState<string | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [queue, setQueue] = useState<
    Array<ExtractedTrainFace & { selected: boolean }>
  >([]);
  const [lastResult, setLastResult] = useState<{
    personName: string;
    enrolledCount: number;
    verifiedSampleCount: number;
    matchThreshold: number;
    syncVersion: number;
  } | null>(null);

  useEffect(() => {
    if (!targetPersonId && people.length > 0) {
      setTargetPersonId(people[0].id);
    }
  }, [people, targetPersonId]);

  useEffect(() => {
    if (seededFace) {
      setQueue((prev) => [
        ...prev,
        { ...seededFace, selected: seededFace.passedLiveQualityGate },
      ]);
      onConsumeSeededFace();
    }
  }, [seededFace, onConsumeSeededFace]);

  const peopleItems = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of people) {
      map[p.id] = p.note
        ? `${p.name} (${p.note}) · ${p.verifiedCount} verified`
        : `${p.name} (${p.verifiedCount} verified)`;
    }
    return map;
  }, [people]);

  const processFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList).slice(0, MAX_FILES_PER_BATCH);
    if (fileList.length > MAX_FILES_PER_BATCH) {
      toastRef.current.add({
        title: "Batch capped",
        description: `Processing first ${MAX_FILES_PER_BATCH} photos.`,
        variant: "info",
      });
    }

    const extracted: Array<ExtractedTrainFace & { selected: boolean }> = [];
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      if (f.size <= 0 || f.size > MAX_FILE_BYTES) {
        toastRef.current.add({
          title: "Skipped file",
          description: `${f.name} exceeds 8 MB limit.`,
          variant: "warning",
        });
        continue;
      }

      setExtractingText(`Detecting & aligning faces in ${f.name} (${i + 1}/${files.length})...`);
      try {
        const fd = new FormData();
        fd.set("image", f);
        fd.set("detThresh", detThresh.toFixed(2));
        const res = await fetch("/api/admin/model/train", {
          method: "POST",
          body: fd,
        });
        const json = (await res.json()) as {
          faces?: Array<Omit<ExtractedTrainFace, "key" | "sourceFileName">>;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(json.error || `Failed to process ${f.name}`);
        }
        const faces = json.faces ?? [];
        if (faces.length === 0) {
          toastRef.current.add({
            title: "No face found",
            description: `${f.name}: 0 faces detected above det=${detThresh.toFixed(2)}.`,
            variant: "warning",
          });
        }
        for (const face of faces) {
          extracted.push({
            ...face,
            key: `${f.name}-${face.index}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            sourceFileName: f.name,
            selected: face.passedLiveQualityGate,
          });
        }
      } catch (err) {
        toastRef.current.add({
          title: "Extraction error",
          description: err instanceof Error ? err.message : `Could not extract from ${f.name}.`,
          variant: "error",
        });
      }
    }

    setExtractingText(null);
    if (extracted.length > 0) {
      setQueue((prev) => [...prev, ...extracted].slice(0, 30));
    }
  };

  const selectedFaces = queue.filter((f) => f.selected);
  const selectedKeys = new Set(selectedFaces.map((f) => f.key));
  const selectedHasLowQual = selectedFaces.some((f) => !f.passedLiveQualityGate);

  const handleEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedFaces.length === 0) return;
    if (selectedFaces.length > 20) {
      toastRef.current.add({
        title: "Selection limit",
        description: "Please enroll at most 20 faces per batch.",
        variant: "warning",
      });
      return;
    }

    setEnrolling(true);
    try {
      const payload = {
        targetMode,
        targetPersonId: targetMode === "existing" ? targetPersonId : undefined,
        newPersonName: targetMode === "new" ? newPersonName.trim() : undefined,
        newPersonNote:
          targetMode === "new" && newPersonNote.trim()
            ? newPersonNote.trim()
            : undefined,
        allowLowQuality,
        faces: selectedFaces.map((f) => ({
          cropBase64: f.cropBase64,
          embedding: f.embedding,
          detScore: f.detScore,
          qualityScore: f.qualityScore,
          bboxNorm: f.bboxNorm,
          passedLiveQualityGate: f.passedLiveQualityGate,
        })),
      };

      const res = await fetch("/api/admin/model/train", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        personId?: string;
        personName?: string;
        enrolledCount?: number;
        verifiedSampleCount?: number;
        matchThreshold?: number;
        syncVersion?: number;
      };
      if (!res.ok) {
        throw new Error(json.error || "Failed to enroll training faces.");
      }

      setLastResult({
        personName: json.personName || "Person",
        enrolledCount: json.enrolledCount ?? selectedFaces.length,
        verifiedSampleCount: json.verifiedSampleCount ?? selectedFaces.length,
        matchThreshold: json.matchThreshold ?? 0.42,
        syncVersion: json.syncVersion ?? 1,
      });

      toastRef.current.add({
        title: "Model Trained & Synced",
        description: `Enrolled ${json.enrolledCount} verified face(s) for ${json.personName} (sync v${json.syncVersion}).`,
        variant: "success",
      });

      setQueue((prev) => prev.filter((item) => !selectedKeys.has(item.key)));
      if (targetMode === "new") {
        setNewPersonName("");
        setNewPersonNote("");
        if (json.personId) {
          setTargetMode("existing");
          setTargetPersonId(json.personId);
        }
      }
      await onEnrolled();
    } catch (err) {
      toastRef.current.add({
        title: "Enrollment failed",
        description: err instanceof Error ? err.message : "Could not enroll faces.",
        variant: "error",
      });
    } finally {
      setEnrolling(false);
    }
  };

  return (
    <div className="space-y-6">
      {!jetsonInferAvailable && (
        <Banner
          variant="default"
          icon={<WarningCircleIcon weight="fill" />}
          title="Jetson Orin GPU Inference API Offline"
          description="Face extraction requires jetson-face-recog.service to be online on the Jetson (port 8775) so the sole ONNX GPU models can extract aligned embeddings."
        />
      )}

      {lastResult && (
        <Banner
          variant="default"
          icon={<SparkleIcon weight="fill" />}
          title={`Enrolled +${lastResult.enrolledCount} verified prototype(s) -> ${lastResult.personName}`}
          description={`Identity now has ${lastResult.verifiedSampleCount} admin-verified prototypes (2.5x centroid weight, threshold ${lastResult.matchThreshold.toFixed(2)}). Model bumped to v${lastResult.syncVersion} for 15s Jetson hot-sync.`}
        />
      )}

      <form onSubmit={(e) => void handleEnroll(e)} className="space-y-6">
        {/* Step 1: Choose Target Person & Upload Photos */}
        <LayerCard>
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <UserPlusIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Enroll Training Photos Into Identity Prototypes
              </span>
            </div>
            <Tabs
              variant="segmented"
              size="sm"
              value={targetMode}
              onValueChange={(v) => setTargetMode(v as "existing" | "new")}
              tabs={[
                { value: "existing", label: `Existing Person (${people.length})` },
                { value: "new", label: "New Person" },
              ]}
            />
          </LayerCard.Secondary>

          <LayerCard.Primary className="p-5 space-y-5">
            {targetMode === "existing" ? (
              people.length === 0 ? (
                <div className="rounded-md border border-kumo-hairline bg-kumo-elevated/40 px-3.5 py-2.5 text-xs text-kumo-subtle">
                  No named people exist in the database yet. Switch to{" "}
                  <button
                    type="button"
                    className="font-semibold text-kumo-brand underline"
                    onClick={() => setTargetMode("new")}
                  >
                    New Person
                  </button>{" "}
                  above to create the first identity.
                </div>
              ) : (
                <div className="max-w-lg">
                  <Select
                    label="Target Identity"
                    hideLabel={false}
                    value={targetPersonId}
                    onValueChange={(v) => {
                      if (v) setTargetPersonId(v);
                    }}
                    items={peopleItems}
                  />
                </div>
              )
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Input
                  label="New Person Name"
                  placeholder="e.g. Gabriel Seto"
                  value={newPersonName}
                  onChange={(e) => setNewPersonName(e.target.value)}
                  required={targetMode === "new"}
                  disabled={enrolling}
                />
                <Input
                  label="Role / Note (Optional)"
                  placeholder="e.g. Lab Researcher"
                  value={newPersonNote}
                  onChange={(e) => setNewPersonNote(e.target.value)}
                  disabled={enrolling}
                />
              </div>
            )}

            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  void processFiles(e.dataTransfer.files);
                }}
                onClick={() => !extractingText && fileInputRef.current?.click()}
                className="flex flex-1 cursor-pointer items-center gap-4 rounded-lg border-2 border-dashed border-kumo-hairline bg-kumo-elevated/40 px-4 py-4 transition-colors hover:border-kumo-brand"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/jpeg,image/png,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    void processFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
                <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-kumo-base border border-kumo-hairline text-kumo-brand">
                  <UploadSimpleIcon size={22} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-kumo-strong">
                    {extractingText ||
                      "Drop or click to upload 1–10 photos containing clear faces"}
                  </div>
                  <div className="text-xs text-kumo-subtle">
                    Each selected face is stored as an admin-verified 160×160 JPEG crop
                    (`source=admin_upload`) with 2.5× prototype weight and synced to Jetson.
                  </div>
                </div>
              </div>

              <div className="min-w-[180px] space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-kumo-subtle">Extract Det Threshold</span>
                  <span className="font-mono font-medium text-kumo-strong">
                    {detThresh.toFixed(2)}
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
            </div>
          </LayerCard.Primary>
        </LayerCard>

        {/* Step 2: Extracted Faces Queue */}
        <LayerCard className="overflow-hidden">
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <PlusIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Extracted Face Candidates ({queue.length} queued, {selectedFaces.length} selected)
              </span>
            </div>
            {queue.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() =>
                    setQueue((prev) =>
                      prev.map((item) => ({ ...item, selected: item.passedLiveQualityGate }))
                    )
                  }
                >
                  Select Passing Only
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() =>
                    setQueue((prev) => prev.map((item) => ({ ...item, selected: true })))
                  }
                >
                  Select All
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  icon={<TrashIcon size={13} />}
                  onClick={() => setQueue([])}
                >
                  Clear Queue
                </Button>
              </div>
            )}
          </LayerCard.Secondary>

          {queue.length === 0 ? (
            <Empty
              icon={<UploadSimpleIcon size={36} />}
              title="No faces queued for training yet"
              description="Upload photos above (or send a face from 'Test Recognition') to review extracted crops before enrolling them."
            />
          ) : (
            <LayerCard.Primary className="p-5 space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {queue.map((face) => (
                  <div
                    key={face.key}
                    className={`rounded-lg border p-3.5 space-y-3 transition-colors ${
                      face.selected
                        ? "border-kumo-brand bg-kumo-elevated/50"
                        : "border-kumo-hairline bg-kumo-base opacity-80"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold text-kumo-strong">
                        <input
                          type="checkbox"
                          checked={face.selected}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setQueue((prev) =>
                              prev.map((item) =>
                                item.key === face.key ? { ...item, selected: checked } : item
                              )
                            );
                          }}
                          className="size-4 accent-blue-600"
                        />
                        <span className="truncate max-w-[170px]" title={face.sourceFileName}>
                          {face.sourceFileName} (#{face.index + 1})
                        </span>
                      </label>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          setQueue((prev) => prev.filter((item) => item.key !== face.key))
                        }
                      >
                        <TrashIcon size={14} />
                      </Button>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1 text-center">
                        <img
                          src={`data:image/jpeg;base64,${face.cropBase64}`}
                          alt="Extracted crop"
                          className="mx-auto aspect-square w-24 rounded object-cover border border-kumo-hairline"
                        />
                        <div className="text-[10px] text-kumo-subtle">160×160 Crop</div>
                      </div>
                      <div className="space-y-1 text-center">
                        <img
                          src={`data:image/jpeg;base64,${face.alignedBase64}`}
                          alt="Aligned 112x112"
                          className="mx-auto aspect-square w-24 rounded object-cover border border-kumo-hairline"
                        />
                        <div className="text-[10px] text-kumo-subtle">112×112 Aligned</div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {face.passedLiveQualityGate ? (
                        <Badge variant="success" className="inline-flex items-center gap-1">
                          <CheckCircleIcon size={12} weight="fill" />
                          Quality Pass
                        </Badge>
                      ) : (
                        <Badge variant="warning" className="inline-flex items-center gap-1">
                          <WarningCircleIcon size={12} weight="fill" />
                          Low Quality
                        </Badge>
                      )}
                      <Badge variant="outline">
                        Det {(face.detScore * 100).toFixed(0)}%
                      </Badge>
                      <Badge variant="outline">
                        Lap {face.laplacianVar.toFixed(0)} · Q {face.qualityScore.toFixed(0)}
                      </Badge>
                    </div>

                    {face.currentPrediction && (
                      <div className="text-[11px] text-kumo-subtle">
                        Current prediction:{" "}
                        <span className="font-medium text-kumo-default">
                          {face.currentPrediction.name}
                        </span>{" "}
                        ({Math.round(face.currentPrediction.confidence * 100)}%)
                      </div>
                    )}

                    {face.qualityIssues.length > 0 && (
                      <ul className="space-y-0.5 text-[11px] text-amber-500">
                        {face.qualityIssues.map((iss, idx) => (
                          <li key={idx}>• {iss}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>

              <div className="flex flex-col gap-3 border-t border-kumo-hairline pt-4 sm:flex-row sm:items-center sm:justify-between">
                <label className="flex items-center gap-2 text-xs text-kumo-default cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allowLowQuality}
                    onChange={(e) => setAllowLowQuality(e.target.checked)}
                    className="size-4 accent-blue-600"
                  />
                  <span>
                    Allow low-quality face enrollment (override live sharpness/pose gate)
                  </span>
                </label>

                <Button
                  type="submit"
                  variant="primary"
                  loading={enrolling}
                  disabled={
                    enrolling ||
                    selectedFaces.length === 0 ||
                    (selectedHasLowQual && !allowLowQuality) ||
                    (targetMode === "existing" && !targetPersonId) ||
                    (targetMode === "new" && !newPersonName.trim())
                  }
                  icon={<SparkleIcon size={15} weight="fill" />}
                >
                  Enroll {selectedFaces.length} Selected Face
                  {selectedFaces.length === 1 ? "" : "s"} &amp; Update Model
                </Button>
              </div>
            </LayerCard.Primary>
          )}
        </LayerCard>
      </form>
    </div>
  );
}
