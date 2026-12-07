import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  PanResponder,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { VideoView, useVideoPlayer, type VideoSource } from "expo-video";
import { Ionicons } from "@expo/vector-icons";
import type { AuthSession, ParsedRecording } from "../types";
import { buildLiveStreamSource, buildRecordingSource } from "../lib/api";
import { formatBytes, formatLocalDateTime, formatLocalTime } from "../lib/recordings";

interface LivePlayerViewProps {
  session: AuthSession;
  hlsLive: boolean;
  onReconnect: () => void;
  reloadKey: number;
}

export function LivePlayerView({
  session,
  hlsLive,
  onReconnect,
  reloadKey,
}: LivePlayerViewProps) {
  const [source, setSource] = useState<VideoSource>(() =>
    buildLiveStreamSource(session, reloadKey)
  );
  const [status, setStatus] = useState<"idle" | "loading" | "readyToPlay" | "error">(
    "loading"
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);

  const player = useVideoPlayer(source, (p) => {
    p.muted = muted;
    p.play();
  });

  useEffect(() => {
    const next = buildLiveStreamSource(session, reloadKey);
    setSource(next);
    setErrorMsg(null);
    void player.replaceAsync(next).then(() => player.play()).catch(() => undefined);
  }, [session, reloadKey, player]);

  useEffect(() => {
    player.muted = muted;
  }, [muted, player]);

  useEffect(() => {
    const sub = player.addListener("statusChange", (ev) => {
      setStatus(ev.status);
      if (ev.status === "error") {
        setErrorMsg(
          ev.error?.message || "Live HLS stream unavailable or currently offline."
        );
      } else if (ev.status === "readyToPlay") {
        setErrorMsg(null);
      }
    });
    return () => sub.remove();
  }, [player]);

  return (
    <View style={styles.stageCard}>
      <View style={styles.stageHeader}>
        <View style={styles.rowCenter}>
          <View
            style={[
              styles.dot,
              hlsLive && status === "readyToPlay" ? styles.dotLive : styles.dotOffline,
            ]}
          />
          <Text style={styles.stageTitle}>
            {hlsLive ? "Live Camera Feed" : "Camera Stream Offline"}
          </Text>
        </View>
        <View style={styles.rowCenter}>
          <Pressable
            onPress={() => setMuted((m) => !m)}
            style={styles.iconPillBtn}
            accessibilityLabel={muted ? "Unmute live audio" : "Mute live audio"}
          >
            <Ionicons
              name={muted ? "volume-mute" : "volume-high"}
              size={15}
              color="#e4e4e7"
            />
          </Pressable>
          <Pressable onPress={onReconnect} style={styles.iconPillBtn}>
            <Ionicons name="refresh" size={15} color="#38bdf8" />
            <Text style={styles.iconPillText}>Reconnect</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.videoFrame}>
        <VideoView
          player={player}
          style={styles.video}
          contentFit="contain"
          nativeControls
          fullscreenOptions={{ enable: true }}
        />
        {status === "loading" && (
          <View style={styles.overlayCenter} pointerEvents="none">
            <ActivityIndicator size="large" color="#38bdf8" />
            <Text style={styles.overlayText}>Connecting live HLS...</Text>
          </View>
        )}
        {status === "error" && (
          <View style={styles.overlayError}>
            <Ionicons name="warning-outline" size={26} color="#fca5a5" />
            <Text style={styles.overlayErrorText}>
              {errorMsg || "Live stream offline."}
            </Text>
            <Pressable onPress={onReconnect} style={styles.retryBtn}>
              <Text style={styles.retryBtnText}>Retry Live Feed</Text>
            </Pressable>
          </View>
        )}
      </View>
    </View>
  );
}

interface ArchivePlayerViewProps {
  session: AuthSession;
  clips: ParsedRecording[];
  activeIndex: number;
  initialSeekSec: number;
  seekTrigger: number;
  continuousPlay: boolean;
  onToggleContinuous: (next: boolean) => void;
  onSelectIndex: (index: number, seekSec?: number) => void;
}

