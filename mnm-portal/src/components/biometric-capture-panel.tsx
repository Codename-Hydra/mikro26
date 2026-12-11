"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Hls from "hls.js";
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
  ArrowClockwiseIcon,
  BroadcastIcon,
  CameraIcon,
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  CrosshairIcon,
  DownloadSimpleIcon,
  EyeIcon,
  FileCodeIcon,
  PlayIcon,
  ShieldCheckIcon,
  SparkleIcon,
  TrashIcon,
  VideoCameraIcon,
  WarningCircleIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import type {
  BiometricCurrentResponse,
  BiometricSession,
} from "@/lib/biometric";
import { formatBytes, formatDateTimeWithSeconds } from "@/lib/format";

function fmtCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function stopReasonLabel(reason: string | null): string {
  switch (reason) {
    case "peak_locked":
      return "Peak Quality Locked";
    case "target_reached":
      return "Target Score Reached";
    case "timeout":
      return "Capture Window Finished";
    case "manual_stop":
      return "Stopped by Admin";
    case "no_face_found":
      return "No Qualifying Face Detected";
    default:
      return "Completed";
  }
}

function gradeBadgeVariant(
  grade: string | undefined
): "success" | "info" | "warning" | "outline" {
  switch (grade) {
    case "Excellent":
      return "success";
    case "Good":
      return "info";
    case "Acceptable":
      return "warning";
    default:
      return "outline";
  }
}

function triggerFileDownload(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  ta.style.top = "-9999px";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) {
    throw new Error("Clipboard write failed.");
  }
}

function EmbeddingActivationStrip({ bins }: { bins: number[] }) {
  if (bins.length === 0) return null;
  const maxAbs = Math.max(0.05, ...bins.map((b) => Math.abs(b)));
  return (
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
  );
}

