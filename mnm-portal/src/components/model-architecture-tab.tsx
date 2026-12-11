"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Badge, LayerCard, Tabs } from "@cloudflare/kumo";
import {
  BrainIcon,
  CpuIcon,
  FlowArrowIcon,
  GraphIcon,
  SlidersHorizontalIcon,
  StackIcon,
} from "@phosphor-icons/react";
import { formatBytes } from "@/lib/format";
import { EChartBox } from "./model-echart-box";
import type { OnnxLayerSpec, OnnxModelDescriptor } from "./model-types";
import { useThemeMode } from "./providers";

interface Props {
  architecture: {
    ok: boolean;
    liveInspected: boolean;
    source?: "jetson_live" | "jetson_cached" | "fallback";
    models: OnnxModelDescriptor[];
  };
}

interface PipelineStageSpec {
  id: string;
  title: string;
  shortTitle: string;
  sub: string;
  tensor: string;
  detail: string;
  color: string;
}

const PIPELINE_STAGES: PipelineStageSpec[] = [
  {
    id: "capture",
    title: "Pre-OSD Frame Capture",
    shortTitle: "1. Camera Tee",
    sub: "Jetson FFmpeg @ 2 fps",
    tensor: "1280×720 BGR",
    detail:
      "jetson-rtmp-stream.sh splits the raw decoded camera stream before OSD overlays and writes atomic 2 fps JPEG snapshots to /dev/shm/jetson-cam-latest.jpg.",
    color: "#06B6D4",
  },
  {
    id: "scrfd",
    title: "SCRFD-500M Face Detector",
    shortTitle: "2. SCRFD-500M",
    sub: "626.3K params · CUDA/CPU",
    tensor: "[1,3,640,640]",
    detail:
      "Anchor-free multi-scale detector (strides 8, 16, 32 -> 16,800 anchor locations). Outputs face probability, bbox deltas, and 5 facial keypoints (2 eyes, nose, 2 mouth corners). Live gate: det >= 0.65, NMS IoU <= 0.40.",
    color: "#2563EB",
  },
  {
    id: "align",
    title: "5-Point Affine Alignment & Quality Gate",
    shortTitle: "3. LMEDS Align",
    sub: "Quality + Blur Filter",
    tensor: "[3,112,112]",
    detail:
      "Estimates similarity transform (cv2.LMEDS) mapping detected 5 keypoints to canonical ArcFace 112x112 coordinates. Rejects faces <48px, extreme yaw/roll, or Laplacian variance < 45.",
    color: "#8B5CF6",
  },
  {
    id: "arcface",
    title: "ArcFace MobileFaceNet (W600K)",
    shortTitle: "4. ArcFace MBF",
    sub: "3.40M params · S^511",
    tensor: "[1,512] L2=1",
    detail:
      "12 inverted residual bottleneck blocks + global depthwise Conv 7x7 + BNNeck + 512-d FC projection. Normalized to a unit vector on the 512-dimensional hypersphere.",
    color: "#EC4899",
  },
  {
    id: "classifier",
    title: "Hybrid Centroid + Prototype Classifier",
    shortTitle: "5. Classifier",
    sub: "Adaptive Thr + Neg Veto",
    tensor: "0.45·C + 0.55·P",
    detail:
      "Scores each named identity using fused similarity (0.45 × Centroid Cosine + 0.55 × Best of up to 16 diverse prototypes), suppresses false positives (sim>=0.72), enforces negative veto (neg >= max-0.04), and compares against adaptive threshold.",
    color: "#10B981",
  },
  {
    id: "loop",
    title: "Continuous Learning Loop",
    shortTitle: "6. Hot-Sync Loop",
    sub: "15s GET /api/faces/sync",
    tensor: "2.5× Verified",
    detail:
      "Admin actions (naming groups, verifying auto-matches, uploading photos, negative splits, threshold tuning) recompute centroids, boost verified weights 2.5x, bump sync_version, and propagate to Jetson within 15s.",
    color: "#F59E0B",
  },
];

