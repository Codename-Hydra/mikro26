"use client";

import React, { useMemo } from "react";
import { Badge, Empty, LayerCard, Table } from "@cloudflare/kumo";
import {
  ChartLineUpIcon,
  DatabaseIcon,
  PulseIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import { formatDateTimeWithSeconds } from "@/lib/format";
import { EChartBox } from "./model-echart-box";
import type { ModelOverviewResponse } from "./model-types";

interface Props {
  data: ModelOverviewResponse;
}

function fmtActionLabel(action: string): {
  label: string;
  variant: "success" | "info" | "warning" | "outline" | "primary" | "secondary";
} {
  switch (action) {
    case "face_sample_uploaded_train":
      return { label: "Uploaded Training Crop", variant: "success" };
    case "face_group_named":
      return { label: "Group Named", variant: "primary" };
    case "face_group_merged":
      return { label: "Group Merged", variant: "info" };
    case "face_person_samples_verified_all":
      return { label: "Verified All Crops", variant: "success" };
    case "face_sample_verify":
      return { label: "Sample Verified", variant: "success" };
    case "face_sample_unverify":
      return { label: "Sample Unverified", variant: "warning" };
    case "face_sample_move":
      return { label: "Sample Moved (+Neg)", variant: "info" };
    case "face_sample_split":
      return { label: "Split / Not Me (+Neg)", variant: "warning" };
    case "face_sample_discard":
      return { label: "False Positive Dropped", variant: "secondary" };
    case "face_sample_remove":
      return { label: "Crop Removed (Neutral)", variant: "outline" };
    case "face_threshold_updated":
      return { label: "Threshold Tuned", variant: "primary" };
    case "face_model_recomputed_all":
      return { label: "Recomputed All Models", variant: "info" };
    case "face_model_snapshot":
      return { label: "Model Snapshot", variant: "secondary" };
    case "face_person_updated":
      return { label: "Profile Updated", variant: "outline" };
    case "face_person_deleted":
      return { label: "Person Deleted", variant: "warning" };
    default:
      return { label: action.replace(/^face_/, "").replace(/_/g, " "), variant: "outline" };
  }
}

function fmtShortBucket(iso: string, range: ModelOverviewResponse["range"]): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (range === "24h" || range === "7d") {
    return d.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function describeEventDetail(meta: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof meta.personName === "string") parts.push(meta.personName);
  else if (typeof meta.name === "string") parts.push(meta.name);
  else if (typeof meta.targetName === "string") parts.push(`-> ${meta.targetName}`);
  if (typeof meta.displayNumber === "number") parts.push(`#${meta.displayNumber}`);
  if (typeof meta.enrolledCount === "number") parts.push(`+${meta.enrolledCount} crops`);
  if (typeof meta.verifiedNowCount === "number") parts.push(`+${meta.verifiedNowCount} verified`);
  if (typeof meta.matchThreshold === "number") parts.push(`thr ${meta.matchThreshold.toFixed(2)}`);
  if (typeof meta.syncVersion === "number") parts.push(`v${meta.syncVersion}`);
  return parts.length > 0 ? parts.join(" · ") : "—";
}

export function ModelProgressionTab({ data }: Props) {
  const { recognitionTimeline, growthTimeline, snapshots, recentLearningEvents } =
    data.progression;

  const recognitionOption = useMemo(() => {
    const labels = recognitionTimeline.map((b) => fmtShortBucket(b.timestamp, data.range));
    return {
      tooltip: { trigger: "axis", axisPointer: { type: "cross" } },
      legend: { top: 4, textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 52, top: 42, bottom: 32 },
      xAxis: {
        type: "category",
        data: labels,
        axisLabel: { fontSize: 10 },
      },
      yAxis: [
        {
          type: "value",
          name: "Sightings",
          minInterval: 1,
          axisLabel: { fontSize: 10 },
          nameTextStyle: { fontSize: 10 },
        },
        {
          type: "value",
          name: "%",
          min: 0,
          max: 100,
          axisLabel: { fontSize: 10, formatter: "{value}%" },
          nameTextStyle: { fontSize: 10 },
        },
      ],
      series: [
        {
          name: "Named Sightings",
          type: "bar",
          stack: "sightings",
          itemStyle: { color: "#10B981" },
          data: recognitionTimeline.map((b) => b.namedSightings),
        },
        {
          name: "Unidentified",
          type: "bar",
          stack: "sightings",
          itemStyle: { color: "#F59E0B" },
          data: recognitionTimeline.map((b) => b.unidentifiedSightings),
        },
        {
          name: "Recognition Rate",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.25,
          symbolSize: 6,
          itemStyle: { color: "#2563EB" },
          lineStyle: { width: 2.5 },
          data: recognitionTimeline.map((b) =>
            b.recognitionRate !== null ? Number((b.recognitionRate * 100).toFixed(1)) : null
          ),
        },
        {
          name: "Avg Match Conf",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.25,
          symbolSize: 5,
          itemStyle: { color: "#8B5CF6" },
          data: recognitionTimeline.map((b) =>
            b.avgMatchConfidence !== null
              ? Number((b.avgMatchConfidence * 100).toFixed(1))
              : null
          ),
        },
        {
          name: "Avg Det Score",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.25,
          symbol: "none",
          lineStyle: { width: 1.5, type: "dashed" },
          itemStyle: { color: "#06B6D4" },
          data: recognitionTimeline.map((b) =>
            b.avgDetScore !== null ? Number((b.avgDetScore * 100).toFixed(1)) : null
          ),
        },
      ],
    };
  }, [recognitionTimeline, data.range]);

  const growthOption = useMemo(() => {
    const labels = growthTimeline.map((b) => fmtShortBucket(b.timestamp, data.range));
    return {
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
      legend: { top: 4, textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 50, top: 42, bottom: 32 },
      xAxis: { type: "category", data: labels, axisLabel: { fontSize: 10 } },
      yAxis: [
        {
          type: "value",
          name: "Samples",
          minInterval: 1,
          axisLabel: { fontSize: 10 },
          nameTextStyle: { fontSize: 10 },
        },
        {
          type: "value",
          name: "People / Events",
          minInterval: 1,
          axisLabel: { fontSize: 10 },
          nameTextStyle: { fontSize: 10 },
        },
      ],
      series: [
        {
          name: "Total Active Samples",
          type: "line",
          smooth: 0.2,
          areaStyle: { opacity: 0.14 },
          itemStyle: { color: "#2563EB" },
          data: growthTimeline.map((b) => b.activeSamplesCount),
        },
        {
          name: "Admin Verified",
          type: "line",
          smooth: 0.2,
          itemStyle: { color: "#10B981" },
          data: growthTimeline.map((b) => b.verifiedSamplesCount),
        },
        {
          name: "Uploaded Crops",
          type: "line",
          smooth: 0.2,
          itemStyle: { color: "#EC4899" },
          data: growthTimeline.map((b) => b.uploadedSamplesCount),
        },
        {
          name: "Named People",
          type: "line",
          yAxisIndex: 1,
          step: "end",
          itemStyle: { color: "#F59E0B" },
          data: growthTimeline.map((b) => b.peopleCount),
        },
        {
          name: "Learning Events",
          type: "bar",
          yAxisIndex: 1,
          barMaxWidth: 18,
          itemStyle: { color: "rgba(139, 92, 246, 0.55)" },
          data: growthTimeline.map((b) => b.learnEvents),
        },
      ],
    };
  }, [growthTimeline, data.range]);

  const snapshotsOption = useMemo(() => {
    const labels = snapshots.map((s) => `v${s.syncVersion}`);
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 4, textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 52, top: 42, bottom: 32 },
      xAxis: { type: "category", data: labels, axisLabel: { fontSize: 10 } },
      yAxis: [
        {
          type: "value",
          name: "Score %",
          min: 0,
          max: 100,
          axisLabel: { fontSize: 10, formatter: "{value}%" },
          nameTextStyle: { fontSize: 10 },
        },
        {
          type: "value",
          name: "Verified Crops",
          minInterval: 1,
          axisLabel: { fontSize: 10 },
          nameTextStyle: { fontSize: 10 },
        },
      ],
      series: [
        {
          name: "LOOCV Accuracy",
          type: "line",
          smooth: 0.2,
          itemStyle: { color: "#10B981" },
          lineStyle: { width: 2.5 },
          data: snapshots.map((s) =>
            s.loocvAccuracy !== null ? Number((s.loocvAccuracy * 100).toFixed(1)) : null
          ),
        },
        {
          name: "Avg Intra Cosine",
          type: "line",
          smooth: 0.2,
          itemStyle: { color: "#2563EB" },
          data: snapshots.map((s) =>
            s.avgIntraCosine !== null ? Number((s.avgIntraCosine * 100).toFixed(1)) : null
          ),
        },
        {
          name: "Avg Inter Cosine",
          type: "line",
          smooth: 0.2,
          lineStyle: { type: "dashed" },
          itemStyle: { color: "#EF4444" },
          data: snapshots.map((s) =>
            s.avgInterCosine !== null ? Number((s.avgInterCosine * 100).toFixed(1)) : null
          ),
        },
        {
          name: "Verified Samples",
          type: "bar",
          yAxisIndex: 1,
          barMaxWidth: 24,
          itemStyle: { color: "rgba(6, 182, 212, 0.35)" },
          data: snapshots.map((s) => s.verifiedSampleCount),
        },
      ],
    };
  }, [snapshots]);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        {/* Chart 1: Recognition & Confidence Progression */}
        <LayerCard>
          <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
            <div className="flex items-center gap-2">
              <ChartLineUpIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Recognition Rate &amp; Confidence Over Time
              </span>
            </div>
            <Badge variant="outline">{recognitionTimeline.length} buckets</Badge>
          </LayerCard.Secondary>
          <LayerCard.Primary className="p-4">
            {recognitionTimeline.length === 0 ? (
              <Empty
                icon={<ChartLineUpIcon size={32} />}
                title="No sightings recorded in this time window"
                description="Once the Jetson detects faces on camera, recognition rate and confidence progression will appear here."
              />
            ) : (
              <EChartBox option={recognitionOption} height={290} />
            )}
          </LayerCard.Primary>
        </LayerCard>

        {/* Chart 2: Cumulative Knowledge Base Growth */}
        <LayerCard>
          <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
            <div className="flex items-center gap-2">
              <DatabaseIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Knowledge Base &amp; Training Corpus Growth
              </span>
            </div>
            <Badge variant="info">{data.summary.verifiedSampleCount} verified prototypes</Badge>
          </LayerCard.Secondary>
          <LayerCard.Primary className="p-4">
            {growthTimeline.length === 0 ? (
              <Empty
                icon={<DatabaseIcon size={32} />}
                title="No sample growth data yet"
                description="Enrolled camera crops and admin uploads build cumulative identity coverage over time."
              />
            ) : (
              <EChartBox option={growthOption} height={290} />
            )}
          </LayerCard.Primary>
        </LayerCard>
      </div>

      {/* Chart 3: Version Checkpoints */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <SparkleIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Versioned Model Checkpoints (face_model_snapshots)
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs text-kumo-subtle">
            <span>{snapshots.length} recorded checkpoints</span>
            <span>· Click &ldquo;Snapshot&rdquo; above anytime to record a baseline</span>
          </div>
        </LayerCard.Secondary>
        <LayerCard.Primary className="p-4">
          {snapshots.length === 0 ? (
            <Empty
              icon={<SparkleIcon size={32} />}
              title="No checkpoints recorded yet"
              description="Snapshots are logged automatically across sync versions, uploads, and threshold updates."
            />
          ) : (
            <EChartBox option={snapshotsOption} height={260} />
          )}
        </LayerCard.Primary>
      </LayerCard>

      {/* Recent Learning Audit Events */}
      <LayerCard className="overflow-hidden">
        <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
          <div className="flex items-center gap-2">
            <PulseIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Recent Model Learning &amp; Curation Events
            </span>
          </div>
          <Badge variant="outline">Last {recentLearningEvents.length}</Badge>
        </LayerCard.Secondary>

        {recentLearningEvents.length === 0 ? (
          <Empty
            icon={<PulseIcon size={32} />}
            title="No learning events recorded yet"
            description="Naming unidentified groups, verifying crops, or uploading training photos appears here."
          />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Timestamp</Table.Head>
                  <Table.Head>Event</Table.Head>
                  <Table.Head>Details</Table.Head>
                  <Table.Head>Admin</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {recentLearningEvents.map((ev) => {
                  const badge = fmtActionLabel(ev.action);
                  return (
                    <Table.Row key={ev.id}>
                      <Table.Cell className="whitespace-nowrap font-mono text-xs text-kumo-subtle">
                        {formatDateTimeWithSeconds(ev.createdAt)}
                      </Table.Cell>
                      <Table.Cell>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                      </Table.Cell>
                      <Table.Cell className="text-xs text-kumo-strong">
                        {describeEventDetail(ev.metadata ?? {})}
                      </Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle">
                        {ev.actorEmail || "system"}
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
