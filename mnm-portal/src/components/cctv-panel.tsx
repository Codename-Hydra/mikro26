"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import {
  Badge,
  Banner,
  Button,
  Empty,
  Input,
  LayerCard,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  BroadcastIcon,
  DownloadSimpleIcon,
  FilmStripIcon,
  PlayIcon,
  SlidersHorizontalIcon,
  VideoCameraIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import type {
  CctvRecordingItem,
  CctvStatusResult,
  ServoStatusResult,
} from "@/lib/cctv-helper";
import {
  formatBytes,
  formatDateTimeWithSeconds,
  parseRecordingStartIso,
} from "@/lib/format";

interface CctvApiResponse {
  status: CctvStatusResult;
  statusError: string | null;
  recordings: CctvRecordingItem[];
  recordingsError: string | null;
  servo: ServoStatusResult | null;
  servoError: string | null;
}

export function CctvPanel() {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [data, setData] = useState<CctvApiResponse | null>(null);
  const [dateFilter, setDateFilter] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [archiveState, setArchiveState] = useState<"idle" | "loading" | "ready" | "error">("idle");

  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamReloadKey, setStreamReloadKey] = useState(0);

  const [stepDeg, setStepDeg] = useState("15");
  const [movingServo, setMovingServo] = useState(false);

  const loadData = useCallback(
    async (silent = false, force = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);

      try {
        const params = new URLSearchParams();
        if (dateFilter) params.set("date", dateFilter);
        if (force) params.set("refresh", "1");
        const qs = params.toString() ? `?${params.toString()}` : "";
        const res = await fetch(`/api/cctv${qs}`, { cache: "no-store" });
        const json = (await res.json()) as CctvApiResponse & { error?: string };
        if (!res.ok) {
          throw new Error(json.error || "Failed to load CCTV data.");
        }
        setData(json);
        setSelectedKey((prev) => {
          if (prev && json.recordings.some((r) => r.key === prev)) return prev;
          return null;
        });
      } catch (err) {
        toastRef.current.add({
          title: "CCTV load failed",
          description: err instanceof Error ? err.message : "Could not load CCTV telemetry.",
          variant: "error",
        });
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [dateFilter]
  );

  useEffect(() => {
    void loadData(false, false);
    const id = setInterval(() => void loadData(true, false), 60_000);
    return () => clearInterval(id);
  }, [loadData]);

  useEffect(() => {
    const video = liveVideoRef.current;
    if (!video) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const src = "/api/cctv/live/index.m3u8";
    setStreamError(null);

    if (Hls.isSupported()) {
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let netRetries = 0;
      let lastMediaRecovery = 0;
      let mediaRetries = 0;

      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 6,
        maxBufferLength: 10,
        maxMaxBufferLength: 20,
      });
      hlsRef.current = hls;
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        netRetries = 0;
        setStreamError(null);
        void video.play().catch(() => undefined);
      });
      hls.on(Hls.Events.FRAG_LOADED, () => {
        netRetries = 0;
      });
      hls.on(Hls.Events.ERROR, (_ev, errData) => {
        if (!errData.fatal) return;
        if (errData.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (netRetries >= 5) {
            setStreamError("Live RTMP stream is offline. Click Reconnect to retry.");
            hls.destroy();
            return;
          }
          netRetries += 1;
          setStreamError("Live stream interrupted — retrying...");
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            if (hlsRef.current === hls) {
              hls.startLoad();
            }
          }, 3000);
        } else if (errData.type === Hls.ErrorTypes.MEDIA_ERROR) {
          const now = Date.now();
          if (now - lastMediaRecovery > 15_000) {
            mediaRetries = 0;
          }
          lastMediaRecovery = now;
          if (mediaRetries < 2) {
            mediaRetries += 1;
            hls.recoverMediaError();
          } else {
            setStreamError("Playback decoder error on live stream. Click Reconnect.");
            hls.destroy();
          }
        } else {
          setStreamError("Playback error on live HLS stream.");
          hls.destroy();
        }
      });
      return () => {
        if (retryTimer) clearTimeout(retryTimer);
        hls.destroy();
        hlsRef.current = null;
      };
    }

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src;
      void video.play().catch(() => undefined);
    } else {
      setStreamError("Browser does not support HLS video playback.");
    }
    return undefined;
  }, [streamReloadKey]);

  async function handleServoMove(
    action: "left" | "right" | "center" | "set" | "patrol_on" | "patrol_off",
    explicitValue?: number
  ) {
    setMovingServo(true);
    try {
      const value =
        explicitValue !== undefined
          ? explicitValue
          : action === "left" || action === "right"
          ? Number(stepDeg)
          : undefined;

      const res = await fetch("/api/cctv/servo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, value }),
      });
      const json = (await res.json()) as {
        angle?: number;
        targetAngle?: number;
        moving?: boolean;
        patrol?: boolean;
        patrolSpeedDps?: number;
        patrolPauseSec?: number;
        patrolPauseAngles?: number[];
        error?: string;
        updatedAt?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || "Failed to control servo.");
      }

      setData((prev) =>
        prev
          ? {
              ...prev,
              servoError: null,
              servo: prev.servo
                ? {
                    ...prev.servo,
                    angle: json.angle ?? prev.servo.angle,
                    targetAngle: json.targetAngle ?? json.angle ?? prev.servo.targetAngle,
                    moving: json.moving ?? false,
                    patrol: json.patrol ?? prev.servo.patrol,
                    patrolSpeedDps: json.patrolSpeedDps ?? prev.servo.patrolSpeedDps,
                    patrolPauseSec: json.patrolPauseSec ?? prev.servo.patrolPauseSec,
                    patrolPauseAngles: json.patrolPauseAngles ?? prev.servo.patrolPauseAngles,
                    updatedAt: json.updatedAt ?? prev.servo.updatedAt,
                  }
                : {
                    angle: json.angle ?? 90,
                    targetAngle: json.targetAngle ?? json.angle ?? 90,
                    moving: Boolean(json.moving),
                    minAngle: 0,
                    maxAngle: 180,
                    defaultStep: 15,
                    gpio: 18,
                    pwmEnabled: false,
                    patrol: Boolean(json.patrol),
                    patrolSpeedDps: json.patrolSpeedDps ?? 20,
                    patrolPauseSec: json.patrolPauseSec ?? 1,
                    patrolPauseAngles: json.patrolPauseAngles ?? [0, 30, 60, 90, 120, 150, 180],
                    updatedAt: json.updatedAt ?? new Date().toISOString(),
                  },
            }
          : prev
      );
    } catch (err) {
      toastRef.current.add({
        title: "Servo command failed",
        description: err instanceof Error ? err.message : "Could not reach OpenCR servo controller.",
        variant: "error",
      });
    } finally {
      setMovingServo(false);
    }
  }

  const recordings = data?.recordings ?? [];
  const selectedRec = recordings.find((r) => r.key === selectedKey) ?? null;
  const servoAngle = data?.servo?.angle ?? 90;
  const servoTargetAngle = data?.servo?.targetAngle ?? servoAngle;
  const servoMoving = Boolean(data?.servo?.moving);
  const patrolActive = Boolean(data?.servo?.patrol);

  useEffect(() => {
    if (!patrolActive && !servoMoving) return;
    let active = true;
    const pollServo = async () => {
      try {
        const res = await fetch("/api/cctv/servo", { cache: "no-store" });
        if (!res.ok || !active) return;
        const s = (await res.json()) as ServoStatusResult;
        if (!active) return;
        setData((prev) => (prev ? { ...prev, servoError: null, servo: s } : prev));
      } catch {
        // Ignore transient servo status poll errors
      }
    };
    const intervalMs = servoMoving && !patrolActive ? 750 : 1200;
    const timer = setInterval(() => void pollServo(), intervalMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [patrolActive, servoMoving]);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Live Stream Player */}
        <LayerCard className="lg:col-span-2">
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <VideoCameraIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Live CCTV Feed (RTSP / RTMP → HLS)
              </span>
              {data?.status.hlsLive ? (
                <Badge variant="primary" className="inline-flex items-center gap-1">
                  <BroadcastIcon size={12} weight="fill" />
                  LIVE
                </Badge>
              ) : (
                <Badge variant="outline">Offline</Badge>
              )}
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon={<ArrowClockwiseIcon size={14} />}
              onClick={() => {
                setStreamReloadKey((k) => k + 1);
                void loadData(true, true);
              }}
            >
              Reconnect
            </Button>
          </LayerCard.Secondary>

          <LayerCard.Primary className="p-4 space-y-3">
            {streamError && (
              <Banner
                variant="alert"
                icon={<WarningCircleIcon weight="fill" />}
                title="Live Stream Status"
                description={streamError}
              />
            )}
            <div className="overflow-hidden rounded-lg border border-kumo-hairline bg-black aspect-video flex items-center justify-center">
              <video
                ref={liveVideoRef}
                controls
                muted
                playsInline
                className="h-full w-full object-contain"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-kumo-subtle">
              <span>Jetson Orin C310 → Raspberry Pi → MediaMTX HLS</span>
              <span>
                Archive: <span className="font-mono">{data?.status.bucket ?? "cctv-humanoid"}</span> ·{" "}
                {data?.status.retentionDays ?? 3}-day retention · 5m segments
              </span>
            </div>
          </LayerCard.Primary>
        </LayerCard>

        {/* Manual & Patrol Servo Control */}
        <LayerCard>
          <LayerCard.Secondary className="flex items-center justify-between px-5 py-3.5">
            <div className="flex items-center gap-2">
              <SlidersHorizontalIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Pan Servo (OpenCR Pin {data?.servo?.pin ?? data?.servo?.gpio ?? 9})
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {patrolActive && <Badge variant="primary">PATROL 20°/s</Badge>}
              {!patrolActive && servoMoving && (
                <Badge variant="outline">Moving → {servoTargetAngle}°</Badge>
              )}
              {data?.servo ? (
                <Badge variant="info">{servoAngle}°</Badge>
              ) : (
                <Badge variant="destructive">Offline</Badge>
              )}
            </div>
          </LayerCard.Secondary>

          <LayerCard.Primary className="p-5 space-y-5">
            {data?.servoError && (
              <Banner
                variant="error"
                icon={<WarningCircleIcon weight="fill" />}
                title="Servo Controller Unreachable"
                description={data.servoError}
              />
            )}

            <div className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-kumo-strong">
                    Patrol Mode (0° ↔ 180°)
                  </div>
                  <div className="text-[11px] text-kumo-subtle">
                    Smooth sweep at {data?.servo?.patrolSpeedDps ?? 20}°/s · 1s pause at 0°, 30°, 60°, 90°, 120°, 150°, 180°
                  </div>
                </div>
                <Button
                  size="sm"
                  variant={patrolActive ? "destructive" : "primary"}
                  loading={movingServo}
                  onClick={() =>
                    void handleServoMove(patrolActive ? "patrol_off" : "patrol_on")
                  }
                >
                  {patrolActive ? "Disable Patrol" : "Enable Patrol"}
                </Button>
              </div>
              {patrolActive && (
                <div className="text-[11px] text-kumo-brand font-medium">
                  Patrol active — manual controls locked until disabled.
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-kumo-subtle">
                <span>← Left (180°)</span>
                <span className="font-semibold text-kumo-strong text-sm">
                  Current: {servoAngle}°
                  {servoMoving && servoTargetAngle !== servoAngle
                    ? ` → ${servoTargetAngle}°`
                    : ""}
                </span>
                <span>Right (0°) →</span>
              </div>
              <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-kumo-tint">
                <div
                  className="absolute top-0 h-full w-3 -translate-x-1/2 rounded-full bg-kumo-brand transition-all duration-200"
                  style={{
                    left: `${Math.max(2, Math.min(98, (180 - servoAngle) / 1.8))}%`,
                  }}
                />
              </div>
              <p className="text-[11px] text-kumo-subtle">
                Manual moves sweep smoothly at {data?.servo?.patrolSpeedDps ?? 20}°/s (+{stepDeg}° / −{stepDeg}°).
              </p>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-kumo-subtle">
                Step Size
              </label>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { value: "5", label: "5° Fine" },
                  { value: "15", label: "15° Std" },
                  { value: "30", label: "30° Wide" },
                ].map((opt) => (
                  <Button
                    key={opt.value}
                    size="sm"
                    variant={stepDeg === opt.value ? "primary" : "secondary"}
                    disabled={patrolActive || movingServo}
                    onClick={() => setStepDeg(opt.value)}
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <Button
                variant="primary"
                disabled={patrolActive || movingServo || servoTargetAngle >= 180}
                loading={movingServo}
                onClick={() => void handleServoMove("left")}
                icon={<ArrowLeftIcon size={15} weight="bold" />}
              >
                Left
              </Button>
              <Button
                variant="secondary"
                disabled={patrolActive || movingServo}
                onClick={() => void handleServoMove("center", 90)}
              >
                Center
              </Button>
              <Button
                variant="primary"
                disabled={patrolActive || movingServo || servoTargetAngle <= 0}
                loading={movingServo}
                onClick={() => void handleServoMove("right")}
                icon={<ArrowRightIcon size={15} weight="bold" />}
              >
                Right
              </Button>
            </div>

            <div className="grid grid-cols-5 gap-1.5 pt-1">
              {[0, 45, 90, 135, 180].map((preset) => (
                <Button
                  key={preset}
                  size="sm"
                  variant={servoTargetAngle === preset ? "primary" : "ghost"}
                  disabled={patrolActive || movingServo}
                  onClick={() => void handleServoMove("set", preset)}
                >
                  {preset}°
                </Button>
              ))}
            </div>

            {data?.servo?.updatedAt && (
              <div className="text-[11px] text-kumo-subtle border-t border-kumo-hairline pt-3">
                Last moved: {formatDateTimeWithSeconds(data.servo.updatedAt)}
              </div>
            )}
          </LayerCard.Primary>
        </LayerCard>
      </div>

      {/* Past Footage Archive */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FilmStripIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Past Footage ({recordings.length} clips in Backblaze B2)
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="date"
              aria-label="Filter recordings by date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              className="w-40"
            />
            {dateFilter && (
              <Button size="sm" variant="ghost" onClick={() => setDateFilter("")}>
                All Dates
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              loading={refreshing}
              icon={<ArrowClockwiseIcon size={14} />}
              onClick={() => void loadData(true, true)}
            >
              Refresh
            </Button>
          </div>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-5 space-y-5">
          {data?.recordingsError && (
            <Banner
              variant="error"
              icon={<WarningCircleIcon weight="fill" />}
              title="Backblaze B2 Error"
              description={data.recordingsError}
            />
          )}

          {loading ? (
            <div className="py-10 text-center text-sm text-kumo-subtle">
              Loading stored 5-minute recordings from Backblaze B2...
            </div>
          ) : recordings.length === 0 ? (
            <Empty
              icon={<FilmStripIcon size={28} />}
              title="No stored clips found yet"
              description="Completed 5-minute MP4 segments are uploaded automatically from the VPS to cctv-humanoid and retained for 3 days."
            />
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-5">
              <div className="lg:col-span-3 space-y-3">
                {selectedRec ? (
                  <>
                    <div className="relative overflow-hidden rounded-lg border border-kumo-hairline bg-black aspect-video flex items-center justify-center">
                      <video
                        key={selectedRec.key}
                        controls
                        autoPlay
                        preload="metadata"
                        playsInline
                        src={`/api/cctv/recordings/stream?key=${encodeURIComponent(
                          selectedRec.key
                        )}`}
                        onLoadStart={() => setArchiveState("loading")}
                        onWaiting={() => setArchiveState("loading")}
                        onCanPlay={() => setArchiveState("ready")}
                        onLoadedMetadata={() => setArchiveState("ready")}
                        onPlaying={() => setArchiveState("ready")}
                        onError={() => setArchiveState("error")}
                        className="h-full w-full object-contain"
                      />
                      {archiveState === "loading" && (
                        <div className="pointer-events-none absolute top-2.5 right-2.5 rounded bg-black/75 px-2.5 py-1 text-[11px] font-medium text-white">
                          Buffering clip...
                        </div>
                      )}
                      {archiveState === "error" && (
                        <div className="pointer-events-none absolute top-2.5 right-2.5 rounded bg-red-950/90 px-2.5 py-1 text-[11px] font-medium text-red-200">
                          Failed to load clip
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-kumo-subtle">
                      <div>
                        <span className="font-mono text-kumo-strong">{selectedRec.name}</span>{" "}
                        · {formatBytes(selectedRec.size)} · Recorded{" "}
                        {formatDateTimeWithSeconds(
                          parseRecordingStartIso(selectedRec.name) ?? selectedRec.lastModified
                        )}
                      </div>
                      <a
                        href={`/api/cctv/recordings/stream?key=${encodeURIComponent(
                          selectedRec.key
                        )}&download=1`}
                        className="inline-flex items-center gap-1 rounded-md border border-kumo-hairline px-2.5 py-1 font-medium text-kumo-strong hover:bg-kumo-tint no-underline"
                      >
                        <DownloadSimpleIcon size={14} />
                        Download MP4
                      </a>
                    </div>
                  </>
                ) : (
                  <div className="py-12 text-center text-sm text-kumo-subtle">
                    Select a recording to play.
                  </div>
                )}
              </div>

              <div className="lg:col-span-2 max-h-[420px] overflow-y-auto rounded-lg border border-kumo-hairline divide-y divide-kumo-hairline">
                {recordings.map((rec) => {
                  const active = rec.key === selectedKey;
                  const startIso = parseRecordingStartIso(rec.name) ?? rec.lastModified;
                  return (
                    <div
                      key={rec.key}
                      className={`flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs transition-colors ${
                        active ? "bg-kumo-tint" : "hover:bg-kumo-tint/50"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-mono font-medium text-kumo-strong truncate">
                          {rec.name}
                        </div>
                        <div className="text-[11px] text-kumo-subtle">
                          {formatDateTimeWithSeconds(startIso)} · {formatBytes(rec.size)}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <Button
                          size="sm"
                          variant={active ? "primary" : "secondary"}
                          icon={<PlayIcon size={12} weight="fill" />}
                          onClick={() => setSelectedKey(rec.key)}
                        >
                          {active ? "Playing" : "Play"}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </LayerCard.Primary>
      </LayerCard>
    </div>
  );
}
