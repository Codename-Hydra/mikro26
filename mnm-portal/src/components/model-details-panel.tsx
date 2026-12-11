"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  LayerCard,
  Tabs,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  BroadcastIcon,
  CameraIcon,
  CpuIcon,
  DownloadSimpleIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import { formatDateTimeWithSeconds } from "@/lib/format";
import { ModelArchitectureTab } from "./model-architecture-tab";
import { ModelDiagnosticsTab } from "./model-diagnostics-tab";
import { ModelProgressionTab } from "./model-progression-tab";
import { ModelTestTab } from "./model-test-tab";
import { ModelTrainTab } from "./model-train-tab";
import type {
  ExtractedTrainFace,
  ModelOverviewResponse,
  ModelRangeKey,
  ModelSubTab,
  TestedFaceResult,
} from "./model-types";

function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(digits)}%`;
}

function fmtNum(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toFixed(digits);
}

export function ModelDetailsPanel() {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const [range, setRange] = useState<ModelRangeKey>("7d");
  const [subTab, setSubTab] = useState<ModelSubTab>("progression");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [data, setData] = useState<ModelOverviewResponse | null>(null);
  const [testedFaces, setTestedFaces] = useState<TestedFaceResult[]>([]);
  const [seededTrainFace, setSeededTrainFace] = useState<ExtractedTrainFace | null>(null);

  const loadOverview = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);

      try {
        const res = await fetch(`/api/admin/model/overview?range=${range}`, {
          cache: "no-store",
        });
        const json = (await res.json()) as ModelOverviewResponse & { error?: string };
        if (!res.ok) {
          throw new Error(json.error || "Failed to load AI model details.");
        }
        setData(json);
      } catch (err) {
        toastRef.current.add({
          title: "Model load failed",
          description: err instanceof Error ? err.message : "Could not load model overview.",
          variant: "error",
        });
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [range]
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  const handleModelAction = async (
    payload:
      | { action: "snapshot" }
      | { action: "recompute_all" }
      | { action: "set_threshold"; personId: string; threshold: number | null },
    key: string,
    successTitle: string,
    successDesc: string
  ) => {
    setBusyKey(key);
    try {
      const res = await fetch("/api/admin/model/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        syncVersion?: number;
      };
      if (!res.ok) {
        throw new Error(json.error || "Model action failed.");
      }
      toastRef.current.add({
        title: successTitle,
        description:
          json.syncVersion !== undefined
            ? `${successDesc} (sync v${json.syncVersion}).`
            : successDesc,
        variant: "success",
      });
      await loadOverview(true);
    } catch (err) {
      toastRef.current.add({
        title: "Action failed",
        description: err instanceof Error ? err.message : "Could not update AI model.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleExportReport = () => {
    if (!data) return;
    const report = {
      exportedAt: new Date().toISOString(),
      portal: "mnm.gabrielseto.dev",
      range: data.range,
      summary: data.summary,
      analytics: data.analytics,
      progression: data.progression,
      architecture: data.architecture,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `mnm-face-model-v${data.summary.syncVersion}-${new Date()
      .toISOString()
      .slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const summary = data?.summary;

  return (
    <div className="space-y-6">
      {/* Status & Global Controls Strip */}
      <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-base px-4 py-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-kumo-subtle">Face AI Model:</span>
          {summary?.engineOnline ? (
            <Badge
              variant="success"
              className="inline-flex items-center gap-1"
            >
              <BroadcastIcon size={12} weight="fill" />
              Jetson Live Online
            </Badge>
          ) : (
            <Badge variant="outline">Jetson Offline</Badge>
          )}
          <Badge
            variant={summary?.jetsonInferAvailable ? "info" : "warning"}
            className="inline-flex items-center gap-1"
          >
            <CpuIcon size={12} />
            {summary?.jetsonInferAvailable
              ? `Jetson GPU API: Ready (${
                  summary.jetsonDetectorProvider === "CUDAExecutionProvider"
                    ? "CUDA"
                    : summary.jetsonDetectorProvider || "ONNX"
                })`
              : "Jetson GPU API: Offline"}
          </Badge>
          <Badge variant="primary">Model v{summary?.syncVersion ?? 1}</Badge>
          {summary?.lastHeartbeatAt && (
            <span className="text-kumo-subtle">
              Heartbeat {formatDateTimeWithSeconds(summary.lastHeartbeatAt)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            variant="segmented"
            size="sm"
            value={range}
            onValueChange={(v) => setRange(v as ModelRangeKey)}
            tabs={[
              { value: "24h", label: "24h" },
              { value: "7d", label: "7d" },
              { value: "30d", label: "30d" },
              { value: "all", label: "All" },
            ]}
          />
          <Button
            size="sm"
            variant="secondary"
            loading={refreshing}
            disabled={busyKey !== null}
            icon={<ArrowClockwiseIcon size={14} />}
            onClick={() => void loadOverview(true)}
          >
            Refresh
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={busyKey === "snapshot"}
            disabled={!data || busyKey !== null}
            icon={<CameraIcon size={14} />}
            onClick={() =>
              void handleModelAction(
                { action: "snapshot" },
                "snapshot",
                "Snapshot Recorded",
                "Logged current LOOCV, cohesion, and margin metrics to face_model_snapshots."
              )
            }
          >
            Snapshot
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={busyKey === "recompute"}
            disabled={!data || busyKey !== null}
            icon={<SparkleIcon size={14} />}
            onClick={() =>
              void handleModelAction(
                { action: "recompute_all" },
                "recompute",
                "All Models Recomputed",
                "Rebuilt centroids, prototypes, and thresholds across all identities and groups"
              )
            }
          >
            Recompute All
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={!data}
            icon={<DownloadSimpleIcon size={14} />}
            onClick={handleExportReport}
          >
            Export JSON
          </Button>
        </div>
      </div>

      {/* 6-Card KPI Strip */}
      {summary && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <LayerCard>
            <LayerCard.Primary className="p-4 space-y-1">
              <div className="text-[11px] text-kumo-subtle">Named Identities</div>
              <div className="text-xl font-semibold text-kumo-strong">
                {summary.peopleCount}
              </div>
              <div className="font-mono text-[11px] text-kumo-subtle">
                {summary.unidentifiedGroupCount} unid · {summary.negativeCount} neg ·{" "}
                {summary.falsePositiveCount} fp
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-4 space-y-1">
              <div className="text-[11px] text-kumo-subtle">Training Corpus</div>
              <div className="text-xl font-semibold text-kumo-strong">
                {summary.verifiedSampleCount}
                <span className="text-sm font-normal text-kumo-subtle">
                  /{summary.activeSampleCount}
                </span>
              </div>
              <div className="font-mono text-[11px] text-kumo-subtle">
                {summary.cameraSampleCount} cam · {summary.uploadedSampleCount} upload
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-4 space-y-1">
              <div className="text-[11px] text-kumo-subtle">LOOCV Top-1 Accuracy</div>
              <div className="text-xl font-semibold text-kumo-strong">
                {fmtPct(summary.loocvTop1Accuracy)}
              </div>
              <div className="font-mono text-[11px] text-kumo-subtle">
                {data.analytics.loocv.correctCount}/{data.analytics.loocv.evaluatedSamples} crops
                validated
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-4 space-y-1">
              <div className="text-[11px] text-kumo-subtle">
                Recognition Rate ({range})
              </div>
              <div className="text-xl font-semibold text-kumo-strong">
                {fmtPct(summary.liveRecognitionRate)}
              </div>
              <div className="font-mono text-[11px] text-kumo-subtle">
                {summary.namedSightingsInRange}/{summary.sightingsInRange} named sightings
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-4 space-y-1">
              <div className="text-[11px] text-kumo-subtle">Avg Intra Cohesion</div>
              <div className="text-xl font-semibold text-kumo-strong">
                {fmtNum(summary.avgIntraCosine)}
              </div>
              <div className="font-mono text-[11px] text-kumo-subtle">
                Live conf {fmtPct(summary.avgLiveMatchConfidence)} · det{" "}
                {fmtPct(summary.avgLiveDetScore)}
              </div>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-4 space-y-1">
              <div className="text-[11px] text-kumo-subtle">Min Safety Margin</div>
              <div className="text-xl font-semibold text-kumo-strong">
                {summary.minInterMargin !== null ? `+${summary.minInterMargin.toFixed(3)}` : "—"}
              </div>
              <div className="font-mono text-[11px] text-kumo-subtle">
                Inter {fmtNum(summary.avgInterCosine)} · Thr{" "}
                {fmtNum(summary.avgMatchThreshold, 2)}
              </div>
            </LayerCard.Primary>
          </LayerCard>
        </div>
      )}

      {/* Sub-Tabs Navigation */}
      <Tabs
        variant="segmented"
        size="sm"
        value={subTab}
        onValueChange={(v) => setSubTab(v as ModelSubTab)}
        tabs={[
          { value: "progression", label: "Progression Over Time" },
          { value: "test", label: "Test Recognition" },
          { value: "train", label: "Train Upload" },
          { value: "architecture", label: "Neural Architecture" },
          { value: "diagnostics", label: "Embedding Space & Health" },
        ]}
      />

      {loading && !data ? (
        <div className="py-12 text-center text-sm text-kumo-subtle">
          Loading ONNX model inspection, LOOCV analytics, and progression history...
        </div>
      ) : (
        data && (
          <>
            {subTab === "progression" && <ModelProgressionTab data={data} />}

            {subTab === "test" && (
              <ModelTestTab
                jetsonInferAvailable={data.summary.jetsonInferAvailable}
                detectorProvider={data.summary.jetsonDetectorProvider}
                onTestedFacesChange={setTestedFaces}
                onOpenPcaTab={() => setSubTab("diagnostics")}
                onSendFaceToTrain={(face) => {
                  setSeededTrainFace(face);
                  setSubTab("train");
                }}
              />
            )}

            {subTab === "train" && (
              <ModelTrainTab
                people={data.analytics.personHealth}
                jetsonInferAvailable={data.summary.jetsonInferAvailable}
                seededFace={seededTrainFace}
                onConsumeSeededFace={() => setSeededTrainFace(null)}
                onEnrolled={async () => {
                  await loadOverview(true);
                }}
              />
            )}

            {subTab === "architecture" && (
              <ModelArchitectureTab architecture={data.architecture} />
            )}

            {subTab === "diagnostics" && (
              <ModelDiagnosticsTab
                analytics={data.analytics}
                testedFaces={testedFaces}
                onClearTestedFaces={() => setTestedFaces([])}
                busyKey={busyKey}
                onUpdateThreshold={async (personId, threshold) => {
                  await handleModelAction(
                    { action: "set_threshold", personId, threshold },
                    `thr-${personId}`,
                    "Match Threshold Updated",
                    threshold === null
                      ? "Reverted threshold to auto-calibrated mode"
                      : `Set manual match threshold to ${threshold.toFixed(2)}`
                  );
                }}
              />
            )}
          </>
        )
      )}
    </div>
  );
}