const SPEED_OPTIONS = [1, 1.5, 2];

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const whole = Math.floor(sec);
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function ArchivePlayerView({
  session,
  clips,
  activeIndex,
  initialSeekSec,
  seekTrigger,
  continuousPlay,
  onToggleContinuous,
  onSelectIndex,
}: ArchivePlayerViewProps) {
  const activeClip = clips[activeIndex] ?? null;
  const [status, setStatus] = useState<"idle" | "loading" | "readyToPlay" | "error">(
    "idle"
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [speed, setSpeed] = useState<number>(1);
  const [autoSkipNote, setAutoSkipNote] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [positionSec, setPositionSec] = useState<number>(0);
  const [bufferedSec, setBufferedSec] = useState<number>(0);
  const [durationSec, setDurationSec] = useState<number>(0);
  const [scrubSec, setScrubSec] = useState<number | null>(null);

  const pendingSeekRef = useRef<number>(initialSeekSec);
  const activeIndexRef = useRef(activeIndex);
  const clipsLenRef = useRef(clips.length);
  const continuousRef = useRef(continuousPlay);
  const consecutiveErrRef = useRef(0);
  const durationRef = useRef(0);
  const scrubSecRef = useRef<number | null>(null);
  const trackWidthRef = useRef<number>(1);
  const grantLocXRef = useRef<number>(0);

  activeIndexRef.current = activeIndex;
  clipsLenRef.current = clips.length;
  continuousRef.current = continuousPlay;
  durationRef.current = durationSec;

  const initialSource: VideoSource = activeClip
    ? buildRecordingSource(session, activeClip.key)
    : null;

  const player = useVideoPlayer(initialSource, (p) => {
    p.timeUpdateEventInterval = 0.5;
    p.playbackRate = speed;
    if (activeClip) {
      p.play();
    }
  });

  useEffect(() => {
    pendingSeekRef.current = initialSeekSec;
  }, [initialSeekSec, seekTrigger, activeIndex]);

  useEffect(() => {
    player.playbackRate = speed;
  }, [speed, player]);

  useEffect(() => {
    if (!activeClip) return;
    setErrorMsg(null);
    setAutoSkipNote(null);
    setPositionSec(0);
    setBufferedSec(0);
    setDurationSec(0);
    setScrubSec(null);
    scrubSecRef.current = null;
    const src = buildRecordingSource(session, activeClip.key);
    let cancelled = false;

    void player
      .replaceAsync(src)
      .then(() => {
        if (cancelled) return;
        player.timeUpdateEventInterval = 0.5;
        player.playbackRate = speed;
        player.play();
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Failed to load clip.");
      });

    return () => {
      cancelled = true;
    };
  }, [session, activeClip?.key, seekTrigger, player]);

  useEffect(() => {
    const statusSub = player.addListener("statusChange", (ev) => {
      setStatus(ev.status);
      if (ev.status === "readyToPlay") {
        consecutiveErrRef.current = 0;
        setErrorMsg(null);
        if (Number.isFinite(player.duration) && player.duration > 0) {
          setDurationSec(player.duration);
        }
        if (pendingSeekRef.current > 0.5) {
          const target = pendingSeekRef.current;
          pendingSeekRef.current = 0;
          const maxSeek = player.duration > 1 ? Math.max(0, player.duration - 0.5) : target;
          const clamped = Math.min(target, maxSeek);
          player.currentTime = clamped;
          setPositionSec(clamped);
        }
        player.play();
      } else if (ev.status === "error") {
        const msg = ev.error?.message || "Clip failed to decode or stream.";
        setErrorMsg(msg);
        if (
          continuousRef.current &&
          activeIndexRef.current + 1 < clipsLenRef.current &&
          consecutiveErrRef.current < 3
        ) {
          consecutiveErrRef.current += 1;
          setAutoSkipNote("Skipping unreadable clip to next segment...");
          setTimeout(() => {
            onSelectIndex(activeIndexRef.current + 1, 0);
          }, 900);
        }
      }
    });

    const sourceLoadSub = player.addListener("sourceLoad", () => {
      if (Number.isFinite(player.duration) && player.duration > 0) {
        setDurationSec(player.duration);
      }
    });

    const playingSub = player.addListener("playingChange", (ev) => {
      setIsPlaying(ev.isPlaying);
    });

    const timeSub = player.addListener("timeUpdate", (ev) => {
      if (scrubSecRef.current === null && Number.isFinite(ev.currentTime)) {
        setPositionSec(Math.max(0, ev.currentTime));
      }
      if (Number.isFinite(ev.bufferedPosition)) {
        setBufferedSec(Math.max(0, ev.bufferedPosition));
      }
      if (Number.isFinite(player.duration) && player.duration > 0) {
        setDurationSec(player.duration);
      }
    });

    const endSub = player.addListener("playToEnd", () => {
      if (continuousRef.current && activeIndexRef.current + 1 < clipsLenRef.current) {
        onSelectIndex(activeIndexRef.current + 1, 0);
      }
    });

    return () => {
      statusSub.remove();
      sourceLoadSub.remove();
      playingSub.remove();
      timeSub.remove();
      endSub.remove();
    };
  }, [player, onSelectIndex]);

  const seekToSec = (targetSec: number) => {
    const dur = durationRef.current;
    if (dur <= 0) return;
    const clamped = Math.max(0, Math.min(dur - 0.25, targetSec));
    player.currentTime = clamped;
    setPositionSec(clamped);
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => durationRef.current > 0,
      onMoveShouldSetPanResponder: () => durationRef.current > 0,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (evt) => {
        const dur = durationRef.current;
        if (dur <= 0) return;
        const w = Math.max(1, trackWidthRef.current);
        const locX = Math.max(0, Math.min(w, evt.nativeEvent.locationX));
        grantLocXRef.current = locX;
        const target = (locX / w) * dur;
        scrubSecRef.current = target;
        setScrubSec(target);
      },
      onPanResponderMove: (_evt, gestureState) => {
        const dur = durationRef.current;
        if (dur <= 0) return;
        const w = Math.max(1, trackWidthRef.current);
        const relX = Math.max(0, Math.min(w, grantLocXRef.current + gestureState.dx));
        const target = (relX / w) * dur;
        scrubSecRef.current = target;
        setScrubSec(target);
      },
      onPanResponderRelease: () => {
        const finalTarget = scrubSecRef.current;
        scrubSecRef.current = null;
        setScrubSec(null);
        if (finalTarget !== null && durationRef.current > 0) {
          const clamped = Math.max(0, Math.min(durationRef.current - 0.25, finalTarget));
          player.currentTime = clamped;
          setPositionSec(clamped);
        }
      },
      onPanResponderTerminate: () => {
        scrubSecRef.current = null;
        setScrubSec(null);
      },
    })
  ).current;

  const canSeek = durationSec > 0;
  const displayedEndMs =
    activeClip && canSeek
      ? activeClip.startMs + Math.round(durationSec * 1000)
      : activeClip?.endMs ?? 0;
  const displayedPos = scrubSec ?? positionSec;
  const progressPct = canSeek ? Math.max(0, Math.min(100, (displayedPos / durationSec) * 100)) : 0;
  const bufferedPct = canSeek ? Math.max(0, Math.min(100, (bufferedSec / durationSec) * 100)) : 0;

  const hasPrev = activeIndex > 0;
  const hasNext = activeIndex >= 0 && activeIndex + 1 < clips.length;

  return (
    <View style={styles.stageCard}>
      <View style={styles.stageHeader}>
        <View style={styles.rowCenter}>
          <Ionicons name="film-outline" size={16} color="#38bdf8" />
          <Text style={styles.stageTitle} numberOfLines={1}>
            {activeClip
              ? `${formatLocalTime(activeClip.startMs)} → ${formatLocalTime(displayedEndMs)}`
              : "No Archive Clip Selected"}
          </Text>
        </View>
        <View style={styles.rowCenter}>
          <Text style={styles.continuousLabel}>Continuous</Text>
          <Switch
            value={continuousPlay}
            onValueChange={onToggleContinuous}
            trackColor={{ false: "#3f3f46", true: "#0284c7" }}
            thumbColor={continuousPlay ? "#38bdf8" : "#d4d4d8"}
          />
        </View>
      </View>

      <View style={styles.videoFrame}>
        <VideoView
          player={player}
          style={styles.video}
          contentFit="contain"
          nativeControls
          fullscreenOptions={{ enable: true }}
        />
        {!activeClip && (
          <View style={styles.overlayCenter}>
            <Ionicons name="videocam-off-outline" size={28} color="#71717a" />
            <Text style={styles.overlayText}>Pick a date, time, or clip below</Text>
          </View>
        )}
        {activeClip && status === "loading" && (
          <View style={styles.overlayCenter} pointerEvents="none">
            <ActivityIndicator size="large" color="#38bdf8" />
            <Text style={styles.overlayText}>Loading clip...</Text>
          </View>
        )}
        {activeClip && status === "error" && (
          <View style={styles.overlayError}>
            <Ionicons name="warning-outline" size={24} color="#fca5a5" />
            <Text style={styles.overlayErrorText}>{autoSkipNote || errorMsg}</Text>
            {hasNext && (
              <Pressable
                onPress={() => onSelectIndex(activeIndex + 1, 0)}
                style={styles.retryBtn}
              >
                <Text style={styles.retryBtnText}>Skip to Next Clip</Text>
              </Pressable>
            )}
          </View>
        )}
      </View>

      {/* Always-visible Seek Slider + Transport + Continuous Clip Navigation */}
      {activeClip && (
        <View style={styles.archiveControls}>
          <View style={styles.scrubRow}>
            <Text style={styles.timeText}>{formatClock(displayedPos)}</Text>
            <View
              onLayout={(e) => {
                const w = e.nativeEvent.layout.width;
                if (w > 0) trackWidthRef.current = w;
              }}
              pointerEvents="box-only"
              style={styles.scrubTouchArea}
              {...panResponder.panHandlers}
            >
              <View style={styles.scrubTrack}>
                <View style={[styles.scrubBuffered, { width: `${bufferedPct}%` }]} />
                <View
                  style={[
                    styles.scrubFill,
                    { width: `${progressPct}%` },
                    !canSeek && styles.scrubDisabledFill,
                  ]}
                />
                {canSeek && (
                  <View style={[styles.scrubThumb, { left: `${progressPct}%` }]} />
                )}
              </View>
            </View>
            <Text style={styles.timeText}>
              {canSeek ? formatClock(durationSec) : "--:--"}
            </Text>
          </View>

          {!canSeek && status === "readyToPlay" && (
            <Text style={styles.legacyHint}>
              Pre-faststart archive clip — seeking works on newly uploaded clips
            </Text>
          )}

          <View style={styles.transportRow}>
            <Pressable
              disabled={!canSeek}
              onPress={() => seekToSec((scrubSec ?? positionSec) - 10)}
              style={[styles.seekChip, !canSeek && styles.disabledBtn]}
            >
              <Ionicons name="play-back" size={13} color="#e4e4e7" />
              <Text style={styles.seekChipText}>-10s</Text>
            </Pressable>

            <Pressable
              onPress={() => {
                if (isPlaying) {
                  player.pause();
                } else {
                  player.play();
                }
              }}
              style={styles.playPauseBtn}
            >
              <Ionicons
                name={isPlaying ? "pause" : "play"}
                size={15}
                color="#09090b"
              />
              <Text style={styles.playPauseText}>{isPlaying ? "Pause" : "Play"}</Text>
            </Pressable>

            <Pressable
              disabled={!canSeek}
              onPress={() => seekToSec((scrubSec ?? positionSec) + 10)}
              style={[styles.seekChip, !canSeek && styles.disabledBtn]}
            >
              <Text style={styles.seekChipText}>+10s</Text>
              <Ionicons name="play-forward" size={13} color="#e4e4e7" />
            </Pressable>
          </View>

          <View style={styles.archiveMeta}>
            <Text style={styles.metaText} numberOfLines={1}>
              Clip {activeIndex + 1}/{clips.length} · {formatLocalDateTime(activeClip.startMs)} ·{" "}
              {formatBytes(activeClip.size)}
            </Text>
          </View>
          <View style={styles.navBar}>
            <Pressable
              disabled={!hasPrev}
              onPress={() => onSelectIndex(activeIndex - 1, 0)}
              style={[styles.navBtn, !hasPrev && styles.disabledBtn]}
            >
              <Ionicons name="play-skip-back" size={15} color="#f4f4f5" />
              <Text style={styles.navBtnText}>Prev Clip</Text>
            </Pressable>

            <View style={styles.speedRow}>
              {SPEED_OPTIONS.map((sp) => (
                <Pressable
                  key={sp}
                  onPress={() => setSpeed(sp)}
                  style={[styles.speedChip, speed === sp && styles.speedChipActive]}
                >
                  <Text style={[styles.speedText, speed === sp && styles.speedTextActive]}>
                    {sp}×
                  </Text>
                </Pressable>
              ))}
            </View>

            <Pressable
              disabled={!hasNext}
              onPress={() => onSelectIndex(activeIndex + 1, 0)}
              style={[styles.navBtn, !hasNext && styles.disabledBtn]}
            >
              <Text style={styles.navBtnText}>Next Clip</Text>
              <Ionicons name="play-skip-forward" size={15} color="#f4f4f5" />
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  stageCard: {
    backgroundColor: "#18181b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 16,
    overflow: "hidden",
  },
  stageHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: "#27272a",
    gap: 8,
  },
  rowCenter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
  },
  dot: {
    width: 9,
    height: 9,
    borderRadius: 99,
  },
  dotLive: {
    backgroundColor: "#22c55e",
  },
  dotOffline: {
    backgroundColor: "#ef4444",
  },
  stageTitle: {
    color: "#f4f4f5",
    fontSize: 13,
    fontWeight: "700",
  },
  iconPillBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#27272a",
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  iconPillText: {
    color: "#38bdf8",
    fontSize: 12,
    fontWeight: "700",
  },
  continuousLabel: {
    color: "#a1a1aa",
    fontSize: 12,
    fontWeight: "600",
  },
  videoFrame: {
    width: "100%",
    aspectRatio: 16 / 9,
    backgroundColor: "#000000",
    position: "relative",
    justifyContent: "center",
    alignItems: "center",
  },
  video: {
    width: "100%",
    height: "100%",
  },
  overlayCenter: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "rgba(9, 9, 11, 0.55)",
    gap: 8,
    padding: 16,
  },
  overlayText: {
    color: "#e4e4e7",
    fontSize: 12,
    fontWeight: "600",
  },
  overlayError: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "rgba(9, 9, 11, 0.85)",
    gap: 10,
    padding: 16,
  },
  overlayErrorText: {
    color: "#fecaca",
    fontSize: 12,
    textAlign: "center",
  },
  retryBtn: {
    backgroundColor: "#38bdf8",
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  retryBtnText: {
    color: "#09090b",
    fontSize: 12,
    fontWeight: "800",
  },
  archiveControls: {
    padding: 10,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: "#27272a",
  },
  archiveMeta: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  metaText: {
    color: "#a1a1aa",
    fontSize: 11,
  },
  navBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  navBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#27272a",
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  navBtnText: {
    color: "#f4f4f5",
    fontSize: 12,
    fontWeight: "700",
  },
  disabledBtn: {
    opacity: 0.4,
  },
  speedRow: {
    flexDirection: "row",
    gap: 5,
  },
  speedChip: {
    backgroundColor: "#09090b",
    borderWidth: 1,
    borderColor: "#27272a",
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  speedChipActive: {
    borderColor: "#38bdf8",
    backgroundColor: "rgba(56, 189, 248, 0.16)",
  },
  speedText: {
    color: "#a1a1aa",
    fontSize: 12,
    fontWeight: "700",
  },
  speedTextActive: {
    color: "#38bdf8",
  },
  scrubRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  timeText: {
    color: "#d4d4d8",
    fontSize: 11,
    fontVariant: ["tabular-nums"],
    minWidth: 36,
    textAlign: "center",
  },
  scrubTouchArea: {
    flex: 1,
    height: 28,
    justifyContent: "center",
  },
  scrubTrack: {
    height: 5,
    borderRadius: 99,
    backgroundColor: "#27272a",
    position: "relative",
    justifyContent: "center",
  },
  scrubBuffered: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: 99,
    backgroundColor: "#3f3f46",
  },
  scrubFill: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: 99,
    backgroundColor: "#38bdf8",
  },
  scrubDisabledFill: {
    backgroundColor: "#52525b",
  },
  scrubThumb: {
    position: "absolute",
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: "#38bdf8",
    borderWidth: 2,
    borderColor: "#f4f4f5",
    marginLeft: -7,
    top: -4.5,
  },
  legacyHint: {
    color: "#a1a1aa",
    fontSize: 10,
    textAlign: "center",
  },
  transportRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  seekChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#09090b",
    borderWidth: 1,
    borderColor: "#27272a",
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  seekChipText: {
    color: "#e4e4e7",
    fontSize: 12,
    fontWeight: "700",
  },
  playPauseBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#38bdf8",
    borderRadius: 999,
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  playPauseText: {
    color: "#09090b",
    fontSize: 12,
    fontWeight: "800",
  },
});
