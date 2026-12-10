"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  Empty,
  LayerCard,
  Table,
  Tabs,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  BroadcastIcon,
  ScanSmileyIcon,
  UserFocusIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { formatDateTimeWithSeconds, formatDuration } from "@/lib/format";

type RangeKey = "1h" | "6h" | "24h" | "7d" | "30d";
type SubjectFilter = "all" | "named" | "unidentified";

interface NamedPersonSummary {
  id: string;
  name: string;
  note: string | null;
  coverSampleId: string | null;
  matchThreshold: number;
  verifiedSampleCount: number;
  sampleCount: number;
  sightingsInRange: number;
  lastSeenAt: string | null;
  isPresentNow: boolean;
}

interface UnidentifiedGroupSummary {
  id: string;
  displayNumber: number;
  label: string;
  coverSampleId: string | null;
  sampleCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  sightingsInRange: number;
  isPresentNow: boolean;
}

interface SightingEntry {
  id: string;
  subjectType: "person" | "unidentified";
  subjectId: string;
  subjectLabel: string;
  sampleId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  durationSec: number;
  frameCount: number;
  detScoreAvg: number;
  detScorePeak: number;
  matchCosineAvg: number | null;
  matchConfidenceAvg: number | null;
  matchConfidencePeak: number | null;
}

interface SightingsApiResponse {
  range: RangeKey;
  serverTime: string;
  engine: {
    online: boolean;
    syncVersion: number;
    lastHeartbeatAt: string | null;
  };
  namedPeople: NamedPersonSummary[];
  unidentifiedGroups: UnidentifiedGroupSummary[];
  sightings: SightingEntry[];
}

function fmtPct(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return `${Math.round(val * 100)}%`;
}

function confidenceVariant(
  val: number | null | undefined
): "success" | "info" | "warning" | "outline" {
  if (val === null || val === undefined || !Number.isFinite(val)) return "outline";
  if (val >= 0.8) return "success";
  if (val >= 0.6) return "info";
  return "warning";
}

