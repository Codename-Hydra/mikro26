"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Badge,
  Banner,
  Button,
  Dialog,
  Empty,
  Input,
  LayerCard,
  Select,
  Tabs,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  BroadcastIcon,
  CheckIcon,
  GitMergeIcon,
  ScanSmileyIcon,
  SparkleIcon,
  TrashIcon,
  UserCheckIcon,
  UserFocusIcon,
  UserMinusIcon,
  UserPlusIcon,
  UsersIcon,
  XIcon,
} from "@phosphor-icons/react";
import { formatDateTime, formatDateTimeWithSeconds } from "@/lib/format";

interface AdminSampleItem {
  id: string;
  detScore: number;
  matchCosine: number | null;
  matchConfidence: number | null;
  qualityScore: number;
  adminVerified: boolean;
  capturedAt: string;
}

interface UnidentifiedGroupAdmin {
  id: string;
  displayNumber: number;
  label: string;
  coverSampleId: string | null;
  sampleCount: number;
  sightingCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  suggestedPerson: {
    personId: string;
    personName: string;
    confidence: number;
    cosine: number;
  } | null;
  samples: AdminSampleItem[];
}

interface NamedPersonAdmin {
  id: string;
  name: string;
  note: string | null;
  coverSampleId: string | null;
  matchThreshold: number;
  verifiedSampleCount: number;
  unverifiedSampleCount: number;
  sampleCount: number;
  negativeCount: number;
  sightingCount: number;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
  samples: AdminSampleItem[];
}