function opBadgeColor(op: string): string {
  switch (op) {
    case "Conv":
      return "#2563EB";
    case "Gemm":
      return "#EC4899";
    case "PRelu":
    case "Relu":
      return "#8B5CF6";
    case "Add":
      return "#10B981";
    case "BatchNormalization":
      return "#06B6D4";
    case "Resize":
    case "Sigmoid":
      return "#F59E0B";
    default:
      return "#64748B";
  }
}

function simConfidence(cosine: number, threshold: number): number {
  if (cosine <= 0.1) return 0;
  if (cosine >= threshold) {
    const span = Math.max(0.12, 0.78 - threshold);
    return Math.max(0, Math.min(1, 0.6 + 0.4 * Math.min(1, (cosine - threshold) / span)));
  }
  const lowSpan = Math.max(0.1, threshold - 0.1);
  return Math.max(0, Math.min(1, 0.6 * Math.max(0, (cosine - 0.1) / lowSpan)));
}

export function ModelArchitectureTab({ architecture }: Props) {
  const { mode } = useThemeMode();
  const isDark = mode === "dark";

  const [selectedStageId, setSelectedStageId] = useState<string>("arcface");
  const [selectedModelId, setSelectedModelId] = useState<string>(
    architecture.models[1]?.id ?? architecture.models[0]?.id ?? "arcface_mbf"
  );
  const [selectedLayer, setSelectedLayer] = useState<OnnxLayerSpec | null>(null);
  const [showParamOnly, setShowParamOnly] = useState<boolean>(true);

  // Simulator state
  const [simCentroid, setSimCentroid] = useState<number>(0.62);
  const [simProto, setSimProto] = useState<number>(0.68);
  const [simNeg, setSimNeg] = useState<number>(0.25);
  const [simUseNeg, setSimUseNeg] = useState<boolean>(true);
  const [simThresh, setSimThresh] = useState<number>(0.42);

  const activeModel: OnnxModelDescriptor | undefined =
    architecture.models.find((m) => m.id === selectedModelId) ?? architecture.models[0];

  useEffect(() => {
    if (!activeModel) {
      setSelectedLayer(null);
      return;
    }
    const lastParam = [...activeModel.layers].reverse().find((l) => l.paramCount > 0);
    setSelectedLayer(lastParam ?? activeModel.layers[0] ?? null);
  }, [activeModel?.id]);

  const activeStageSpec =
    PIPELINE_STAGES.find((s) => s.id === selectedStageId) ?? PIPELINE_STAGES[0];

  // Group ONNX layers by architectural stage
  const groupedStages = useMemo(() => {
    if (!activeModel) return [];
    const groups: Array<{ stage: string; totalParams: number; layers: OnnxLayerSpec[] }> = [];
    const map = new Map<string, { stage: string; totalParams: number; layers: OnnxLayerSpec[] }>();

    for (const l of activeModel.layers) {
      let g = map.get(l.stage);
      if (!g) {
        g = { stage: l.stage, totalParams: 0, layers: [] };
        map.set(l.stage, g);
        groups.push(g);
      }
      g.totalParams += l.paramCount;
      if (!showParamOnly || l.paramCount > 0 || l.opType === "Add" || l.opType === "Flatten") {
        g.layers.push(l);
      }
    }
    return groups.filter((g) => g.layers.length > 0);
  }, [activeModel, showParamOnly]);

  const opChartOption = useMemo(() => {
    if (!activeModel) return {};
    const entries = Object.entries(activeModel.opCounts);
    return {
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
      grid: { left: 110, right: 24, top: 18, bottom: 26 },
      xAxis: { type: "value", minInterval: 1, axisLabel: { fontSize: 10 } },
      yAxis: {
        type: "category",
        data: entries.map(([k]) => k).reverse(),
        axisLabel: { fontSize: 11 },
      },
      series: [
        {
          name: "ONNX Nodes",
          type: "bar",
          data: entries
            .map(([k, v]) => ({ value: v, itemStyle: { color: opBadgeColor(k) } }))
            .reverse(),
          barMaxWidth: 20,
        },
      ],
    };
  }, [activeModel]);

  const stageParamChartOption = useMemo(() => {
    if (!activeModel) return {};
    const stageTotals = new Map<string, number>();
    for (const l of activeModel.layers) {
      if (l.paramCount <= 0) continue;
      stageTotals.set(l.stage, (stageTotals.get(l.stage) ?? 0) + l.paramCount);
    }
    const entries = Array.from(stageTotals.entries());
    return {
      tooltip: {
        trigger: "axis",
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params];
          const p = arr[0] as { name?: string; value?: number } | undefined;
          if (!p) return "";
          const pct =
            activeModel.parameterCount > 0
              ? (((p.value ?? 0) / activeModel.parameterCount) * 100).toFixed(1)
              : "0";
          return `${p.name}<br/>Parameters: ${(p.value ?? 0).toLocaleString()} (${pct}%)`;
        },
      },
      grid: { left: 190, right: 28, top: 18, bottom: 26 },
      xAxis: {
        type: "value",
        axisLabel: {
          fontSize: 10,
          formatter: (val: number) =>
            val >= 1_000_000 ? `${(val / 1_000_000).toFixed(1)}M` : `${Math.round(val / 1000)}K`,
        },
      },
      yAxis: {
        type: "category",
        data: entries.map(([k]) => k.replace(/\s*\([^)]*\)/g, "")).reverse(),
        axisLabel: { fontSize: 10 },
      },
      series: [
        {
          name: "Parameters",
          type: "bar",
          data: entries.map(([, v]) => v).reverse(),
          itemStyle: { color: "#2563EB" },
          barMaxWidth: 22,
        },
      ],
    };
  }, [activeModel]);

  // Simulator computation
  const simFused = Number((0.45 * simCentroid + 0.55 * simProto).toFixed(4));
  const simBestCos = Number(Math.max(simCentroid, simProto).toFixed(4));
  const simBlocked = simUseNeg && simNeg >= Math.max(simProto, simFused) - 0.04;
  const simPassed = !simBlocked && simFused >= simThresh;
  const simConf = simConfidence(simBestCos, simThresh);

  const simCurveOption = useMemo(() => {
    const xs: string[] = [];
    const ys: number[] = [];
    for (let i = 0; i <= 50; i += 1) {
      const c = i / 50;
      xs.push(c.toFixed(2));
      ys.push(Number((simConfidence(c, simThresh) * 100).toFixed(1)));
    }
    return {
      tooltip: { trigger: "axis" },
      grid: { left: 46, right: 24, top: 28, bottom: 30 },
      xAxis: {
        type: "category",
        name: "Cosine",
        data: xs,
        axisLabel: { fontSize: 10, interval: 9 },
        nameTextStyle: { fontSize: 10 },
      },
      yAxis: {
        type: "value",
        name: "Confidence %",
        min: 0,
        max: 100,
        axisLabel: { fontSize: 10, formatter: "{value}%" },
        nameTextStyle: { fontSize: 10 },
      },
      series: [
        {
          name: "Confidence Curve",
          type: "line",
          smooth: true,
          symbol: "none",
          areaStyle: { opacity: 0.12 },
          itemStyle: { color: "#2563EB" },
          data: ys,
          markLine: {
            symbol: "none",
            label: { formatter: `τ = ${simThresh.toFixed(2)}`, fontSize: 10 },
            lineStyle: { color: "#F59E0B", type: "dashed", width: 2 },
            data: [{ xAxis: (Math.round(simThresh * 50) / 50).toFixed(2) }],
          },
          markPoint: {
            symbolSize: 14,
            itemStyle: { color: simPassed ? "#10B981" : "#EF4444" },
            data: [
              {
                name: "Current",
                coord: [
                  (Math.round(simBestCos * 50) / 50).toFixed(2),
                  Number((simConf * 100).toFixed(1)),
                ],
                value: `${Math.round(simConf * 100)}%`,
              },
            ],
          },
        },
      ],
    };
  }, [simThresh, simBestCos, simConf, simPassed]);

  const svgBg = isDark ? "#0B1220" : "#F8FAFC";
  const svgBorder = isDark ? "#1E293B" : "#CBD5E1";
  const svgText = isDark ? "#F1F5F9" : "#0F172A";
  const svgSubText = isDark ? "#94A3B8" : "#475569";

  return (
    <div className="space-y-6">
      {/* Interactive End-to-End Neural Pipeline SVG */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FlowArrowIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              End-to-End Jetson + VPS Neural Recognition Pipeline (Click Stage to Inspect)
            </span>
          </div>
          <Badge variant={architecture.liveInspected ? "success" : "outline"}>
            {architecture.source === "jetson_live" || architecture.liveInspected
              ? "Live Jetson CUDA Introspection"
              : architecture.source === "jetson_cached"
                ? "Cached Jetson ONNX Spec"
                : "Static Fallback Spec"}
          </Badge>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-5 space-y-4">
          <div className="overflow-x-auto">
            <svg
              viewBox="0 0 1080 185"
              className="min-w-[840px] w-full rounded-lg border border-kumo-hairline"
              style={{ background: svgBg }}
            >
              <defs>
                <marker
                  id="mnm-arrow"
                  markerWidth="8"
                  markerHeight="8"
                  refX="6"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0,0 L0,6 L7,3 z" fill={svgSubText} />
                </marker>
              </defs>

              {/* Continuous feedback arc back from stage 6 to stage 5 */}
              <path
                d="M 970 128 C 970 165, 790 165, 790 128"
                fill="none"
                stroke="#F59E0B"
                strokeWidth="2"
                strokeDasharray="5,4"
                markerEnd="url(#mnm-arrow)"
              />
              <text
                x="880"
                y="174"
                textAnchor="middle"
                fontSize="11"
                fill="#F59E0B"
                fontFamily="monospace"
              >
                Hot-Sync Weight Update (&lt;= 15s)
              </text>

              {PIPELINE_STAGES.map((st, idx) => {
                const x = 16 + idx * 178;
                const y = 32;
                const w = 152;
                const h = 94;
                const selected = st.id === selectedStageId;
                return (
                  <g
                    key={st.id}
                    onClick={() => setSelectedStageId(st.id)}
                    style={{ cursor: "pointer" }}
                  >
                    {idx < PIPELINE_STAGES.length - 1 && (
                      <line
                        x1={x + w}
                        y1={y + h / 2}
                        x2={x + w + 24}
                        y2={y + h / 2}
                        stroke={svgSubText}
                        strokeWidth="2"
                        markerEnd="url(#mnm-arrow)"
                      />
                    )}
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={h}
                      rx={10}
                      fill={isDark ? "#111827" : "#FFFFFF"}
                      stroke={selected ? st.color : svgBorder}
                      strokeWidth={selected ? 2.5 : 1.25}
                    />
                    <rect x={x} y={y} width={w} height={6} rx={3} fill={st.color} />
                    <text
                      x={x + 10}
                      y={y + 28}
                      fontSize="12"
                      fontWeight="700"
                      fill={svgText}
                    >
                      {st.shortTitle}
                    </text>
                    <text x={x + 10} y={y + 48} fontSize="10.5" fill={svgSubText}>
                      {st.sub}
                    </text>
                    <rect
                      x={x + 10}
                      y={y + 60}
                      width={w - 20}
                      height={22}
                      rx={5}
                      fill={`${st.color}22`}
                    />
                    <text
                      x={x + w / 2}
                      y={y + 75}
                      textAnchor="middle"
                      fontSize="10.5"
                      fontFamily="monospace"
                      fontWeight="600"
                      fill={st.color}
                    >
                      {st.tensor}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          <div
            className="rounded-lg border p-4 space-y-1"
            style={{
              borderColor: `${activeStageSpec.color}66`,
              backgroundColor: `${activeStageSpec.color}0D`,
            }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="inline-block size-2.5 rounded-full"
                style={{ backgroundColor: activeStageSpec.color }}
              />
              <span className="text-sm font-semibold text-kumo-strong">
                {activeStageSpec.title}
              </span>
              <Badge variant="outline">{activeStageSpec.tensor}</Badge>
            </div>
            <p className="text-xs leading-relaxed text-kumo-default">
              {activeStageSpec.detail}
            </p>
          </div>
        </LayerCard.Primary>
      </LayerCard>

      {/* ONNX Neural Network Model Switcher & Layer Graph Visualizer */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <BrainIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              ONNX Neural Network Architecture Explorer
            </span>
          </div>

          <Tabs
            variant="segmented"
            size="sm"
            value={selectedModelId}
            onValueChange={(v) => setSelectedModelId(v)}
            tabs={architecture.models.map((m) => ({
              value: m.id,
              label: `${m.filename} (${(m.parameterCount / 1_000_000).toFixed(2)}M params)`,
            }))}
          />
        </LayerCard.Secondary>

        {activeModel && (
          <LayerCard.Primary className="p-5 space-y-6">
            {/* Model Summary Stats */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3">
                <div className="text-[11px] text-kumo-subtle">Model File</div>
                <div className="font-mono text-sm font-semibold text-kumo-strong truncate">
                  {activeModel.filename}
                </div>
                <div className="text-[11px] text-kumo-subtle">
                  {formatBytes(activeModel.fileSizeBytes)}
                </div>
              </div>
              <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3">
                <div className="text-[11px] text-kumo-subtle">Trainable Params</div>
                <div className="font-mono text-sm font-semibold text-kumo-strong">
                  {activeModel.parameterCount.toLocaleString()}
                </div>
                <div className="text-[11px] text-kumo-subtle">
                  {activeModel.initializerCount} tensors
                </div>
              </div>
              <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3">
                <div className="text-[11px] text-kumo-subtle">Graph Nodes</div>
                <div className="font-mono text-sm font-semibold text-kumo-strong">
                  {activeModel.nodeCount} ops
                </div>
                <div className="text-[11px] text-kumo-subtle">
                  IR v{activeModel.irVersion} · Opset {activeModel.opsetVersion}
                  {activeModel.executionProvider ? ` · ${activeModel.executionProvider}` : ""}
                </div>
              </div>
              <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 col-span-2 sm:col-span-3 lg:col-span-3">
                <div className="text-[11px] text-kumo-subtle">Tensor I/O Contract</div>
                <div className="mt-1 space-y-1 font-mono text-[11px] text-kumo-default">
                  <div>
                    In:{" "}
                    {activeModel.inputs
                      .map((i) => `${i.name}[${i.shape.join("×")}]`)
                      .join(", ")}
                  </div>
                  <div className="truncate">
                    Out:{" "}
                    {activeModel.outputs
                      .map((o) => `${o.name}[${o.shape.join("×")}]`)
                      .join(", ")}
                  </div>
                </div>
              </div>
            </div>

            {/* Layer-by-Layer Stage Topology + Selected Layer Inspector */}
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
              <div className="xl:col-span-8 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-kumo-strong">
                    <StackIcon size={15} className="text-kumo-brand" />
                    <span>Neural Layer Topology (Click any block to inspect weights)</span>
                  </div>
                  <label className="flex items-center gap-1.5 text-xs text-kumo-subtle cursor-pointer">
                    <input
                      type="checkbox"
                      checked={showParamOnly}
                      onChange={(e) => setShowParamOnly(e.target.checked)}
                      className="accent-blue-600"
                    />
                    <span>Show weighted &amp; residual layers only</span>
                  </label>
                </div>

                {groupedStages.length === 0 ? (
                  <div className="rounded-lg border border-kumo-hairline p-4 text-xs text-kumo-subtle">
                    Layer-level details require live ONNX inspection on the VPS.
                  </div>
                ) : (
                  <div className="space-y-2.5 max-h-[430px] overflow-y-auto pr-1">
                    {groupedStages.map((grp) => {
                      const pct =
                        activeModel.parameterCount > 0
                          ? ((grp.totalParams / activeModel.parameterCount) * 100).toFixed(1)
                          : "0";
                      return (
                        <div
                          key={grp.stage}
                          className="rounded-lg border border-kumo-hairline bg-kumo-base p-3 space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-kumo-strong">{grp.stage}</span>
                            <span className="font-mono text-[11px] text-kumo-subtle">
                              {grp.totalParams.toLocaleString()} params ({pct}%)
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {grp.layers.map((layer) => {
                              const isSel = selectedLayer?.index === layer.index;
                              const color = opBadgeColor(layer.opType);
                              return (
                                <button
                                  key={layer.index}
                                  type="button"
                                  onClick={() => setSelectedLayer(layer)}
                                  className="rounded px-2 py-1 text-left font-mono text-[10.5px] transition-all border"
                                  style={{
                                    borderColor: isSel ? color : `${color}44`,
                                    backgroundColor: isSel ? `${color}28` : `${color}10`,
                                    color: isDark ? "#E2E8F0" : "#0F172A",
                                  }}
                                  title={`#${layer.index} ${layer.summary}`}
                                >
                                  <span
                                    className="mr-1 font-bold"
                                    style={{ color }}
                                  >
                                    #{layer.index}
                                  </span>
                                  {layer.summary}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Layer Detail Card */}
              <div className="xl:col-span-4 space-y-4">
                <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-4 space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-kumo-strong">
                    <CpuIcon size={15} className="text-kumo-brand" />
                    <span>Selected Layer Inspector</span>
                  </div>
                  {selectedLayer ? (
                    <div className="space-y-2 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-kumo-subtle">Node Index</span>
                        <span className="font-mono font-semibold text-kumo-strong">
                          #{selectedLayer.index}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-kumo-subtle">Operator</span>
                        <Badge variant="info">{selectedLayer.opType}</Badge>
                      </div>
                      <div>
                        <div className="text-kumo-subtle">Operation Summary</div>
                        <div className="font-mono font-medium text-kumo-strong">
                          {selectedLayer.summary}
                        </div>
                      </div>
                      <div>
                        <div className="text-kumo-subtle">Architectural Stage</div>
                        <div className="text-kumo-default">{selectedLayer.stage}</div>
                      </div>
                      <div>
                        <div className="text-kumo-subtle">Node Name</div>
                        <div className="font-mono text-[11px] break-all text-kumo-default">
                          {selectedLayer.name}
                        </div>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-kumo-subtle">Weight Tensor Shape</span>
                        <span className="font-mono text-kumo-strong">
                          {selectedLayer.weightShape
                            ? `[${selectedLayer.weightShape.join(" × ")}]`
                            : "—"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-kumo-subtle">Parameters</span>
                        <span className="font-mono font-semibold text-kumo-strong">
                          {selectedLayer.paramCount.toLocaleString()} (
                          {activeModel.parameterCount > 0
                            ? ((selectedLayer.paramCount / activeModel.parameterCount) * 100).toFixed(2)
                            : "0"}
                          %)
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-kumo-subtle">
                      Click any layer chip on the left to inspect its tensor shape and parameter share.
                    </div>
                  )}
                </div>

                {/* Operator Legend */}
                <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-4 space-y-2">
                  <div className="text-xs font-semibold text-kumo-strong">Operator Color Key</div>
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    {["Conv", "Gemm", "PRelu", "Relu", "Add", "BatchNormalization", "Resize", "Sigmoid"].map(
                      (op) => (
                        <span
                          key={op}
                          className="inline-flex items-center gap-1 rounded border border-kumo-hairline px-2 py-0.5 font-mono"
                        >
                          <span
                            className="size-2 rounded-full"
                            style={{ backgroundColor: opBadgeColor(op) }}
                          />
                          {op}
                        </span>
                      )
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Operator & Stage Parameter Charts */}
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 border-t border-kumo-hairline pt-4">
              <div>
                <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-kumo-strong">
                  <GraphIcon size={14} className="text-kumo-brand" />
                  <span>Operator Count Breakdown ({activeModel.nodeCount} total nodes)</span>
                </div>
                <EChartBox option={opChartOption} height={240} />
              </div>
              <div>
                <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-kumo-strong">
                  <GraphIcon size={14} className="text-kumo-brand" />
                  <span>Parameter Distribution Across Stages</span>
                </div>
                <EChartBox option={stageParamChartOption} height={240} />
              </div>
            </div>
          </LayerCard.Primary>
        )}
      </LayerCard>

      {/* Interactive Classifier & Confidence Calibration Simulator */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <SlidersHorizontalIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Decision Function &amp; Confidence Calibration Simulator
            </span>
          </div>
          <span className="font-mono text-xs text-kumo-subtle">
            fused = 0.45·centroid + 0.55·max_proto · neg_veto = (neg &gt;= max(proto, fused) - 0.04)
          </span>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-5">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="lg:col-span-5 space-y-4">
              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-kumo-subtle">Centroid Cosine (C)</span>
                  <span className="font-mono font-semibold text-kumo-strong">
                    {simCentroid.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={simCentroid}
                  onChange={(e) => setSimCentroid(Number(e.target.value))}
                  className="w-full accent-blue-600"
                />
              </div>

              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-kumo-subtle">Best Prototype Cosine (P)</span>
                  <span className="font-mono font-semibold text-kumo-strong">
                    {simProto.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={simProto}
                  onChange={(e) => setSimProto(Number(e.target.value))}
                  className="w-full accent-blue-600"
                />
              </div>

              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <label className="flex items-center gap-1.5 text-kumo-subtle cursor-pointer">
                    <input
                      type="checkbox"
                      checked={simUseNeg}
                      onChange={(e) => setSimUseNeg(e.target.checked)}
                      className="accent-blue-600"
                    />
                    <span>Max Hard-Negative Cosine (N)</span>
                  </label>
                  <span className="font-mono font-semibold text-kumo-strong">
                    {simUseNeg ? simNeg.toFixed(2) : "Off"}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  disabled={!simUseNeg}
                  value={simNeg}
                  onChange={(e) => setSimNeg(Number(e.target.value))}
                  className="w-full accent-red-500"
                />
              </div>

              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-kumo-subtle">Identity Match Threshold (τ)</span>
                  <span className="font-mono font-semibold text-kumo-strong">
                    {simThresh.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0.25}
                  max={0.75}
                  step={0.01}
                  value={simThresh}
                  onChange={(e) => setSimThresh(Number(e.target.value))}
                  className="w-full accent-amber-500"
                />
              </div>

              <div className="rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-kumo-subtle">Simulated Outcome</span>
                  {simBlocked ? (
                    <Badge variant="warning">VETOED BY HARD NEGATIVE</Badge>
                  ) : simPassed ? (
                    <Badge variant="success">MATCH ACCEPTED</Badge>
                  ) : (
                    <Badge variant="secondary">BELOW THRESHOLD</Badge>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                  <div>Fused Score: {simFused.toFixed(3)}</div>
                  <div>Best Cosine: {simBestCos.toFixed(3)}</div>
                  <div>Margin vs τ: {(simFused - simThresh >= 0 ? "+" : "") + (simFused - simThresh).toFixed(3)}</div>
                  <div>UI Confidence: {Math.round(simConf * 100)}%</div>
                </div>
              </div>
            </div>

            <div className="lg:col-span-7">
              <div className="mb-1 text-xs font-semibold text-kumo-strong">
                Piecewise Confidence Calibration Curve (`cosineToConfidence`)
              </div>
              <EChartBox option={simCurveOption} height={270} />
            </div>
          </div>
        </LayerCard.Primary>
      </LayerCard>
    </div>
  );
}