export function BiometricCapturePanel() {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const [loading, setLoading] = useState(true);
  const [jetsonOnline, setJetsonOnline] = useState(false);
  const [detectorProvider, setDetectorProvider] = useState<string | null>(null);
  const [session, setSession] = useState<BiometricSession | null>(null);
  const [expiredNotice, setExpiredNotice] = useState(false);
  const [countdownSec, setCountdownSec] = useState<number>(0);

  const [showViewfinder, setShowViewfinder] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);

  // Capture configuration
  const [targetScore, setTargetScore] = useState(82);
  const [maxDurationSec, setMaxDurationSec] = useState(20);
  const [settleSec, setSettleSec] = useState("2.5");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copiedEmbedding, setCopiedEmbedding] = useState(false);

  const loadCurrent = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch("/api/admin/biometric", { cache: "no-store" });
      const json = (await res.json()) as BiometricCurrentResponse & { error?: string };
      if (!res.ok) {
        throw new Error(json.error || "Failed to load biometric capture status.");
      }
      setJetsonOnline(Boolean(json.jetsonOnline));
      setDetectorProvider(json.detectorProvider ?? null);
      setSession(json.session ?? null);
      if (json.session?.expiresAt) {
        const rem = Math.max(
          0,
          Math.floor((Date.parse(json.session.expiresAt) - Date.now()) / 1000)
        );
        setCountdownSec(rem);
      }
      setExpiredNotice(false);
    } catch (err) {
      if (!silent) {
        toastRef.current.add({
          title: "Status load failed",
          description: err instanceof Error ? err.message : "Could not check Jetson biometric API.",
          variant: "error",
        });
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCurrent(false);
  }, [loadCurrent]);

  // Attach live HLS camera preview when Viewfinder is enabled
  useEffect(() => {
    const video = videoRef.current;
    if (!showViewfinder || !video) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      return;
    }

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    setStreamError(null);
    const src = "/api/cctv/live/index.m3u8";

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 5,
        maxBufferLength: 8,
        maxMaxBufferLength: 15,
      });
      hlsRef.current = hls;
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        setStreamError(null);
        void video.play().catch(() => undefined);
      });
      hls.on(Hls.Events.ERROR, (_ev, errData) => {
        if (errData.fatal) {
          setStreamError("Live viewfinder interrupted.");
        }
      });
      return () => {
        hls.destroy();
        if (hlsRef.current === hls) hlsRef.current = null;
      };
    }

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src;
      void video.play().catch(() => undefined);
      return () => {
        video.removeAttribute("src");
        video.load();
      };
    }
  }, [showViewfinder]);

  // Fast poll while actively capturing
  const activeCaptureId = session?.status === "capturing" ? session.id : null;
  useEffect(() => {
    if (!activeCaptureId) return;
    let cancelled = false;

    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/admin/biometric/${activeCaptureId}`, {
          cache: "no-store",
        });
        if (res.status === 410) {
          if (!cancelled) {
            setSession(null);
            setExpiredNotice(true);
          }
          return;
        }
        const json = (await res.json()) as { session?: BiometricSession; error?: string };
        if (!res.ok || !json.session) return;
        if (!cancelled) {
          setSession(json.session);
          if (json.session.status === "completed") {
            toastRef.current.add({
              title: "Best Biometric Face Captured",
              description: `Locked portrait score ${json.session.bestScore?.toFixed(1) ?? "—"} (${stopReasonLabel(json.session.stopReason)}). Ready to download; auto-discards in 10 minutes.`,
              variant: "success",
            });
          } else if (json.session.status === "no_face") {
            toastRef.current.add({
              title: "No Qualifying Face Found",
              description: "Try facing the camera directly with steady lighting and start again.",
              variant: "warning",
            });
          }
        }
      } catch {
        // transient network tick; keep polling
      }
    }, 800);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeCaptureId]);

  // 1-second auto-discard countdown timer once capture completes
  const expiresAtIso =
    session && session.status !== "capturing" ? session.expiresAt : null;
  useEffect(() => {
    if (!expiresAtIso) {
      setCountdownSec(0);
      return;
    }

    const updateTick = () => {
      const rem = Math.max(
        0,
        Math.floor((Date.parse(expiresAtIso) - Date.now()) / 1000)
      );
      setCountdownSec(rem);
      if (rem <= 0) {
        setSession(null);
        setExpiredNotice(true);
      }
    };

    updateTick();
    const timer = setInterval(updateTick, 1000);
    return () => clearInterval(timer);
  }, [expiresAtIso]);

  const handleStartCapture = async () => {
    setBusyAction("start");
    setExpiredNotice(false);
    try {
      const res = await fetch("/api/admin/biometric", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetScore,
          maxDurationSec,
          settleSec: Number(settleSec),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        session?: BiometricSession;
      };
      if (!res.ok || !json.session) {
        throw new Error(json.error || "Failed to start biometric capture.");
      }
      setJetsonOnline(true);
      setSession(json.session);
    } catch (err) {
      toastRef.current.add({
        title: "Capture start failed",
        description: err instanceof Error ? err.message : "Could not start biometric capture.",
        variant: "error",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopCapture = async () => {
    if (!session) return;
    setBusyAction("stop");
    try {
      const res = await fetch(`/api/admin/biometric/${session.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop" }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        session?: BiometricSession;
      };
      if (!res.ok || !json.session) {
        throw new Error(json.error || "Could not stop biometric capture.");
      }
      setSession(json.session);
    } catch (err) {
      toastRef.current.add({
        title: "Stop failed",
        description: err instanceof Error ? err.message : "Could not stop capture.",
        variant: "error",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDiscardCapture = async () => {
    if (!session) return;
    setBusyAction("discard");
    try {
      const res = await fetch(`/api/admin/biometric/${session.id}`, {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 404 && res.status !== 410) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error || "Could not discard captured image.");
      }
      setSession(null);
      setCopiedEmbedding(false);
      setExpiredNotice(false);
      toastRef.current.add({
        title: "Discarded from Memory",
        description: "Ephemeral biometric portrait wiped immediately from Jetson RAM.",
        variant: "info",
      });
    } catch (err) {
      toastRef.current.add({
        title: "Discard failed",
        description: err instanceof Error ? err.message : "Could not discard capture.",
        variant: "error",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyEmbedding = async () => {
    if (!session) return;
    setBusyAction("copy-embedding");
    try {
      const res = await fetch(`/api/admin/biometric/${session.id}/embedding?copy=1`, {
        cache: "no-store",
      });
      if (res.status === 410) {
        setSession(null);
        setExpiredNotice(true);
        toastRef.current.add({
          title: "Capture Expired",
          description: "This biometric capture expired after 10 minutes and was discarded.",
          variant: "warning",
        });
        return;
      }
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error || "Failed to fetch 512-D biometric embedding.");
      }
      await copyTextToClipboard(JSON.stringify(json, null, 2));
      setCopiedEmbedding(true);
      setTimeout(() => setCopiedEmbedding(false), 2500);
      toastRef.current.add({
        title: "512-D ArcFace Embedding Copied",
        description: "Paste directly into AI Model -> Test Recognition (512-D Embedding mode).",
        variant: "success",
      });
    } catch (err) {
      toastRef.current.add({
        title: "Copy failed",
        description:
          err instanceof Error ? err.message : "Could not copy 512-D embedding.",
        variant: "error",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const isCapturing = session?.status === "capturing";
  const isCompleted = session?.status === "completed" && session.hasBestImage;
  const bestMetrics = session?.bestMetrics ?? null;

  const ovalColor = isCompleted
    ? "#10B981"
    : isCapturing
      ? "#3B82F6"
      : "rgba(255,255,255,0.55)";

  return (
    <div className="space-y-6">
      {/* Status & Ephemeral Privacy Strip */}
      <div className="flex flex-col gap-3 rounded-lg border border-kumo-hairline bg-kumo-base px-4 py-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-kumo-subtle">Biometric Capture:</span>
          {jetsonOnline ? (
            <Badge variant="success" className="inline-flex items-center gap-1">
              <BroadcastIcon size={12} weight="fill" />
              Jetson GPU Ready ({detectorProvider === "CUDAExecutionProvider" ? "CUDA" : "ONNX"})
            </Badge>
          ) : (
            <Badge variant="outline">Jetson Offline</Badge>
          )}
          <Badge variant="info" className="inline-flex items-center gap-1">
            <ShieldCheckIcon size={12} weight="fill" />
            Zero-Training Mode (Never Saved to DB or Model)
          </Badge>
          <Badge variant="secondary">10-Min Auto-Discard (RAM Only)</Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={showViewfinder ? "primary" : "secondary"}
            icon={<EyeIcon size={14} />}
            onClick={() => setShowViewfinder((v) => !v)}
          >
            {showViewfinder ? "Hide Viewfinder" : "Show Viewfinder"}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={loading}
            icon={<ArrowClockwiseIcon size={14} />}
            onClick={() => void loadCurrent(false)}
          >
            Refresh
          </Button>
        </div>
      </div>

      {!jetsonOnline && !loading && (
        <Banner
          variant="default"
          icon={<WarningCircleIcon weight="fill" />}
          title="Jetson Orin Biometric GPU Service Offline"
          description="Ensure jetson-face-recog.service is running on the Jetson (port 8775) so live camera frames can be evaluated."
        />
      )}

      {expiredNotice && (
        <Banner
          variant="default"
          icon={<SparkleIcon weight="fill" />}
          title="Previous Biometric Portrait Expired & Discarded"
          description="Per the 10-minute ephemeral retention policy, the captured image bytes were purged cleanly from Jetson RAM."
        />
      )}

      {/* Configuration & Capture Controls */}
      <LayerCard>
        <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <CameraIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Continuous Best-Face Capture Settings
            </span>
          </div>
          <span className="text-xs text-kumo-subtle">
            Auto-stops once a high-scoring frontal, sharp face stabilizes cleanly
          </span>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-5">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 lg:items-center">
            <div className="lg:col-span-3 space-y-1">
              <div className="flex justify-between text-xs">
                <span className="text-kumo-subtle">Target Biometric Score</span>
                <span className="font-mono font-semibold text-kumo-strong">
                  {targetScore}/100
                </span>
              </div>
              <input
                type="range"
                min={60}
                max={95}
                step={1}
                disabled={isCapturing || busyAction !== null}
                value={targetScore}
                onChange={(e) => setTargetScore(Number(e.target.value))}
                className="w-full accent-blue-600"
              />
            </div>

            <div className="lg:col-span-3 space-y-1">
              <div className="flex justify-between text-xs">
                <span className="text-kumo-subtle">Max Capture Window</span>
                <span className="font-mono font-semibold text-kumo-strong">
                  {maxDurationSec}s
                </span>
              </div>
              <input
                type="range"
                min={5}
                max={60}
                step={5}
                disabled={isCapturing || busyAction !== null}
                value={maxDurationSec}
                onChange={(e) => setMaxDurationSec(Number(e.target.value))}
                className="w-full accent-blue-600"
              />
            </div>

            <div className="lg:col-span-2 space-y-1">
              <span className="block text-xs text-kumo-subtle">Stability Settle</span>
              <Tabs
                variant="segmented"
                size="sm"
                value={settleSec}
                onValueChange={(v) => setSettleSec(v)}
                tabs={[
                  { value: "1.5", label: "1.5s" },
                  { value: "2.5", label: "2.5s" },
                  { value: "4.0", label: "4s" },
                ]}
              />
            </div>

            <div className="lg:col-span-4 flex flex-wrap items-center justify-end gap-2">
              {isCapturing ? (
                <>
                  <Button
                    variant="primary"
                    loading={busyAction === "stop"}
                    disabled={!session?.hasBestImage || busyAction !== null}
                    icon={<CheckCircleIcon size={15} weight="fill" />}
                    onClick={() => void handleStopCapture()}
                  >
                    Stop &amp; Lock Best
                  </Button>
                  <Button
                    variant="secondary-destructive"
                    loading={busyAction === "discard"}
                    disabled={busyAction !== null}
                    icon={<XCircleIcon size={15} />}
                    onClick={() => void handleDiscardCapture()}
                  >
                    Cancel &amp; Discard
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  loading={busyAction === "start"}
                  disabled={!jetsonOnline || busyAction !== null}
                  icon={<PlayIcon size={15} weight="fill" />}
                  onClick={() => void handleStartCapture()}
                >
                  {isCompleted ? "Retake Biometric Capture" : "Start Biometric Capture"}
                </Button>
              )}
            </div>
          </div>
        </LayerCard.Primary>
      </LayerCard>

      {/* Two-Column Workspace: Live Viewfinder + Best Captured Biometric Portrait */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Left: Live Camera Viewfinder */}
        <LayerCard className="xl:col-span-6 overflow-hidden">
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <VideoCameraIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Live Camera Viewfinder
              </span>
            </div>
            <div className="flex items-center gap-2 text-xs">
              {isCapturing ? (
                <Badge variant="info">
                  Scanning ({session.remainingCaptureSec.toFixed(1)}s left)
                </Badge>
              ) : (
                <Badge variant="outline">Idle</Badge>
              )}
            </div>
          </LayerCard.Secondary>

          <LayerCard.Primary className="p-4 space-y-3">
            {showViewfinder ? (
              <div className="relative aspect-video overflow-hidden rounded-lg border border-kumo-hairline bg-black">
                <video
                  ref={videoRef}
                  muted
                  playsInline
                  autoPlay
                  className="h-full w-full object-contain"
                />
                {/* Biometric Alignment Guide Overlay */}
                <svg
                  viewBox="0 0 1280 720"
                  className="pointer-events-none absolute inset-0 h-full w-full"
                >
                  <ellipse
                    cx="640"
                    cy="345"
                    rx="155"
                    ry="210"
                    fill="none"
                    stroke={ovalColor}
                    strokeWidth="4"
                    strokeDasharray={isCapturing ? "14,8" : "10,10"}
                  />
                  {bestMetrics && isCapturing && (
                    <rect
                      x={bestMetrics.bboxNorm[0] * 1280}
                      y={bestMetrics.bboxNorm[1] * 720}
                      width={(bestMetrics.bboxNorm[2] - bestMetrics.bboxNorm[0]) * 1280}
                      height={(bestMetrics.bboxNorm[3] - bestMetrics.bboxNorm[1]) * 720}
                      fill="none"
                      stroke="#10B981"
                      strokeWidth="3"
                    />
                  )}
                </svg>
                {streamError && (
                  <div className="absolute inset-x-0 bottom-2 mx-3 rounded bg-black/75 px-3 py-1.5 text-center text-xs text-amber-300">
                    {streamError}
                  </div>
                )}
              </div>
            ) : (
              <Empty
                icon={<VideoCameraIcon size={32} />}
                title="Viewfinder hidden"
                description="Jetson still evaluates live frames directly from /dev/shm when capture starts."
              />
            )}

            {/* Live Progress Strip */}
            {session ? (
              <div className="space-y-2 rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-kumo-strong">
                    {isCapturing
                      ? `Evaluating live frames against target ${session.targetScore}/100...`
                      : stopReasonLabel(session.stopReason)}
                  </div>
                  <div className="font-mono text-kumo-subtle">
                    {session.framesAnalyzed} frames · {session.facesEvaluated} faces ·{" "}
                    {session.elapsedSec.toFixed(1)}s
                  </div>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-kumo-base border border-kumo-hairline">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${Math.min(
                        100,
                        isCapturing
                          ? (session.elapsedSec / Math.max(1, session.maxDurationSec)) * 100
                          : 100
                      )}%`,
                      backgroundColor: isCompleted ? "#10B981" : "#2563EB",
                    }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-kumo-subtle">
                  <span>
                    Current Score:{" "}
                    {session.currentScore !== null ? session.currentScore.toFixed(1) : "—"}
                  </span>
                  <span>
                    Best Locked:{" "}
                    <strong className="text-kumo-strong">
                      {session.bestScore !== null ? `${session.bestScore.toFixed(1)}/100` : "—"}
                    </strong>
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-xs text-kumo-subtle">
                Click <strong>Start Biometric Capture</strong> when the subject faces the camera.
                Once a clear, well-lit frontal portrait stabilizes, capture stops automatically.
              </div>
            )}
          </LayerCard.Primary>
        </LayerCard>

        {/* Right: Best Captured Portrait & Download */}
        <LayerCard className="xl:col-span-6 overflow-hidden">
          <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <CrosshairIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Captured Biometric Portrait (480×600 JPEG)
              </span>
            </div>
            {session && bestMetrics && (
              <div className="flex items-center gap-1.5">
                <Badge variant={gradeBadgeVariant(bestMetrics.grade)}>
                  {bestMetrics.grade} · {bestMetrics.score.toFixed(1)}/100
                </Badge>
              </div>
            )}
          </LayerCard.Secondary>

          <LayerCard.Primary className="p-5 space-y-5">
            {!session || !session.hasBestImage ? (
              <Empty
                icon={<CameraIcon size={36} />}
                title={
                  isCapturing
                    ? "Waiting for a qualifying frontal face..."
                    : session?.status === "no_face"
                      ? "No qualifying face captured"
                      : "No biometric capture in memory"
                }
                description={
                  isCapturing
                    ? "Position the subject inside the oval guide. The highest-scoring portrait will appear here automatically."
                    : "Start capture to sample live frames cleanly without adding anything to the recognition database or training set."
                }
              />
            ) : (
              <>
                {/* 10-Min Auto-Discard Countdown Banner */}
                {isCompleted && session.expiresAt && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-kumo-strong">
                        Ready for Download — Ephemeral RAM Buffer
                      </span>
                      <Badge variant={countdownSec <= 60 ? "warning" : "success"}>
                        Auto-discards in {fmtCountdown(countdownSec)}
                      </Badge>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-kumo-base">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.min(
                            100,
                            (countdownSec / Math.max(1, session.ttlSec)) * 100
                          )}%`,
                          backgroundColor: countdownSec <= 60 ? "#F59E0B" : "#10B981",
                        }}
                      />
                    </div>
                    <div className="text-[11px] text-kumo-subtle">
                      Captured {formatDateTimeWithSeconds(session.bestCapturedAt)} · Guaranteed purge
                      by {formatDateTimeWithSeconds(session.expiresAt)}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-5 sm:grid-cols-12 sm:items-start">
                  {/* 4:5 Portrait Image Preview */}
                  <div className="sm:col-span-5 space-y-2 text-center">
                    <div className="mx-auto aspect-[4/5] max-w-[230px] overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-base shadow-sm">
                      <img
                        src={`/api/admin/biometric/${session.id}/image?variant=portrait&rev=${session.bestRevision}`}
                        alt="Captured biometric portrait"
                        className="h-full w-full object-cover"
                      />
                    </div>
                    <div className="font-mono text-[11px] text-kumo-subtle">
                      480×600 Portrait · {formatBytes(session.portraitBytes)}
                    </div>
                  </div>

                  {/* 5-Factor Biometric Score Breakdown */}
                  {bestMetrics && (
                    <div className="sm:col-span-7 space-y-3">
                      <div className="text-xs font-semibold text-kumo-strong">
                        Biometric Quality Breakdown
                      </div>

                      {[
                        {
                          label: "Detection Confidence (20%)",
                          score: bestMetrics.subScores.det,
                          detail: `${Math.round(bestMetrics.detScore * 100)}% SCRFD`,
                        },
                        {
                          label: "Frontal Pose Alignment (25%)",
                          score: bestMetrics.subScores.pose,
                          detail: `Roll ${bestMetrics.rollDeg.toFixed(1)}° · Yaw ${(bestMetrics.yawErr * 100).toFixed(0)}%`,
                        },
                        {
                          label: "Focus & Sharpness (25%)",
                          score: bestMetrics.subScores.sharpness,
                          detail: `Laplacian ${bestMetrics.laplacianVar.toFixed(0)}`,
                        },
                        {
                          label: "Resolution & Framing (15%)",
                          score: bestMetrics.subScores.framing,
                          detail: `${Math.round(bestMetrics.faceWidthPx)}×${Math.round(bestMetrics.faceHeightPx)}px · ${bestMetrics.edgeMarginOk ? "Margins OK" : "Near Edge"}`,
                        },
                        {
                          label: "Lighting & Exposure (15%)",
                          score: bestMetrics.subScores.lighting,
                          detail: `Y ${bestMetrics.meanLuma.toFixed(0)} · σ ${bestMetrics.contrastStd.toFixed(0)}`,
                        },
                      ].map((row) => (
                        <div key={row.label} className="space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-default">{row.label}</span>
                            <span className="font-mono text-[11px] text-kumo-subtle">
                              {row.detail} · <strong className="text-kumo-strong">{row.score.toFixed(0)}</strong>
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-kumo-elevated">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${Math.max(0, Math.min(100, row.score))}%`,
                                backgroundColor:
                                  row.score >= 80
                                    ? "#10B981"
                                    : row.score >= 60
                                      ? "#3B82F6"
                                      : "#F59E0B",
                              }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 512-D ArcFace Embedding Vector Strip */}
                {isCompleted && session.hasEmbedding && (
                  <div className="rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-3.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-kumo-strong">
                        512-D ArcFace Embedding Vector
                      </span>
                      <Badge variant="info">
                        w600k_mbf.onnx · {session.embeddingDim}-D · L2=
                        {session.embeddingStats?.norm.toFixed(3) ?? "1.000"}
                      </Badge>
                    </div>
                    {session.embeddingStats && (
                      <EmbeddingActivationStrip bins={session.embeddingStats.bins64} />
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-kumo-subtle">
                      <span>
                        Exact L2-normalized vector used during face recognition; auto-discards
                        with the portrait after 10 minutes.
                      </span>
                      {session.embeddingStats && (
                        <span className="font-mono">
                          range [{session.embeddingStats.min.toFixed(3)},{" "}
                          {session.embeddingStats.max.toFixed(3)}]
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* Download & Discard Action Bar */}
                {isCompleted && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-hairline pt-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        icon={<DownloadSimpleIcon size={15} weight="bold" />}
                        onClick={() =>
                          triggerFileDownload(
                            `/api/admin/biometric/${session.id}/image?variant=portrait&download=1`,
                            `biometric-portrait-${session.id.slice(0, 8)}.jpg`
                          )
                        }
                      >
                        Download Portrait (.jpg)
                      </Button>
                      <Button
                        variant="secondary"
                        icon={<DownloadSimpleIcon size={15} />}
                        onClick={() =>
                          triggerFileDownload(
                            `/api/admin/biometric/${session.id}/image?variant=full&download=1`,
                            `biometric-full-${session.id.slice(0, 8)}.jpg`
                          )
                        }
                      >
                        Download Full Frame ({formatBytes(session.fullFrameBytes)})
                      </Button>
                      {session.hasEmbedding && (
                        <>
                          <Button
                            variant="secondary"
                            loading={busyAction === "copy-embedding"}
                            disabled={busyAction !== null}
                            icon={
                              copiedEmbedding ? (
                                <CheckIcon size={15} weight="bold" />
                              ) : (
                                <CopyIcon size={15} />
                              )
                            }
                            onClick={() => void handleCopyEmbedding()}
                          >
                            {copiedEmbedding ? "Copied 512-D Vector" : "Copy 512-D Embedding"}
                          </Button>
                          <Button
                            variant="secondary"
                            disabled={busyAction !== null}
                            icon={<FileCodeIcon size={15} />}
                            onClick={() =>
                              triggerFileDownload(
                                `/api/admin/biometric/${session.id}/embedding?download=1`,
                                `biometric-embedding-${session.id.slice(0, 8)}.json`
                              )
                            }
                          >
                            Download Embedding (.json)
                          </Button>
                        </>
                      )}
                    </div>

                    <Button
                      variant="secondary-destructive"
                      loading={busyAction === "discard"}
                      disabled={busyAction !== null}
                      icon={<TrashIcon size={15} />}
                      onClick={() => void handleDiscardCapture()}
                    >
                      Discard Now
                    </Button>
                  </div>
                )}
              </>
            )}
          </LayerCard.Primary>
        </LayerCard>
      </div>
    </div>
  );
}