interface AdminFacesResponse {
  syncVersion: number;
  engineOnline: boolean;
  lastHeartbeatAt: string | null;
  falsePositiveCount: number;
  unverifiedClassifiedCount: number;
  unidentifiedGroups: UnidentifiedGroupAdmin[];
  people: NamedPersonAdmin[];
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${Math.round(v * 100)}%`;
}

export function FacesAdminPanel() {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const hasAutoPickedTabRef = useRef(false);

  const [subTab, setSubTab] = useState<"unidentified" | "verify" | "people">("unidentified");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [data, setData] = useState<AdminFacesResponse | null>(null);

  const [draftNames, setDraftNames] = useState<Record<string, string>>({});
  const [draftNotes, setDraftNotes] = useState<Record<string, string>>({});
  const [mergeTargets, setMergeTargets] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Move single sample dialog
  const [moveSampleTarget, setMoveSampleTarget] = useState<{
    sampleId: string;
    fromLabel: string;
    fromPersonId?: string;
  } | null>(null);
  const [moveTargetPersonId, setMoveTargetPersonId] = useState<string>("");

  // Edit person dialog
  const [editPerson, setEditPerson] = useState<NamedPersonAdmin | null>(null);
  const [editName, setEditName] = useState("");
  const [editNote, setEditNote] = useState("");

  // Delete person dialog
  const [deletePerson, setDeletePerson] = useState<NamedPersonAdmin | null>(null);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);

    try {
      const res = await fetch("/api/admin/faces", { cache: "no-store" });
      const json = (await res.json()) as AdminFacesResponse & { error?: string };
      if (!res.ok) {
        throw new Error(json.error || "Failed to load face curation data.");
      }
      setData(json);
      if (!hasAutoPickedTabRef.current) {
        hasAutoPickedTabRef.current = true;
        if (json.unidentifiedGroups.length === 0 && json.unverifiedClassifiedCount > 0) {
          setSubTab("verify");
        }
      }
    } catch (err) {
      if (!silent) {
        toastRef.current.add({
          title: "Face curation load failed",
          description: err instanceof Error ? err.message : "Could not load admin face data.",
          variant: "error",
        });
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
    const id = setInterval(() => void loadData(true), 12_000);
    return () => clearInterval(id);
  }, [loadData]);

  const peopleSelectItems = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of data?.people ?? []) {
      map[p.id] = p.note ? `${p.name} (${p.note})` : p.name;
    }
    return map;
  }, [data?.people]);

  const moveSelectItems = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of data?.people ?? []) {
      if (moveSampleTarget?.fromPersonId && p.id === moveSampleTarget.fromPersonId) {
        continue;
      }
      map[p.id] = p.note ? `${p.name} (${p.note})` : p.name;
    }
    return map;
  }, [data?.people, moveSampleTarget?.fromPersonId]);

  const handleIdentifyNew = async (group: UnidentifiedGroupAdmin, e: React.FormEvent) => {
    e.preventDefault();
    const name = (draftNames[group.id] || "").trim();
    if (!name) return;
    const note = (draftNotes[group.id] || "").trim() || undefined;

    setBusyKey(`identify-${group.id}`);
    try {
      const res = await fetch(`/api/admin/faces/groups/${group.id}/identify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "new", name, note }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        personName?: string;
        syncVersion?: number;
      };
      if (!res.ok) {
        throw new Error(json.error || "Failed to name face group.");
      }

      toastRef.current.add({
        title: "Identity Created & Learned",
        description: `${group.label} named "${json.personName}" (sync v${json.syncVersion}).`,
        variant: "success",
      });
      setDraftNames((prev) => {
        const next = { ...prev };
        delete next[group.id];
        return next;
      });
      setDraftNotes((prev) => {
        const next = { ...prev };
        delete next[group.id];
        return next;
      });
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Identification failed",
        description: err instanceof Error ? err.message : "Could not create person.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleMergeGroup = async (groupId: string, personId: string, label: string) => {
    if (!personId) return;
    setBusyKey(`merge-${groupId}`);
    try {
      const res = await fetch(`/api/admin/faces/groups/${groupId}/identify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "merge", personId }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        personName?: string;
        syncVersion?: number;
      };
      if (!res.ok) {
        throw new Error(json.error || "Failed to merge group.");
      }

      toastRef.current.add({
        title: "Group Merged",
        description: `${label} merged into ${json.personName} (sync v${json.syncVersion}).`,
        variant: "success",
      });
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Merge failed",
        description: err instanceof Error ? err.message : "Could not merge group.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDismissGroup = async (group: UnidentifiedGroupAdmin) => {
    setBusyKey(`dismiss-${group.id}`);
    try {
      const res = await fetch(`/api/admin/faces/groups/${group.id}/dismiss`, {
        method: "POST",
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error || "Failed to dismiss group.");
      }
      toastRef.current.add({
        title: "Group Dismissed",
        description: `${group.label} hidden from unidentified queue.`,
        variant: "info",
      });
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Dismiss failed",
        description: err instanceof Error ? err.message : "Could not dismiss group.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleSampleAction = async (
    sampleId: string,
    action: "verify" | "unverify" | "split" | "discard" | "remove" | "move",
    targetPersonId?: string
  ) => {
    setBusyKey(`sample-${sampleId}-${action}`);
    try {
      const res = await fetch(`/api/admin/faces/samples/${sampleId}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          action === "move" ? { action, targetPersonId } : { action }
        ),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        syncVersion?: number;
        targetName?: string;
        personName?: string;
        verifiedSampleCount?: number;
        matchThreshold?: number;
      };
      if (!res.ok) {
        throw new Error(json.error || "Failed to curate face sample.");
      }

      if (action === "verify") {
        toastRef.current.add({
          title: "Face Verified & Learned",
          description: `${json.personName ?? "Person"} now has ${json.verifiedSampleCount ?? 0} verified prototypes (threshold ${(json.matchThreshold ?? 0.42).toFixed(2)}, sync v${json.syncVersion}). Jetson hot-syncs within 15s.`,
          variant: "success",
        });
      } else if (action === "unverify") {
        toastRef.current.add({
          title: "Verification Removed",
          description: `Returned to unverified auto-matches and recomputed model (sync v${json.syncVersion}).`,
          variant: "info",
        });
      } else if (action === "remove") {
        toastRef.current.add({
          title: "Crop Removed",
          description:
            "Deleted without affecting the AI model (no hard negative or false positive added).",
          variant: "info",
        });
      } else {
        toastRef.current.add({
          title:
            action === "split"
              ? "Face Split & Hard-Negative Learned"
              : action === "move"
                ? `Moved to ${json.targetName ?? "Person"}`
                : "False Positive Suppressed",
          description: `Model updated and queued for Jetson hot-sync (sync v${json.syncVersion}).`,
          variant: "success",
        });
      }
      if (action === "move") {
        setMoveSampleTarget(null);
      }
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Sample update failed",
        description: err instanceof Error ? err.message : "Could not update face sample.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleVerifyAllForPerson = async (person: NamedPersonAdmin) => {
    setBusyKey(`verify-all-${person.id}`);
    try {
      const res = await fetch(`/api/admin/faces/people/${person.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ verifyAllUnverified: true }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        verifiedNowCount?: number;
        verifiedSampleCount?: number;
        matchThreshold?: number;
        syncVersion?: number;
      };
      if (!res.ok) {
        throw new Error(json.error || "Failed to verify face crops.");
      }

      toastRef.current.add({
        title: `Verified ${json.verifiedNowCount ?? person.unverifiedSampleCount} Crops`,
        description: `${person.name} now has ${json.verifiedSampleCount ?? 0} verified prototypes (threshold ${(json.matchThreshold ?? person.matchThreshold).toFixed(2)}, sync v${json.syncVersion}). Jetson hot-syncs within 15s.`,
        variant: "success",
      });
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Bulk verification failed",
        description: err instanceof Error ? err.message : "Could not verify face crops.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdatePerson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editPerson || !editName.trim()) return;
    setBusyKey(`edit-${editPerson.id}`);
    try {
      const res = await fetch(`/api/admin/faces/people/${editPerson.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editName.trim(),
          note: editNote.trim() || null,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error || "Failed to update person.");
      }
      toastRef.current.add({
        title: "Person Updated",
        description: `Saved changes for ${editName.trim()}.`,
        variant: "success",
      });
      setEditPerson(null);
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Update failed",
        description: err instanceof Error ? err.message : "Could not update person.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleSetCover = async (personId: string, sampleId: string) => {
    setBusyKey(`cover-${sampleId}`);
    try {
      const res = await fetch(`/api/admin/faces/people/${personId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ coverSampleId: sampleId }),
      });
      if (!res.ok) throw new Error("Failed to set cover photo.");
      toastRef.current.add({
        title: "Cover Updated",
        variant: "success",
      });
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Cover update failed",
        description: err instanceof Error ? err.message : "Error",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeletePerson = async () => {
    if (!deletePerson) return;
    setBusyKey(`delete-${deletePerson.id}`);
    try {
      const res = await fetch(`/api/admin/faces/people/${deletePerson.id}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed to delete person.");
      toastRef.current.add({
        title: "Person Removed",
        description: `${deletePerson.name} deleted and synced to Jetson.`,
        variant: "info",
      });
      setDeletePerson(null);
      await loadData(true);
    } catch (err) {
      toastRef.current.add({
        title: "Delete failed",
        description: err instanceof Error ? err.message : "Could not delete person.",
        variant: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const groups = data?.unidentifiedGroups ?? [];
  const people = data?.people ?? [];
  const unverifiedTotal =
    data?.unverifiedClassifiedCount ??
    people.reduce((sum, p) => sum + (p.unverifiedSampleCount ?? 0), 0);
  const peopleWithUnverified = people.filter((p) => (p.unverifiedSampleCount ?? 0) > 0);

  return (
    <div className="space-y-6">
      {/* Learning Loop & Engine Strip */}
      <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-base px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-kumo-subtle">Continuous Learning:</span>
          {data?.engineOnline ? (
            <Badge variant="success" className="inline-flex items-center gap-1">
              <BroadcastIcon size={12} weight="fill" />
              Jetson Synced
            </Badge>
          ) : (
            <Badge variant="outline">Jetson Offline</Badge>
          )}
          <Badge variant="info">Model v{data?.syncVersion ?? 1}</Badge>
          <Badge variant="secondary">{people.length} Named People</Badge>
          <Badge variant={groups.length > 0 ? "primary" : "outline"}>
            {groups.length} Unidentified Groups
          </Badge>
          {unverifiedTotal > 0 ? (
            <Badge variant="warning">{unverifiedTotal} Auto-Matches To Verify</Badge>
          ) : (
            people.length > 0 && (
              <Badge variant="success">All Classified Crops Verified</Badge>
            )
          )}
          <Badge variant="outline">
            {data?.falsePositiveCount ?? 0} False Positives Suppressed
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            variant="segmented"
            size="sm"
            value={subTab}
            onValueChange={(v) => setSubTab(v as "unidentified" | "verify" | "people")}
            tabs={[
              { value: "unidentified", label: `Unidentified (${groups.length})` },
              { value: "verify", label: `Verify Classified (${unverifiedTotal})` },
              { value: "people", label: `Named People (${people.length})` },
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

      {loading && !data ? (
        <div className="py-12 text-center text-sm text-kumo-subtle">
          Loading face clusters, embeddings metadata, and curations...
        </div>
      ) : subTab === "unidentified" ? (
        groups.length === 0 ? (
          <LayerCard>
            <Empty
              icon={<ScanSmileyIcon size={36} />}
              title="No unidentified face groups right now"
              description="When new unrecognized visitors appear on camera, Jetson clusters their crops here for review and naming."
            />
          </LayerCard>
        ) : (
          <div className="space-y-5">
            {groups.map((group) => {
              const firstPersonId = people[0]?.id ?? "";
              const selectedMergeId = mergeTargets[group.id] ?? firstPersonId;
              return (
                <LayerCard key={group.id}>
                  <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <ScanSmileyIcon size={17} className="text-kumo-brand" />
                      <span className="text-sm font-semibold text-kumo-strong">
                        {group.label}
                      </span>
                      <Badge variant="outline">{group.sampleCount} crops</Badge>
                      <Badge variant="secondary">{group.sightingCount} sightings</Badge>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-kumo-subtle">
                      <span>
                        {formatDateTimeWithSeconds(group.firstSeenAt)} →{" "}
                        {formatDateTimeWithSeconds(group.lastSeenAt)}
                      </span>
                      <Button
                        size="sm"
                        variant="secondary-destructive"
                        loading={busyKey === `dismiss-${group.id}`}
                        disabled={busyKey !== null}
                        icon={<TrashIcon size={14} />}
                        onClick={() => void handleDismissGroup(group)}
                      >
                        Dismiss
                      </Button>
                    </div>
                  </LayerCard.Secondary>

                  <LayerCard.Primary className="p-5 space-y-5">
                    {group.suggestedPerson && (
                      <Banner
                        variant="default"
                        icon={<SparkleIcon weight="fill" />}
                        title={`AI Match Suggestion: ${group.suggestedPerson.personName}`}
                        description={`Group centroid matches ${group.suggestedPerson.personName} at ${fmtPct(group.suggestedPerson.confidence)} confidence (cosine ${group.suggestedPerson.cosine.toFixed(2)}).`}
                        action={
                          <Button
                            size="sm"
                            variant="primary"
                            loading={busyKey === `merge-${group.id}`}
                            disabled={busyKey !== null}
                            icon={<GitMergeIcon size={14} />}
                            onClick={() =>
                              void handleMergeGroup(
                                group.id,
                                group.suggestedPerson!.personId,
                                group.label
                              )
                            }
                          >
                            Confirm Merge → {group.suggestedPerson.personName}
                          </Button>
                        }
                      />
                    )}

                    {/* Face Crop Grid (sorted lowest match confidence first to spot outliers) */}
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
                      {group.samples.map((sample) => {
                        const borderline =
                          sample.matchConfidence !== null && sample.matchConfidence < 0.65;
                        return (
                          <div
                            key={sample.id}
                            className={`rounded-lg border p-2 space-y-2 ${
                              borderline
                                ? "border-amber-500/70 bg-amber-500/5"
                                : "border-kumo-hairline bg-kumo-elevated"
                            }`}
                          >
                            <div className="relative aspect-square overflow-hidden rounded-md bg-black/20">
                              <img
                                src={`/api/faces/samples/${sample.id}/image`}
                                alt={group.label}
                                className="h-full w-full object-cover"
                              />
                              {borderline && (
                                <span className="absolute top-1 left-1 rounded bg-amber-600/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                                  Outlier?
                                </span>
                              )}
                            </div>

                            <div className="space-y-1 text-[11px]">
                              <div className="flex items-center justify-between gap-1 font-mono">
                                <Badge variant="info">Det {fmtPct(sample.detScore)}</Badge>
                                <Badge
                                  variant={
                                    sample.matchConfidence === null
                                      ? "outline"
                                      : borderline
                                        ? "warning"
                                        : "success"
                                  }
                                >
                                  {sample.matchConfidence !== null
                                    ? `Match ${fmtPct(sample.matchConfidence)}`
                                    : "Seed"}
                                </Badge>
                              </div>
                              <div className="truncate text-[10px] text-kumo-subtle">
                                {formatDateTimeWithSeconds(sample.capturedAt)}
                              </div>
                            </div>

                            <div className="space-y-1">
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Doesn't belong here: split to new group & teach negative"
                                  loading={busyKey === `sample-${sample.id}-split`}
                                  disabled={busyKey !== null || group.sampleCount <= 1}
                                  onClick={() => void handleSampleAction(sample.id, "split")}
                                >
                                  Split
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Move this face directly to a named person"
                                  disabled={busyKey !== null || people.length === 0}
                                  onClick={() => {
                                    setMoveTargetPersonId(people[0]?.id ?? "");
                                    setMoveSampleTarget({
                                      sampleId: sample.id,
                                      fromLabel: group.label,
                                    });
                                  }}
                                >
                                  Move
                                </Button>
                              </div>
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary-destructive"
                                  title="Not a face (false positive): suppress similar detections globally"
                                  loading={busyKey === `sample-${sample.id}-discard`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "discard")}
                                >
                                  Drop
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Delete crop only — does not affect the AI model"
                                  loading={busyKey === `sample-${sample.id}-remove`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "remove")}
                                >
                                  Remove
                                </Button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Assign Unique Person Name or Merge Bar */}
                    <div className="flex flex-col gap-4 border-t border-kumo-hairline pt-4 lg:flex-row lg:items-end lg:justify-between">
                      <form
                        onSubmit={(e) => void handleIdentifyNew(group, e)}
                        className="flex flex-1 flex-col gap-2.5 sm:flex-row sm:items-end"
                      >
                        <div className="flex-1">
                          <Input
                            label="Assign Unique Person Name"
                            placeholder="e.g. Gabriel Seto / Robot Lab Visitor"
                            value={draftNames[group.id] ?? ""}
                            onChange={(e) =>
                              setDraftNames((prev) => ({
                                ...prev,
                                [group.id]: e.target.value,
                              }))
                            }
                            required
                            disabled={busyKey !== null}
                          />
                        </div>
                        <div className="flex-1">
                          <Input
                            label="Note (Optional)"
                            placeholder="e.g. Lab Member, Researcher"
                            value={draftNotes[group.id] ?? ""}
                            onChange={(e) =>
                              setDraftNotes((prev) => ({
                                ...prev,
                                [group.id]: e.target.value,
                              }))
                            }
                            disabled={busyKey !== null}
                          />
                        </div>
                        <Button
                          type="submit"
                          variant="primary"
                          loading={busyKey === `identify-${group.id}`}
                          disabled={busyKey !== null || !(draftNames[group.id] || "").trim()}
                          icon={<UserPlusIcon size={15} weight="bold" />}
                        >
                          Save Name
                        </Button>
                      </form>

                      {people.length > 0 && (
                        <div className="flex flex-wrap items-end gap-2 lg:pl-4 lg:border-l lg:border-kumo-hairline">
                          <div className="min-w-[200px]">
                            <Select
                              label="Or Merge Into Existing"
                              hideLabel={false}
                              value={selectedMergeId}
                              onValueChange={(v) => {
                                if (v) {
                                  setMergeTargets((prev) => ({ ...prev, [group.id]: v }));
                                }
                              }}
                              items={peopleSelectItems}
                            />
                          </div>
                          <Button
                            variant="secondary"
                            loading={busyKey === `merge-${group.id}`}
                            disabled={busyKey !== null || !selectedMergeId}
                            icon={<GitMergeIcon size={15} />}
                            onClick={() =>
                              void handleMergeGroup(group.id, selectedMergeId, group.label)
                            }
                          >
                            Merge
                          </Button>
                        </div>
                      )}
                    </div>
                  </LayerCard.Primary>
                </LayerCard>
              );
            })}
          </div>
        )
      ) : subTab === "verify" ? (
        peopleWithUnverified.length === 0 ? (
          <LayerCard>
            <Empty
              icon={<UserCheckIcon size={36} />}
              title="All classified faces are verified"
              description="When Jetson automatically classifies new angles or lighting for named people, they appear here for manual verification to strengthen the model."
            />
          </LayerCard>
        ) : (
          <div className="space-y-5">
            <Banner
              variant="default"
              icon={<SparkleIcon weight="fill" />}
              title="Strengthen Recognition With Manual Verification"
              description="Confirming an auto-classified crop promotes it to a 2.5×-weighted protected prototype and hot-syncs to Jetson within 15s. Use Move or Not Me if Jetson misclassified someone, or Remove to delete a crop without affecting the AI."
            />
            {peopleWithUnverified.map((person) => {
              const unverifiedSamples = person.samples.filter((s) => !s.adminVerified);
              return (
                <LayerCard key={person.id}>
                  <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="size-9 overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-base flex items-center justify-center">
                        {person.coverSampleId ? (
                          <img
                            src={`/api/faces/samples/${person.coverSampleId}/image`}
                            alt={person.name}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <UserFocusIcon size={18} className="text-kumo-subtle" />
                        )}
                      </div>
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-kumo-strong">
                            {person.name}
                          </span>
                          {person.note && (
                            <span className="text-xs text-kumo-subtle">· {person.note}</span>
                          )}
                          <Badge variant="warning">
                            {person.unverifiedSampleCount} pending verification
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-kumo-subtle">
                          <span>{person.verifiedSampleCount} verified prototypes</span>
                          <span>· threshold {person.matchThreshold.toFixed(2)}</span>
                        </div>
                      </div>
                    </div>

                    <Button
                      size="sm"
                      variant="primary"
                      loading={busyKey === `verify-all-${person.id}`}
                      disabled={busyKey !== null}
                      icon={<CheckIcon size={14} weight="bold" />}
                      onClick={() => void handleVerifyAllForPerson(person)}
                    >
                      Verify All ({person.unverifiedSampleCount})
                    </Button>
                  </LayerCard.Secondary>

                  <LayerCard.Primary className="p-5">
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
                      {unverifiedSamples.map((sample) => {
                        const borderline =
                          sample.matchConfidence !== null && sample.matchConfidence < 0.7;
                        return (
                          <div
                            key={sample.id}
                            className={`rounded-lg border p-2 space-y-2 ${
                              borderline
                                ? "border-amber-500/70 bg-amber-500/5"
                                : "border-kumo-hairline bg-kumo-elevated"
                            }`}
                          >
                            <div className="relative aspect-square overflow-hidden rounded-md bg-black/20">
                              <img
                                src={`/api/faces/samples/${sample.id}/image`}
                                alt={person.name}
                                className="h-full w-full object-cover"
                              />
                              {borderline && (
                                <span className="absolute top-1 left-1 rounded bg-amber-600/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                                  Borderline?
                                </span>
                              )}
                            </div>

                            <div className="space-y-1 text-[10px]">
                              <div className="flex items-center justify-between gap-1 font-mono">
                                <Badge variant="info">Det {fmtPct(sample.detScore)}</Badge>
                                <Badge
                                  variant={
                                    sample.matchConfidence === null
                                      ? "outline"
                                      : borderline
                                        ? "warning"
                                        : sample.matchConfidence >= 0.8
                                          ? "success"
                                          : "info"
                                  }
                                >
                                  Match {fmtPct(sample.matchConfidence)}
                                </Badge>
                              </div>
                              <div className="flex items-center justify-between gap-1 text-kumo-subtle">
                                <span className="truncate">
                                  {formatDateTimeWithSeconds(sample.capturedAt)}
                                </span>
                                {sample.matchCosine !== null && (
                                  <span className="shrink-0 font-mono">
                                    cos {sample.matchCosine.toFixed(2)}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="space-y-1">
                              <Button
                                size="xs"
                                variant="primary"
                                className="w-full"
                                title="Confirm this classification & promote to 2.5× protected prototype"
                                icon={<CheckIcon size={12} weight="bold" />}
                                loading={busyKey === `sample-${sample.id}-verify`}
                                disabled={busyKey !== null}
                                onClick={() => void handleSampleAction(sample.id, "verify")}
                              >
                                Verify
                              </Button>
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Reassign to another named person & teach negative here"
                                  disabled={busyKey !== null || people.length <= 1}
                                  onClick={() => {
                                    const firstOther = people.find((p) => p.id !== person.id);
                                    setMoveTargetPersonId(firstOther?.id ?? "");
                                    setMoveSampleTarget({
                                      sampleId: sample.id,
                                      fromLabel: person.name,
                                      fromPersonId: person.id,
                                    });
                                  }}
                                >
                                  Move
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Wrong person: split to unidentified & teach hard negative"
                                  loading={busyKey === `sample-${sample.id}-split`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "split")}
                                >
                                  Not Me
                                </Button>
                              </div>
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary-destructive"
                                  title="Not a face (false positive): suppress similar detections globally"
                                  loading={busyKey === `sample-${sample.id}-discard`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "discard")}
                                >
                                  Drop
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Delete crop only — does not affect the AI model"
                                  loading={busyKey === `sample-${sample.id}-remove`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "remove")}
                                >
                                  Remove
                                </Button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </LayerCard.Primary>
                </LayerCard>
              );
            })}
          </div>
        )
      ) : people.length === 0 ? (
        <LayerCard>
          <Empty
            icon={<UsersIcon size={36} />}
            title="No named people yet"
            description="Assign a unique name to any unidentified group first; Jetson will then recognize them automatically."
          />
        </LayerCard>
      ) : (
        <div className="space-y-5">
          {people.map((person) => (
            <LayerCard key={person.id}>
              <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="size-9 overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-base flex items-center justify-center">
                    {person.coverSampleId ? (
                      <img
                        src={`/api/faces/samples/${person.coverSampleId}/image`}
                        alt={person.name}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <UserFocusIcon size={18} className="text-kumo-subtle" />
                    )}
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-kumo-strong">
                        {person.name}
                      </span>
                      {person.note && (
                        <span className="text-xs text-kumo-subtle">· {person.note}</span>
                      )}
                      {person.unverifiedSampleCount > 0 && (
                        <Badge variant="warning">
                          {person.unverifiedSampleCount} unverified
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-kumo-subtle">
                      <span>{person.verifiedSampleCount} verified prototypes</span>
                      <span>· {person.sampleCount} total crops</span>
                      <span>· {person.negativeCount} hard negatives learned</span>
                      <span>· threshold {person.matchThreshold.toFixed(2)}</span>
                      <span>· {person.sightingCount} sightings</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {person.unverifiedSampleCount > 0 && (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={busyKey === `verify-all-${person.id}`}
                      disabled={busyKey !== null}
                      icon={<CheckIcon size={14} weight="bold" />}
                      onClick={() => void handleVerifyAllForPerson(person)}
                    >
                      Verify All ({person.unverifiedSampleCount})
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyKey !== null}
                    onClick={() => {
                      setEditPerson(person);
                      setEditName(person.name);
                      setEditNote(person.note ?? "");
                    }}
                  >
                    Rename / Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary-destructive"
                    disabled={busyKey !== null}
                    icon={<UserMinusIcon size={14} />}
                    onClick={() => setDeletePerson(person)}
                  >
                    Delete
                  </Button>
                </div>
              </LayerCard.Secondary>

              <LayerCard.Primary className="p-5 space-y-3">
                {person.samples.length === 0 ? (
                  <p className="text-xs text-kumo-subtle">No active face crops remaining.</p>
                ) : (
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6">
                    {person.samples.map((sample) => {
                      const isCover = person.coverSampleId === sample.id;
                      return (
                        <div
                          key={sample.id}
                          className={`rounded-lg border p-2 space-y-2 ${
                            isCover
                              ? "border-kumo-brand bg-kumo-tint/40"
                              : !sample.adminVerified
                                ? "border-amber-500/50 bg-amber-500/5"
                                : "border-kumo-hairline bg-kumo-elevated"
                          }`}
                        >
                          <div className="relative aspect-square overflow-hidden rounded-md bg-black/20">
                            <img
                              src={`/api/faces/samples/${sample.id}/image`}
                              alt={person.name}
                              className="h-full w-full object-cover"
                            />
                            {isCover && (
                              <span className="absolute top-1 left-1 rounded bg-kumo-brand px-1.5 py-0.5 text-[10px] font-semibold text-white">
                                Cover
                              </span>
                            )}
                          </div>

                          <div className="flex items-center justify-between gap-1 text-[10px] font-mono">
                            <Badge variant="info">Det {fmtPct(sample.detScore)}</Badge>
                            {sample.adminVerified ? (
                              <Badge variant="success">Verified</Badge>
                            ) : (
                              <Badge variant="warning">
                                Match {fmtPct(sample.matchConfidence)}
                              </Badge>
                            )}
                          </div>

                          <div className="flex items-center justify-between gap-1 text-[10px] text-kumo-subtle">
                            <span className="truncate">{formatDateTime(sample.capturedAt)}</span>
                            {sample.matchCosine !== null && (
                              <span className="shrink-0 font-mono">
                                cos {sample.matchCosine.toFixed(2)}
                              </span>
                            )}
                          </div>

                          {!sample.adminVerified ? (
                            <div className="space-y-1">
                              <Button
                                size="xs"
                                variant="primary"
                                className="w-full"
                                title="Verify classification & promote to 2.5× protected prototype"
                                icon={<CheckIcon size={12} weight="bold" />}
                                loading={busyKey === `sample-${sample.id}-verify`}
                                disabled={busyKey !== null}
                                onClick={() => void handleSampleAction(sample.id, "verify")}
                              >
                                Verify
                              </Button>
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Reassign to another named person & teach negative here"
                                  disabled={busyKey !== null || people.length <= 1}
                                  onClick={() => {
                                    const firstOther = people.find((p) => p.id !== person.id);
                                    setMoveTargetPersonId(firstOther?.id ?? "");
                                    setMoveSampleTarget({
                                      sampleId: sample.id,
                                      fromLabel: person.name,
                                      fromPersonId: person.id,
                                    });
                                  }}
                                >
                                  Move
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Wrong person: split to unidentified & teach hard negative"
                                  loading={busyKey === `sample-${sample.id}-split`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "split")}
                                >
                                  Not Me
                                </Button>
                              </div>
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary-destructive"
                                  title="Not a face (false positive): suppress similar detections globally"
                                  loading={busyKey === `sample-${sample.id}-discard`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "discard")}
                                >
                                  Drop
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Delete crop only — does not affect the AI model"
                                  loading={busyKey === `sample-${sample.id}-remove`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "remove")}
                                >
                                  Remove
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-1">
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant={isCover ? "primary" : "secondary"}
                                  disabled={isCover || busyKey !== null}
                                  onClick={() => void handleSetCover(person.id, sample.id)}
                                >
                                  Cover
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Return crop to unverified status"
                                  loading={busyKey === `sample-${sample.id}-unverify`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "unverify")}
                                >
                                  Unverify
                                </Button>
                              </div>
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Reassign to another named person & teach negative here"
                                  disabled={busyKey !== null || people.length <= 1}
                                  onClick={() => {
                                    const firstOther = people.find((p) => p.id !== person.id);
                                    setMoveTargetPersonId(firstOther?.id ?? "");
                                    setMoveSampleTarget({
                                      sampleId: sample.id,
                                      fromLabel: person.name,
                                      fromPersonId: person.id,
                                    });
                                  }}
                                >
                                  Move
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Wrong person: split to unidentified & teach hard negative"
                                  loading={busyKey === `sample-${sample.id}-split`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "split")}
                                >
                                  Not Me
                                </Button>
                              </div>
                              <div className="grid grid-cols-2 gap-1">
                                <Button
                                  size="xs"
                                  variant="secondary-destructive"
                                  title="Not a face (false positive): suppress similar detections globally"
                                  loading={busyKey === `sample-${sample.id}-discard`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "discard")}
                                >
                                  Drop
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  title="Delete crop only — does not affect the AI model"
                                  loading={busyKey === `sample-${sample.id}-remove`}
                                  disabled={busyKey !== null}
                                  onClick={() => void handleSampleAction(sample.id, "remove")}
                                >
                                  Remove
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </LayerCard.Primary>
            </LayerCard>
          ))}
        </div>
      )}

      {/* Move Single Sample Dialog */}
      <Dialog.Root
        open={Boolean(moveSampleTarget)}
        onOpenChange={(open) => {
          if (!open && !busyKey) setMoveSampleTarget(null);
        }}
      >
        <Dialog size="base" className="p-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-lg font-semibold text-kumo-strong">
                Move Face Crop to Person
              </Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                Reassign this face from {moveSampleTarget?.fromLabel} and record a negative example
                against the previous cluster so Jetson learns the boundary.
              </Dialog.Description>
            </div>
            <Dialog.Close
              aria-label="Close"
              render={(props) => (
                <Button
                  {...props}
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={<XIcon size={16} />}
                  aria-label="Close"
                />
              )}
            />
          </div>

          <div className="space-y-4">
            <Select
              label="Target Person"
              hideLabel={false}
              value={moveTargetPersonId}
              onValueChange={(v) => {
                if (v) setMoveTargetPersonId(v);
              }}
              items={moveSelectItems}
            />

            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                variant="secondary"
                disabled={Boolean(busyKey)}
                onClick={() => setMoveSampleTarget(null)}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={Boolean(
                  moveSampleTarget && busyKey === `sample-${moveSampleTarget.sampleId}-move`
                )}
                disabled={!moveTargetPersonId || !moveSampleTarget}
                icon={<UserCheckIcon size={15} />}
                onClick={() => {
                  if (moveSampleTarget) {
                    void handleSampleAction(
                      moveSampleTarget.sampleId,
                      "move",
                      moveTargetPersonId
                    );
                  }
                }}
              >
                Move &amp; Teach AI
              </Button>
            </div>
          </div>
        </Dialog>
      </Dialog.Root>

      {/* Edit Person Dialog */}
      <Dialog.Root
        open={Boolean(editPerson)}
        onOpenChange={(open) => {
          if (!open && !busyKey) setEditPerson(null);
        }}
      >
        <Dialog size="base" className="p-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-lg font-semibold text-kumo-strong">
                Edit Person Identity
              </Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                Update the unique person identifier or label displayed on the camera sightings
                dashboard.
              </Dialog.Description>
            </div>
            <Dialog.Close
              aria-label="Close"
              render={(props) => (
                <Button
                  {...props}
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={<XIcon size={16} />}
                  aria-label="Close"
                />
              )}
            />
          </div>

          <form onSubmit={handleUpdatePerson} className="space-y-4">
            <Input
              label="Unique Person Name"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              required
              disabled={Boolean(busyKey)}
            />
            <Input
              label="Note (Optional)"
              value={editNote}
              onChange={(e) => setEditNote(e.target.value)}
              disabled={Boolean(busyKey)}
            />
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="secondary"
                disabled={Boolean(busyKey)}
                onClick={() => setEditPerson(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={Boolean(editPerson && busyKey === `edit-${editPerson.id}`)}
                icon={<CheckIcon size={15} />}
              >
                Save Changes
              </Button>
            </div>
          </form>
        </Dialog>
      </Dialog.Root>

      {/* Delete Person Alert Dialog */}
      <Dialog.Root
        role="alertdialog"
        open={Boolean(deletePerson)}
        onOpenChange={(open) => {
          if (!open && !busyKey) setDeletePerson(null);
        }}
      >
        <Dialog size="base" className="p-6">
          <Dialog.Title className="text-lg font-semibold text-kumo-strong">
            Delete Person &quot;{deletePerson?.name}&quot;?
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            This removes {deletePerson?.name}, all of their stored face prototypes, and their
            historical sightings, and syncs the removal to Jetson within 15 seconds.
          </Dialog.Description>
          <div className="mt-6 flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              disabled={Boolean(busyKey)}
              onClick={() => setDeletePerson(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={Boolean(deletePerson && busyKey === `delete-${deletePerson.id}`)}
              onClick={() => void handleDeletePerson()}
            >
              Delete Person
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}