export function FacesDashboardPanel() {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const [range, setRange] = useState<RangeKey>("24h");
  const [subjectType, setSubjectType] = useState<SubjectFilter>("all");
  const [selectedSubject, setSelectedSubject] = useState<{
    type: "person" | "unidentified";
    id: string;
    label: string;
  } | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [data, setData] = useState<SightingsApiResponse | null>(null);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);

      try {
        const params = new URLSearchParams({ range, subjectType });
        if (selectedSubject?.type === "person") {
          params.set("personId", selectedSubject.id);
        } else if (selectedSubject?.type === "unidentified") {
          params.set("groupId", selectedSubject.id);
        }
        const res = await fetch(`/api/faces/sightings?${params.toString()}`, {
          cache: "no-store",
        });
        const json = (await res.json()) as SightingsApiResponse & { error?: string };
        if (!res.ok) {
          throw new Error(json.error || "Failed to load face sightings.");
        }
        setData(json);
      } catch (err) {
        if (!silent) {
          toastRef.current.add({
            title: "Face sightings load failed",
            description:
              err instanceof Error ? err.message : "Could not load camera sightings.",
            variant: "error",
          });
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [range, subjectType, selectedSubject]
  );

  useEffect(() => {
    void loadData(false);
    const id = setInterval(() => void loadData(true), 10_000);
    return () => clearInterval(id);
  }, [loadData]);

  const namedPeople = data?.namedPeople ?? [];
  const unidentifiedGroups = data?.unidentifiedGroups ?? [];
  const sightings = data?.sightings ?? [];

  const visibleNamed = subjectType === "unidentified" ? [] : namedPeople;
  const visibleUnidentified = subjectType === "named" ? [] : unidentifiedGroups;
  const presentNowCount =
    namedPeople.filter((p) => p.isPresentNow).length +
    unidentifiedGroups.filter((g) => g.isPresentNow).length;

  return (
    <div className="space-y-6">
      {/* Status & Filter Controls */}
      <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-base px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-kumo-subtle">Jetson Face AI:</span>
          {data?.engine.online ? (
            <Badge variant="success" className="inline-flex items-center gap-1">
              <BroadcastIcon size={12} weight="fill" />
              Online
            </Badge>
          ) : (
            <Badge variant="outline">Offline / Idle</Badge>
          )}
          <Badge variant={presentNowCount > 0 ? "primary" : "secondary"}>
            {presentNowCount} active on camera
          </Badge>
          {data?.engine.lastHeartbeatAt && (
            <span className="text-kumo-subtle">
              Synced {formatDateTimeWithSeconds(data.engine.lastHeartbeatAt)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            variant="segmented"
            size="sm"
            value={subjectType}
            onValueChange={(v) => {
              setSelectedSubject(null);
              setSubjectType(v as SubjectFilter);
            }}
            tabs={[
              { value: "all", label: "All" },
              { value: "named", label: `Named (${namedPeople.length})` },
              { value: "unidentified", label: `Unidentified (${unidentifiedGroups.length})` },
            ]}
          />
          <Tabs
            variant="segmented"
            size="sm"
            value={range}
            onValueChange={(v) => setRange(v as RangeKey)}
            tabs={[
              { value: "1h", label: "1h" },
              { value: "6h", label: "6h" },
              { value: "24h", label: "24h" },
              { value: "7d", label: "7d" },
              { value: "30d", label: "30d" },
            ]}
          />
          <Button
            size="sm"
            variant="secondary"
            loading={refreshing}
            icon={<ArrowClockwiseIcon size={14} />}
            onClick={() => void loadData(true)}
          >
            Refresh
          </Button>
        </div>
      </div>

      {/* People & Unidentified Group Cards */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <UsersThreeIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Recognized People &amp; Unidentified Visitors
            </span>
          </div>
          <span className="text-xs text-kumo-subtle">
            Click a profile card to filter the spotting timeline below
          </span>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-5">
          {loading && !data ? (
            <div className="py-10 text-center text-sm text-kumo-subtle">
              Loading face profiles and sightings...
            </div>
          ) : visibleNamed.length === 0 && visibleUnidentified.length === 0 ? (
            <Empty
              icon={<ScanSmileyIcon size={36} />}
              title="No faces detected yet"
              description="Detected faces appear here once someone passes in front of the Jetson camera."
            />
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {visibleNamed.map((person) => {
                const selected =
                  selectedSubject?.type === "person" && selectedSubject.id === person.id;
                return (
                  <button
                    key={person.id}
                    type="button"
                    onClick={() =>
                      setSelectedSubject(
                        selected
                          ? null
                          : { type: "person", id: person.id, label: person.name }
                      )
                    }
                    className={`flex items-center gap-3 rounded-lg border p-3 text-left transition-colors cursor-pointer ${
                      selected
                        ? "border-kumo-brand bg-kumo-tint ring-1 ring-kumo-brand"
                        : "border-kumo-hairline bg-kumo-elevated hover:bg-kumo-tint/60"
                    }`}
                  >
                    <div className="size-12 shrink-0 overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-base flex items-center justify-center">
                      {person.coverSampleId ? (
                        <img
                          src={`/api/faces/samples/${person.coverSampleId}/image`}
                          alt={person.name}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <UserFocusIcon size={22} className="text-kumo-subtle" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-sm font-semibold text-kumo-strong">
                          {person.name}
                        </span>
                        {person.isPresentNow ? (
                          <Badge variant="success">Spotted Now</Badge>
                        ) : (
                          <Badge variant="info">Named</Badge>
                        )}
                      </div>
                      {person.note && (
                        <div className="truncate text-[11px] text-kumo-subtle">
                          {person.note}
                        </div>
                      )}
                      <div className="text-[11px] text-kumo-subtle">
                        {person.sightingsInRange} sightings ({range}) ·{" "}
                        {person.lastSeenAt
                          ? `Last ${formatDateTimeWithSeconds(person.lastSeenAt)}`
                          : "No sightings"}
                      </div>
                    </div>
                  </button>
                );
              })}

              {visibleUnidentified.map((group) => {
                const selected =
                  selectedSubject?.type === "unidentified" && selectedSubject.id === group.id;
                return (
                  <button
                    key={group.id}
                    type="button"
                    onClick={() =>
                      setSelectedSubject(
                        selected
                          ? null
                          : { type: "unidentified", id: group.id, label: group.label }
                      )
                    }
                    className={`flex items-center gap-3 rounded-lg border p-3 text-left transition-colors cursor-pointer ${
                      selected
                        ? "border-kumo-brand bg-kumo-tint ring-1 ring-kumo-brand"
                        : "border-kumo-hairline bg-kumo-elevated hover:bg-kumo-tint/60"
                    }`}
                  >
                    <div className="size-12 shrink-0 overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-base flex items-center justify-center">
                      {group.coverSampleId ? (
                        <img
                          src={`/api/faces/samples/${group.coverSampleId}/image`}
                          alt={group.label}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <ScanSmileyIcon size={22} className="text-kumo-subtle" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-sm font-semibold text-kumo-strong">
                          {group.label}
                        </span>
                        {group.isPresentNow ? (
                          <Badge variant="primary">Spotted Now</Badge>
                        ) : (
                          <Badge variant="outline">Unidentified</Badge>
                        )}
                      </div>
                      <div className="text-[11px] text-kumo-subtle">
                        {group.sampleCount} samples · {group.sightingsInRange} sightings ({range})
                      </div>
                      <div className="text-[11px] text-kumo-subtle truncate">
                        Last {formatDateTimeWithSeconds(group.lastSeenAt)}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </LayerCard.Primary>
      </LayerCard>

      {/* Camera Spotting Timeline */}
      <LayerCard className="overflow-hidden">
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <UserFocusIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Camera Spotting Timeline ({sightings.length})
            </span>
            {selectedSubject && (
              <Badge variant="info">Filtered: {selectedSubject.label}</Badge>
            )}
          </div>
          {selectedSubject && (
            <Button size="sm" variant="ghost" onClick={() => setSelectedSubject(null)}>
              Show Everyone
            </Button>
          )}
        </LayerCard.Secondary>

        {sightings.length === 0 ? (
          <Empty
            icon={<UserFocusIcon size={36} />}
            title="No sightings in this time window"
            description="Adjust the time range or filter above to view earlier detections."
          />
        ) : (
          <div className="max-h-[480px] overflow-y-auto overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Snapshot</Table.Head>
                  <Table.Head>Identity</Table.Head>
                  <Table.Head>First Spotted</Table.Head>
                  <Table.Head>Last Spotted</Table.Head>
                  <Table.Head>Duration</Table.Head>
                  <Table.Head>Detection Conf</Table.Head>
                  <Table.Head>Classification Conf</Table.Head>
                  <Table.Head>Frames</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {sightings.map((s) => (
                  <Table.Row key={s.id}>
                    <Table.Cell>
                      <div className="size-10 overflow-hidden rounded-md border border-kumo-hairline bg-kumo-elevated flex items-center justify-center">
                        {s.sampleId ? (
                          <img
                            src={`/api/faces/samples/${s.sampleId}/image`}
                            alt={s.subjectLabel}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <ScanSmileyIcon size={18} className="text-kumo-subtle" />
                        )}
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-kumo-strong">
                          {s.subjectLabel}
                        </span>
                        <Badge variant={s.subjectType === "person" ? "info" : "outline"}>
                          {s.subjectType === "person" ? "Named" : "Unidentified"}
                        </Badge>
                      </div>
                    </Table.Cell>
                    <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                      {formatDateTimeWithSeconds(s.firstSeenAt)}
                    </Table.Cell>
                    <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                      {formatDateTimeWithSeconds(s.lastSeenAt)}
                    </Table.Cell>
                    <Table.Cell className="font-mono text-xs text-kumo-default whitespace-nowrap">
                      {formatDuration(s.durationSec)}
                    </Table.Cell>
                    <Table.Cell>
                      <div className="space-y-0.5">
                        <Badge variant={confidenceVariant(s.detScoreAvg)}>
                          Det {fmtPct(s.detScoreAvg)}
                        </Badge>
                        <div className="text-[11px] font-mono text-kumo-subtle">
                          Peak {fmtPct(s.detScorePeak)}
                        </div>
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      {s.matchConfidenceAvg !== null ? (
                        <div className="space-y-0.5">
                          <Badge variant={confidenceVariant(s.matchConfidenceAvg)}>
                            Match {fmtPct(s.matchConfidenceAvg)}
                          </Badge>
                          <div className="text-[11px] font-mono text-kumo-subtle">
                            Peak {fmtPct(s.matchConfidencePeak)}
                            {s.matchCosineAvg !== null
                              ? ` · cos ${s.matchCosineAvg.toFixed(2)}`
                              : ""}
                          </div>
                        </div>
                      ) : (
                        <Badge variant="outline">Initial Seed</Badge>
                      )}
                    </Table.Cell>
                    <Table.Cell className="font-mono text-xs text-kumo-subtle">
                      {s.frameCount}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>
    </div>
  );
}
