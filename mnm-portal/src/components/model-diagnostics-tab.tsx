"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Badge, Button, Empty, LayerCard, Table } from "@cloudflare/kumo";
import {
  ChartScatterIcon,
  CheckCircleIcon,
  CrosshairIcon,
  GridFourIcon,
  ShieldCheckIcon,
  TargetIcon,
  UserFocusIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import {
  CHART_PALETTE,
  EChartBox,
  escapeHtml,
  UUID_PATTERN,
} from "./model-echart-box";
import type { ModelAnalyticsPayload, TestedFaceResult } from "./model-types";
import { useThemeMode } from "./providers";

interface Props {
  analytics: ModelAnalyticsPayload;
  testedFaces: TestedFaceResult[];
  onClearTestedFaces: () => void;
  onUpdateThreshold: (personId: string, threshold: number | null) => Promise<void>;
  busyKey: string | null;
}

const STAR_SYMBOL =
  "path://M12 2L14.9 8.6L22 9.2L16.6 13.9L18.2 21L12 17.3L5.8 21L7.4 13.9L2 9.2L9.1 8.6Z";

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtCos(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toFixed(3);
}

function marginBadgeVariant(margin: number | null): "success" | "warning" | "outline" {
  if (margin === null) return "outline";
  if (margin >= 0.25) return "success";
  return "warning";
}

export function ModelDiagnosticsTab({
  analytics,
  testedFaces,
  onClearTestedFaces,
  onUpdateThreshold,
  busyKey,
}: Props) {
  const { mode } = useThemeMode();
  const isDark = mode === "dark";

  const { personHealth, loocv, similarityMatrix, embeddingSpace } = analytics;
  const [draftThresholds, setDraftThresholds] = useState<Record<string, string>>({});

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const p of personHealth) {
      next[p.id] = p.matchThreshold.toFixed(2);
    }
    setDraftThresholds(next);
  }, [personHealth]);

  // 1. 2D PCA Embedding Space Scatter Option
  const pcaScatterOption = useMemo(() => {
    const colorByPerson = new Map<string, string>();
    personHealth.forEach((p, idx) => {
      colorByPerson.set(p.id, CHART_PALETTE[idx % CHART_PALETTE.length]);
    });

    interface ScatterPointMeta {
      value: [number, number];
      kind: "sample" | "centroid" | "unidentified" | "test";
      label: string;
      sampleId?: string;
      sub?: string;
      cropB64?: string;
      symbol?: string;
      symbolSize?: number;
      itemStyle?: Record<string, unknown>;
    }

    const series: Array<Record<string, unknown>> = [];

    for (const p of personHealth) {
      const pSamples = embeddingSpace.samples.filter((s) => s.personId === p.id);
      if (pSamples.length === 0) continue;
      const color = colorByPerson.get(p.id) ?? CHART_PALETTE[0];
      series.push({
        name: p.name,
        type: "scatter",
        data: pSamples.map(
          (s): ScatterPointMeta => ({
            value: [s.x, s.y],
            kind: "sample",
            label: p.name,
            sampleId: s.id,
            sub: `${s.source === "admin_upload" ? "Upload" : "Camera"} · ${
              s.adminVerified ? "Verified" : "Unverified"
            }${s.isPrototype ? " · Prototype" : ""} · cos ${
              s.cosineToCentroid !== null ? s.cosineToCentroid.toFixed(3) : "—"
            } · Q ${s.qualityScore.toFixed(0)}`,
            symbol: s.source === "admin_upload" ? "triangle" : "circle",
            symbolSize: s.isPrototype ? 10 : 7,
            itemStyle: {
              color,
              opacity: s.adminVerified ? 0.92 : 0.65,
              borderColor: s.isPrototype ? (isDark ? "#F8FAFC" : "#0F172A") : undefined,
              borderWidth: s.isPrototype ? 1.5 : 0,
            },
          })
        ),
      });
    }

    if (embeddingSpace.centroids.length > 0) {
      series.push({
        name: "Person Centroids",
        type: "scatter",
        z: 8,
        symbol: STAR_SYMBOL,
        symbolSize: 18,
        data: embeddingSpace.centroids.map(
          (c): ScatterPointMeta => ({
            value: [c.x, c.y],
            kind: "centroid",
            label: `${c.name} (Centroid)`,
            sub: `${c.sampleCount} samples · thr ${c.matchThreshold.toFixed(2)}`,
            itemStyle: {
              color: colorByPerson.get(c.personId) ?? "#FFFFFF",
              borderColor: isDark ? "#FFFFFF" : "#0F172A",
              borderWidth: 1.5,
            },
          })
        ),
      });
    }

    if (embeddingSpace.unidentifiedCentroids.length > 0) {
      series.push({
        name: "Unidentified Groups",
        type: "scatter",
        z: 6,
        symbol: "diamond",
        symbolSize: 12,
        itemStyle: {
          color: "#F59E0B",
          borderColor: "#0F172A",
          borderWidth: 1,
        },
        data: embeddingSpace.unidentifiedCentroids.map(
          (g): ScatterPointMeta => ({
            value: [g.x, g.y],
            kind: "unidentified",
            label: g.label,
            sub: `${g.sampleCount} queued samples`,
          })
        ),
      });
    }

    if (testedFaces.length > 0) {
      series.push({
        name: "Tested Upload Faces",
        type: "scatter",
        z: 12,
        symbol: "circle",
        symbolSize: 18,
        itemStyle: {
          color: "#06B6D4",
          borderColor: "#FACC15",
          borderWidth: 3,
        },
        label: {
          show: true,
          position: "top",
          formatter: (params: unknown) => {
            const p = params as { data?: ScatterPointMeta };
            return p.data?.label ?? "Test";
          },
          fontSize: 11,
          fontWeight: "bold",
        },
        data: testedFaces.map(
          (tf): ScatterPointMeta => ({
            value: [tf.pcaPoint.x, tf.pcaPoint.y],
            kind: "test",
            label:
              tf.inputMode === "embedding"
                ? `Embed Test #${tf.index + 1}: ${tf.classification.topMatch.name}`
                : `Test #${tf.index + 1}: ${tf.classification.topMatch.name}`,
            sub:
              tf.inputMode === "embedding"
                ? `Fused ${tf.classification.topMatch.fusedScore.toFixed(3)} · Conf ${Math.round(
                    tf.classification.topMatch.confidence * 100
                  )}% · 512-D Vector`
                : `Fused ${tf.classification.topMatch.fusedScore.toFixed(3)} · Conf ${Math.round(
                    tf.classification.topMatch.confidence * 100
                  )}% · Det ${(tf.detScore * 100).toFixed(0)}%`,
            cropB64: tf.cropBase64 || undefined,
          })
        ),
      });
    }

    return {
      tooltip: {
        trigger: "item",
        confine: true,
        formatter: (params: unknown) => {
          const p = params as { data?: ScatterPointMeta };
          const d = p.data;
          if (!d) return "";
          const title = escapeHtml(d.label);
          const sub = d.sub ? escapeHtml(d.sub) : "";
          let imgHtml = "";
          if (d.kind === "sample" && d.sampleId && UUID_PATTERN.test(d.sampleId)) {
            imgHtml = `<img src="/api/faces/samples/${d.sampleId}/image" style="width:64px;height:64px;object-fit:cover;border-radius:6px;margin-top:6px;border:1px solid rgba(148,163,184,0.4);" />`;
          } else if (d.kind === "test" && d.cropB64) {
            const safeB64 = d.cropB64.replace(/[^A-Za-z0-9+/=]/g, "");
            imgHtml = `<img src="data:image/jpeg;base64,${safeB64}" style="width:64px;height:64px;object-fit:cover;border-radius:6px;margin-top:6px;border:2px solid #06B6D4;" />`;
          }
          return `<div style="max-width:240px;font-size:11px;line-height:1.4;">
            <div style="font-weight:700;">${title}</div>
            ${sub ? `<div style="opacity:0.85;">${sub}</div>` : ""}
            ${imgHtml}
          </div>`;
        },
      },
      legend: {
        type: "scroll",
        top: 2,
        textStyle: { fontSize: 11 },
      },
      grid: { left: 56, right: 24, top: 46, bottom: 44 },
      dataZoom: [
        { type: "inside", xAxisIndex: 0 },
        { type: "inside", yAxisIndex: 0 },
      ],
      xAxis: {
        type: "value",
        name: `PC1 (${embeddingSpace.pc1VariancePct}% var)`,
        nameLocation: "middle",
        nameGap: 26,
        axisLabel: { fontSize: 10 },
        nameTextStyle: { fontSize: 11 },
      },
      yAxis: {
        type: "value",
        name: `PC2 (${embeddingSpace.pc2VariancePct}% var)`,
        axisLabel: { fontSize: 10 },
        nameTextStyle: { fontSize: 11 },
      },
      series,
    };
  }, [personHealth, embeddingSpace, testedFaces, isDark]);

  // 2. Pairwise Similarity Matrix Heatmap Option
  const simMatrixOption = useMemo(() => {
    const names = similarityMatrix.personNames;
    const cells: Array<[number, number, number | string]> = [];
    for (let r = 0; r < names.length; r += 1) {
      for (let c = 0; c < names.length; c += 1) {
        const v = similarityMatrix.matrix[r]?.[c];
        cells.push([c, r, v === null || v === undefined ? "-" : Number(v.toFixed(2))]);
      }
    }
    return {
      tooltip: {
        position: "top",
        formatter: (params: unknown) => {
          const p = params as { value?: [number, number, number | string] };
          if (!p.value) return "";
          const [col, row, val] = p.value;
          const rowName = escapeHtml(names[row] ?? "");
          const colName = escapeHtml(names[col] ?? "");
          const kind = row === col ? "Intra-class Cohesion" : "Centroid Cosine";
          return `<div style="font-size:11px;"><strong>${rowName}</strong> × <strong>${colName}</strong><br/>${kind}: <strong>${val}</strong></div>`;
        },
      },
      grid: { left: 120, right: 24, top: 18, bottom: 72 },
      xAxis: {
        type: "category",
        data: names,
        axisLabel: { fontSize: 10, rotate: 30, interval: 0 },
        splitArea: { show: true },
      },
      yAxis: {
        type: "category",
        data: names,
        inverse: true,
        axisLabel: { fontSize: 10, interval: 0 },
        splitArea: { show: true },
      },
      visualMap: {
        min: -0.1,
        max: 0.85,
        show: false,
        inRange: {
          color: isDark
            ? ["#0F172A", "#1E3A8A", "#0EA5E9", "#10B981"]
            : ["#F8FAFC", "#BAE6FD", "#38BDF8", "#10B981"],
        },
      },
      series: [
        {
          type: "heatmap",
          data: cells,
          label: { show: names.length <= 14, fontSize: 10 },
        },
      ],
    };
  }, [similarityMatrix, isDark]);

  // 3. LOOCV Confusion Matrix Heatmap Option
  const confusionOption = useMemo(() => {
    const { rowLabels, colLabels, counts } = loocv.confusionMatrix;
    const cells: Array<[number, number, number]> = [];
    let maxVal = 1;
    for (let r = 0; r < rowLabels.length; r += 1) {
      for (let c = 0; c < colLabels.length; c += 1) {
        const cnt = counts[r]?.[c] ?? 0;
        if (cnt > maxVal) maxVal = cnt;
        cells.push([c, r, cnt]);
      }
    }
    return {
      tooltip: {
        position: "top",
        formatter: (params: unknown) => {
          const p = params as { value?: [number, number, number] };
          if (!p.value) return "";
          const [col, row, val] = p.value;
          return `<div style="font-size:11px;">True: <strong>${escapeHtml(
            rowLabels[row] ?? ""
          )}</strong><br/>Predicted: <strong>${escapeHtml(
            colLabels[col] ?? ""
          )}</strong><br/>Count: <strong>${val}</strong></div>`;
        },
      },
      grid: { left: 120, right: 24, top: 18, bottom: 72 },
      xAxis: {
        type: "category",
        name: "Predicted",
        data: colLabels,
        axisLabel: { fontSize: 10, rotate: 30, interval: 0 },
      },
      yAxis: {
        type: "category",
        name: "True",
        data: rowLabels,
        inverse: true,
        axisLabel: { fontSize: 10, interval: 0 },
      },
      visualMap: {
        min: 0,
        max: maxVal,
        show: false,
        inRange: {
          color: isDark
            ? ["#0F172A", "#1D4ED8", "#10B981"]
            : ["#F8FAFC", "#93C5FD", "#10B981"],
        },
      },
      series: [
        {
          type: "heatmap",
          data: cells,
          label: { show: rowLabels.length <= 16, fontSize: 10 },
        },
      ],
    };
  }, [loocv.confusionMatrix, isDark]);

  return (
    <div className="space-y-6">
      {/* 2D PCA Embedding Space Explorer */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <ChartScatterIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              512-D -&gt; 2D PCA Embedding Space Explorer
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge variant="outline">
              {embeddingSpace.samples.length} crops projected (scroll/pinch to zoom)
            </Badge>
            <Badge variant="info">
              ★ Centroids · ▲ Admin Uploads · ● Camera Crops
            </Badge>
            {testedFaces.length > 0 && (
              <Button
                size="xs"
                variant="secondary"
                icon={<CrosshairIcon size={13} />}
                onClick={onClearTestedFaces}
              >
                Clear {testedFaces.length} Test Pin{testedFaces.length > 1 ? "s" : ""}
              </Button>
            )}
          </div>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-4">
          {embeddingSpace.samples.length === 0 ? (
            <Empty
              icon={<ChartScatterIcon size={32} />}
              title="No active face embeddings yet"
              description="Active face samples appear here clustered by identity once captured or uploaded."
            />
          ) : (
            <EChartBox option={pcaScatterOption} height={420} />
          )}
        </LayerCard.Primary>
      </LayerCard>

      {/* Similarity Matrix + Closest Pairs Watch */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <LayerCard className="xl:col-span-8">
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <GridFourIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Pairwise Identity Similarity Matrix
              </span>
            </div>
            <span className="text-[11px] text-kumo-subtle">
              Diagonal = Intra-class cohesion · Off-diagonal = Inter-person cosine
            </span>
          </LayerCard.Secondary>
          <LayerCard.Primary className="p-4">
            {similarityMatrix.personNames.length === 0 ? (
              <Empty
                icon={<GridFourIcon size={32} />}
                title="No named identities yet"
                description="Create or name at least 2 people to inspect inter-class separation."
              />
            ) : (
              <EChartBox
                option={simMatrixOption}
                height={Math.max(290, Math.min(460, similarityMatrix.personNames.length * 34))}
              />
            )}
          </LayerCard.Primary>
        </LayerCard>

        <LayerCard className="xl:col-span-4">
          <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
            <div className="flex items-center gap-2">
              <TargetIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Closest Identity Pairs (Collision Watch)
              </span>
            </div>
          </LayerCard.Secondary>
          <LayerCard.Primary className="p-4 space-y-2.5">
            {similarityMatrix.closestPairs.length === 0 ? (
              <div className="text-xs text-kumo-subtle">
                Need at least 2 named identities with centroids to measure closest impostors.
              </div>
            ) : (
              similarityMatrix.closestPairs.map((pair, idx) => {
                const tight = pair.centroidCosine >= 0.35;
                return (
                  <div
                    key={`${pair.personAId}-${pair.personBId}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-kumo-hairline bg-kumo-base px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 truncate">
                      <span className="mr-1.5 font-mono text-[11px] text-kumo-subtle">
                        #{idx + 1}
                      </span>
                      <span className="font-medium text-kumo-strong">
                        {pair.personAName}
                      </span>{" "}
                      <span className="text-kumo-subtle">↔</span>{" "}
                      <span className="font-medium text-kumo-strong">
                        {pair.personBName}
                      </span>
                    </div>
                    <Badge variant={tight ? "warning" : "outline"}>
                      cos {pair.centroidCosine.toFixed(3)}
                    </Badge>
                  </div>
                );
              })
            )}
          </LayerCard.Primary>
        </LayerCard>
      </div>

      {/* LOOCV Evaluation, Confusion Matrix & Hardest Samples */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <LayerCard className="xl:col-span-6">
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <ShieldCheckIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Leave-One-Out Cross-Validation (LOOCV) Matrix
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="success">Top-1 {fmtPct(loocv.top1Accuracy)}</Badge>
              <Badge variant="outline">
                {loocv.correctCount}/{loocv.evaluatedSamples}
              </Badge>
              {loocv.misclassifiedCount > 0 && (
                <Badge variant="warning">{loocv.misclassifiedCount} wrong</Badge>
              )}
              {loocv.rejectedAsUnknownCount > 0 && (
                <Badge variant="secondary">{loocv.rejectedAsUnknownCount} rejected</Badge>
              )}
            </div>
          </LayerCard.Secondary>
          <LayerCard.Primary className="p-4">
            {loocv.evaluatedSamples === 0 ? (
              <Empty
                icon={<ShieldCheckIcon size={32} />}
                title="Need >= 2 samples per identity for LOOCV"
                description="Once identities accumulate at least 2 active crops, Leave-One-Out validation automatically evaluates classifier precision and recall."
              />
            ) : (
              <EChartBox
                option={confusionOption}
                height={Math.max(290, Math.min(460, loocv.confusionMatrix.rowLabels.length * 34))}
              />
            )}
          </LayerCard.Primary>
        </LayerCard>

        <LayerCard className="xl:col-span-6">
          <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
            <div className="flex items-center gap-2">
              <WarningCircleIcon size={17} className="text-amber-500" />
              <span className="text-sm font-semibold text-kumo-strong">
                Hardest / Lowest-Margin Crops in LOOCV
              </span>
            </div>
            <Badge variant="outline">Audit &amp; Prune Weak Samples</Badge>
          </LayerCard.Secondary>
          <LayerCard.Primary className="p-4">
            {loocv.hardestSamples.length === 0 ? (
              <Empty
                icon={<CheckCircleIcon size={32} />}
                title="No LOOCV edge cases yet"
                description="Hardest samples from Leave-One-Out evaluation will appear here."
              />
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {loocv.hardestSamples.map((s) => (
                  <div
                    key={s.sampleId}
                    className="rounded-lg border border-kumo-hairline bg-kumo-base p-2.5 space-y-2 text-xs"
                  >
                    <div className="flex items-center gap-2.5">
                      <img
                        src={`/api/faces/samples/${s.sampleId}/image`}
                        alt={s.truePersonName}
                        className="size-12 shrink-0 rounded object-cover border border-kumo-hairline"
                      />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="truncate font-semibold text-kumo-strong">
                          True: {s.truePersonName}
                        </div>
                        <div className="truncate text-[11px] text-kumo-subtle">
                          Pred: {s.predictedPersonName}
                        </div>
                        <Badge
                          variant={
                            s.status === "correct"
                              ? "success"
                              : s.status === "rejected"
                                ? "secondary"
                                : "warning"
                          }
                        >
                          {s.status} ({s.margin >= 0 ? "+" : ""}
                          {s.margin.toFixed(2)})
                        </Badge>
                      </div>
                    </div>
                    <div className="flex justify-between font-mono text-[10px] text-kumo-subtle">
                      <span>Score {s.score.toFixed(2)} / τ {s.threshold.toFixed(2)}</span>
                      <span>Q {s.qualityScore.toFixed(0)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </LayerCard.Primary>
        </LayerCard>
      </div>

      {/* Per-Person Model Health & Inline Threshold Tuner */}
      <LayerCard className="overflow-hidden">
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <UserFocusIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Per-Identity Health, Separation Margins &amp; Threshold Tuner ({personHealth.length})
            </span>
          </div>
          <span className="text-xs text-kumo-subtle">
            Manual thresholds override auto-calibration and hot-sync to Jetson within 15s
          </span>
        </LayerCard.Secondary>

        {personHealth.length === 0 ? (
          <Empty
            icon={<UserFocusIcon size={32} />}
            title="No named identities found"
            description="Name an unidentified group or enroll training photos to inspect identity health."
          />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Identity</Table.Head>
                  <Table.Head>Samples</Table.Head>
                  <Table.Head>Negatives</Table.Head>
                  <Table.Head>Cohesion</Table.Head>
                  <Table.Head>Nearest Impostor &amp; Margin</Table.Head>
                  <Table.Head>LOOCV</Table.Head>
                  <Table.Head>Threshold Tuner (0.25–0.75)</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {personHealth.map((p) => {
                  const draftStr = draftThresholds[p.id] ?? p.matchThreshold.toFixed(2);
                  const draftNum = Number.parseFloat(draftStr);
                  const validDraft = Number.isFinite(draftNum) && draftNum >= 0.25 && draftNum <= 0.75;
                  const changedFromActive =
                    validDraft && Math.abs(draftNum - p.matchThreshold) >= 0.001;
                  const isBusy = busyKey === `thr-${p.id}`;

                  return (
                    <Table.Row key={p.id}>
                      <Table.Cell>
                        <div className="flex items-center gap-2.5">
                          <div className="size-9 shrink-0 overflow-hidden rounded border border-kumo-hairline bg-kumo-base flex items-center justify-center">
                            {p.coverSampleId ? (
                              <img
                                src={`/api/faces/samples/${p.coverSampleId}/image`}
                                alt={p.name}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <UserFocusIcon size={16} className="text-kumo-subtle" />
                            )}
                          </div>
                          <div>
                            <div className="font-medium text-xs text-kumo-strong">
                              {p.name}
                            </div>
                            {p.note && (
                              <div className="text-[11px] text-kumo-subtle">{p.note}</div>
                            )}
                          </div>
                        </div>
                      </Table.Cell>

                      <Table.Cell className="text-xs">
                        <div className="font-mono text-kumo-strong">
                          {p.verifiedCount}/{p.sampleCount} verified · {p.prototypeCount}p
                        </div>
                        <div className="text-[11px] text-kumo-subtle">
                          {p.cameraCount} cam · {p.uploadedCount} upload
                        </div>
                      </Table.Cell>

                      <Table.Cell className="font-mono text-xs text-kumo-default">
                        {p.negativeCount}
                      </Table.Cell>

                      <Table.Cell className="font-mono text-xs">
                        <div className="text-kumo-strong">
                          avg {fmtCos(p.intraCohesionAvg)}
                        </div>
                        <div className="text-[11px] text-kumo-subtle">
                          min {fmtCos(p.intraCohesionMin)}
                        </div>
                      </Table.Cell>

                      <Table.Cell className="text-xs">
                        {p.nearestImpostor ? (
                          <div className="space-y-0.5">
                            <div className="text-kumo-default">
                              {p.nearestImpostor.personName}{" "}
                              <span className="font-mono text-[11px] text-kumo-subtle">
                                ({p.nearestImpostor.centroidCosine.toFixed(3)})
                              </span>
                            </div>
                            <Badge variant={marginBadgeVariant(p.safetyMargin)}>
                              Margin {p.safetyMargin !== null ? `+${p.safetyMargin.toFixed(3)}` : "—"}
                            </Badge>
                          </div>
                        ) : (
                          <span className="text-kumo-subtle">—</span>
                        )}
                      </Table.Cell>

                      <Table.Cell className="font-mono text-xs">
                        <div className="text-kumo-strong">R {fmtPct(p.loocvRecall)}</div>
                        <div className="text-[11px] text-kumo-subtle">
                          P {fmtPct(p.loocvPrecision)}
                        </div>
                      </Table.Cell>

                      <Table.Cell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <input
                            type="number"
                            min={0.25}
                            max={0.75}
                            step={0.01}
                            value={draftStr}
                            disabled={busyKey !== null}
                            onChange={(e) =>
                              setDraftThresholds((prev) => ({
                                ...prev,
                                [p.id]: e.target.value,
                              }))
                            }
                            className="w-20 rounded border border-kumo-hairline bg-kumo-base px-2 py-1 font-mono text-xs text-kumo-strong"
                          />
                          <Button
                            size="xs"
                            variant="primary"
                            loading={isBusy}
                            disabled={!validDraft || !changedFromActive || busyKey !== null}
                            onClick={() => void onUpdateThreshold(p.id, draftNum)}
                          >
                            Save
                          </Button>
                          {p.thresholdOverride !== null ? (
                            <Button
                              size="xs"
                              variant="secondary"
                              disabled={busyKey !== null}
                              title={`Reset to auto-calibrated threshold (${p.autoThreshold.toFixed(2)})`}
                              onClick={() => void onUpdateThreshold(p.id, null)}
                            >
                              Auto ({p.autoThreshold.toFixed(2)})
                            </Button>
                          ) : (
                            <Badge variant="outline">Auto</Badge>
                          )}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>
    </div>
  );
}
