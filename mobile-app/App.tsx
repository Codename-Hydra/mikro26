import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import type {
  AuthSession,
  CctvSummaryResponse,
  ParsedRecording,
  ServoAction,
} from "./src/types";
import {
  clearSavedSession,
  DEFAULT_BASE_URL,
  fetchCctvForLocalDate,
  fetchServoStatus,
  loadSavedSession,
  loginViaBrowser,
  moveServo,
  tryVpnAutoLogin,
  UnauthorizedError,
} from "./src/lib/api";
import {
  findClipAndOffsetForTimestamp,
  formatBytes,
  formatDurationSec,
  formatLocalDate,
  formatLocalTime,
} from "./src/lib/recordings";
import { ArchivePlayerView, LivePlayerView } from "./src/components/VideoStage";
import { ServoControlPanel } from "./src/components/ServoControlPanel";
import { DateTimeJumpBar } from "./src/components/DateTimeJumpBar";

type ViewMode = "live" | "archive";

function CctvMobileRoot() {
  const [booting, setBooting] = useState(true);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [serverUrl, setServerUrl] = useState(DEFAULT_BASE_URL);
  const [showServerInput, setShowServerInput] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [mode, setMode] = useState<ViewMode>("live");
  const [liveReloadKey, setLiveReloadKey] = useState(1);

  const [summary, setSummary] = useState<CctvSummaryResponse | null>(null);
  const [clips, setClips] = useState<ParsedRecording[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);

  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [targetTime, setTargetTime] = useState<Date>(() => new Date());
  const [activeClipIndex, setActiveClipIndex] = useState<number>(-1);
  const [seekSec, setSeekSec] = useState<number>(0);
  const [seekTrigger, setSeekTrigger] = useState<number>(0);
  const [continuousPlay, setContinuousPlay] = useState<boolean>(true);
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);

  const [stepDeg, setStepDeg] = useState<number>(15);
  const [movingServo, setMovingServo] = useState<boolean>(false);

  const clipListRef = useRef<FlatList<ParsedRecording> | null>(null);

  // Restore saved session or auto-login over OpenVPN
  useEffect(() => {
    let active = true;
    async function bootstrap() {
      const saved = await loadSavedSession();
      if (saved && active) {
        setServerUrl(saved.baseUrl);
        setSession(saved);
        setBooting(false);
        return;
      }
      const vpnSession = await tryVpnAutoLogin(DEFAULT_BASE_URL);
      if (vpnSession && active) {
        setSession(vpnSession);
      }
      if (active) setBooting(false);
    }
    void bootstrap();
    return () => {
      active = false;
    };
  }, []);

  const handleLogout = useCallback(async () => {
    await clearSavedSession();
    setSession(null);
    setSummary(null);
    setClips([]);
    setActiveClipIndex(-1);
  }, []);

  const loadCctv = useCallback(
    async (
      activeSession: AuthSession,
      dateFilter: Date | null,
      force = false,
      silent = false
    ) => {
      if (!silent) setLoadingData(true);
      else setRefreshing(true);
      setDataError(null);
      try {
        const res = await fetchCctvForLocalDate(activeSession, dateFilter, force);
        setSummary(res.summary);
        setClips(res.clips);
        setActiveClipIndex((prevIdx) => {
          if (res.clips.length === 0) return -1;
          if (prevIdx >= 0 && prevIdx < res.clips.length) return prevIdx;
          return res.clips.length - 1;
        });
        return res.clips;
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          setAuthError("Session expired. Please sign in again.");
          await handleLogout();
          return [];
        }
        setDataError(err instanceof Error ? err.message : "Failed to load CCTV data.");
        return [];
      } finally {
        setLoadingData(false);
        setRefreshing(false);
      }
    },
    [handleLogout]
  );

  useEffect(() => {
    if (!session) return;
    void loadCctv(session, selectedDate, false, false);
  }, [session, selectedDate, loadCctv]);

  // Periodic background status refresh every 60s
  useEffect(() => {
    if (!session) return;
    const id = setInterval(() => {
      void loadCctv(session, selectedDate, false, true);
    }, 60_000);
    return () => clearInterval(id);
  }, [session, selectedDate, loadCctv]);

  // Poll servo state while moving or patrolling
  const servoAngle = summary?.servo?.angle ?? 90;
  const servoMoving = Boolean(summary?.servo?.moving);
  const patrolActive = Boolean(summary?.servo?.patrol);

  useEffect(() => {
    if (!session || (!patrolActive && !servoMoving)) return;
    let active = true;
    const poll = async () => {
      try {
        const nextServo = await fetchServoStatus(session);
        if (!active) return;
        setSummary((prev) =>
          prev ? { ...prev, servoError: null, servo: nextServo } : prev
        );
      } catch {
        // Ignore transient poll errors
      }
    };
    const timer = setInterval(() => void poll(), servoMoving && !patrolActive ? 750 : 1200);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [session, patrolActive, servoMoving]);

  const handleBrowserLogin = async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      const next = await loginViaBrowser(serverUrl);
      setSession(next);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Login failed.");
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVpnRetry = async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      const next = await tryVpnAutoLogin(serverUrl);
      if (!next) {
        setAuthError(
          "OpenVPN tunnel not detected on this server. Connect OpenVPN or use Google Sign-In."
        );
      } else {
        setSession(next);
      }
    } finally {
      setAuthBusy(false);
    }
  };

  const handleServoMove = async (action: ServoAction, explicitValue?: number) => {
    if (!session) return;
    setMovingServo(true);
    try {
      const val =
        explicitValue !== undefined
          ? explicitValue
          : action === "left" || action === "right"
          ? stepDeg
          : undefined;
      const updated = await moveServo(session, action, val);
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              servoError: null,
              servo: {
                ...(prev.servo ?? {
                  minAngle: 0,
                  maxAngle: 180,
                  defaultStep: 15,
                  gpio: 18,
                  pwmEnabled: false,
                }),
                ...updated,
              },
            }
          : prev
      );
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        await handleLogout();
        return;
      }
      Alert.alert(
        "Servo Control Failed",
        err instanceof Error ? err.message : "Unable to reach Pi servo API."
      );
    } finally {
      setMovingServo(false);
    }
  };

  const handleSelectClip = useCallback((idx: number, offsetSec = 0) => {
    setActiveClipIndex(idx);
    setSeekSec(offsetSec);
    setSeekTrigger((t) => t + 1);
    setMode("archive");
    setJumpNotice(null);
    setTimeout(() => {
      try {
        clipListRef.current?.scrollToIndex({ index: idx, animated: true, viewPosition: 0.35 });
      } catch {
        // Ignore out-of-range scroll if list layout isn't ready
      }
    }, 100);
  }, []);

  const handleJumpToDateTime = async (targetDt: Date) => {
    if (!session) return;
    setTargetTime(targetDt);
    const day = new Date(targetDt.getFullYear(), targetDt.getMonth(), targetDt.getDate());
    const dateChanged =
      !selectedDate || formatLocalDate(selectedDate) !== formatLocalDate(day);

    let listToSearch = clips;
    if (dateChanged) {
      setSelectedDate(day);
      listToSearch = await loadCctv(session, day, false, false);
    }

    const match = findClipAndOffsetForTimestamp(listToSearch, targetDt.getTime());
    if (!match) {
      setMode("archive");
      setJumpNotice(`No archived clips found on ${formatLocalDate(day)}.`);
      return;
    }

    handleSelectClip(match.index, match.seekSec);
    const matchedClip = listToSearch[match.index];
    setJumpNotice(
      match.exactMatch
        ? `Jumped to ${formatLocalTime(targetDt.getTime(), false)} (+${Math.round(
            match.seekSec
          )}s into clip)`
        : `Nearest clip at ${formatLocalTime(matchedClip.startMs)}`
    );
  };

  if (booting) {
    return (
      <SafeAreaView style={styles.centerScreen}>
        <ActivityIndicator size="large" color="#38bdf8" />
        <Text style={styles.mutedText}>Checking VPN / saved session...</Text>
      </SafeAreaView>
    );
  }

  if (!session) {
    return (
      <SafeAreaView style={styles.authScreen}>
        <ScrollView contentContainerStyle={styles.authScroll}>
          <View style={styles.authCard}>
            <View style={styles.authBadge}>
              <Ionicons name="videocam" size={16} color="#38bdf8" />
              <Text style={styles.authBadgeText}>MIKRO26 · RUANG KERJA HUMANOID</Text>
            </View>
            <Text style={styles.authTitle}>CCTV Live & Archive</Text>
            <Text style={styles.authDesc}>
              Stream live video, browse continuous multi-clip archive footage by date & time,
              and pan the camera left or right.
            </Text>

            {authError && (
              <View style={styles.authErrBox}>
                <Text style={styles.authErrText}>{authError}</Text>
              </View>
            )}

            <Pressable
              disabled={authBusy}
              onPress={() => void handleBrowserLogin()}
              style={[styles.primaryAuthBtn, authBusy && styles.disabledOpacity]}
            >
              {authBusy ? (
                <ActivityIndicator size="small" color="#09090b" />
              ) : (
                <>
                  <Ionicons name="logo-google" size={18} color="#09090b" />
                  <Text style={styles.primaryAuthText}>
                    Sign in with Google (@student.ub.ac.id)
                  </Text>
                </>
              )}
            </Pressable>

            <Pressable
              disabled={authBusy}
              onPress={() => void handleVpnRetry()}
              style={[styles.secondaryAuthBtn, authBusy && styles.disabledOpacity]}
            >
              <Ionicons name="shield-checkmark-outline" size={18} color="#e4e4e7" />
              <Text style={styles.secondaryAuthText}>Auto-Login via Active OpenVPN</Text>
            </Pressable>

            <Pressable
              onPress={() => setShowServerInput((v) => !v)}
              style={styles.advancedToggle}
            >
              <Text style={styles.advancedToggleText}>
                {showServerInput ? "Hide Server URL" : "Server Settings"}
              </Text>
            </Pressable>

            {showServerInput && (
              <TextInput
                value={serverUrl}
                onChangeText={setServerUrl}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={DEFAULT_BASE_URL}
                placeholderTextColor="#71717a"
                style={styles.urlInput}
              />
            )}
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.screen} edges={["top", "left", "right"]}>
      {/* Top App Bar */}
      <View style={styles.topBar}>
        <View style={{ flex: 1 }}>
          <Text style={styles.topTitle}>RUANG KERJA HUMANOID</Text>
          <Text style={styles.topSub} numberOfLines={1}>
            {session.user.email} · {summary?.status.hlsLive ? "LIVE" : "Stream Offline"}
          </Text>
        </View>
        <View style={styles.topActions}>
          <Pressable
            onPress={() => {
              if (mode === "live") setLiveReloadKey((k) => k + 1);
              void loadCctv(session, selectedDate, true, true);
            }}
            style={styles.topIconBtn}
            accessibilityLabel="Refresh CCTV"
          >
            <Ionicons name="refresh" size={18} color="#38bdf8" />
          </Pressable>
          <Pressable
            onPress={() => void handleLogout()}
            style={styles.topIconBtn}
            accessibilityLabel="Sign Out"
          >
            <Ionicons name="log-out-outline" size={18} color="#fca5a5" />
          </Pressable>
        </View>
      </View>

      {/* Mode Switch Tabs */}
      <View style={styles.modeTabs}>
        <Pressable
          onPress={() => setMode("live")}
          style={[styles.modeTab, mode === "live" && styles.modeTabActive]}
        >
          <Ionicons
            name="radio"
            size={16}
            color={mode === "live" ? "#09090b" : "#d4d4d8"}
          />
          <Text style={[styles.modeTabText, mode === "live" && styles.modeTabTextActive]}>
            Live + Pan Control
          </Text>
        </Pressable>

        <Pressable
          onPress={() => {
            setMode("archive");
            if (activeClipIndex < 0 && clips.length > 0) {
              setActiveClipIndex(clips.length - 1);
              setSeekTrigger((t) => t + 1);
            }
          }}
          style={[styles.modeTab, mode === "archive" && styles.modeTabActive]}
        >
          <Ionicons
            name="film"
            size={16}
            color={mode === "archive" ? "#09090b" : "#d4d4d8"}
          />
          <Text style={[styles.modeTabText, mode === "archive" && styles.modeTabTextActive]}>
            Archive ({clips.length})
          </Text>
        </Pressable>
      </View>

      <FlatList
        ref={clipListRef}
        data={mode === "archive" ? clips : []}
        keyExtractor={(item) => item.key}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadCctv(session, selectedDate, true, true)}
            tintColor="#38bdf8"
          />
        }
        onScrollToIndexFailed={() => undefined}
        ListHeaderComponent={
          <View style={styles.headerSections}>
            {dataError && (
              <View style={styles.authErrBox}>
                <Text style={styles.authErrText}>{dataError}</Text>
              </View>
            )}

            {mode === "live" ? (
              <LivePlayerView
                session={session}
                hlsLive={Boolean(summary?.status.hlsLive)}
                reloadKey={liveReloadKey}
                onReconnect={() => {
                  setLiveReloadKey((k) => k + 1);
                  void loadCctv(session, selectedDate, true, true);
                }}
              />
            ) : (
              <ArchivePlayerView
                session={session}
                clips={clips}
                activeIndex={activeClipIndex}
                initialSeekSec={seekSec}
                seekTrigger={seekTrigger}
                continuousPlay={continuousPlay}
                onToggleContinuous={setContinuousPlay}
                onSelectIndex={(idx, off = 0) => handleSelectClip(idx, off)}
              />
            )}

            {/* Always-Accessible Quick Left / Right Strip in Archive, Full Servo Card in Live */}
            {mode === "live" ? (
              <ServoControlPanel
                servo={summary?.servo ?? null}
                servoError={summary?.servoError ?? null}
                stepDeg={stepDeg}
                moving={movingServo}
                onChangeStep={setStepDeg}
                onMove={(a, v) => void handleServoMove(a, v)}
              />
            ) : (
              <View style={styles.compactPanBar}>
                <Pressable
                  disabled={patrolActive || movingServo || servoAngle >= 180}
                  onPress={() => void handleServoMove("left")}
                  style={[
                    styles.compactPanBtn,
                    (patrolActive || movingServo || servoAngle >= 180) &&
                      styles.disabledOpacity,
                  ]}
                >
                  <Ionicons name="arrow-back" size={16} color="#09090b" />
                  <Text style={styles.compactPanBtnText}>Left</Text>
                </Pressable>

                <View style={styles.compactAnglePill}>
                  <Text style={styles.compactAngleText}>
                    Pan {servoAngle}° {patrolActive ? "(Patrol)" : ""}
                  </Text>
                </View>

                <Pressable
                  disabled={patrolActive || movingServo || servoAngle <= 0}
                  onPress={() => void handleServoMove("right")}
                  style={[
                    styles.compactPanBtn,
                    (patrolActive || movingServo || servoAngle <= 0) &&
                      styles.disabledOpacity,
                  ]}
                >
                  <Text style={styles.compactPanBtnText}>Right</Text>
                  <Ionicons name="arrow-forward" size={16} color="#09090b" />
                </Pressable>
              </View>
            )}

            {/* Date & Time Selector + Timeline Header */}
            <View style={styles.archiveSectionBox}>
              <View style={styles.archiveHeaderRow}>
                <Text style={styles.archiveSectionTitle}>
                  {mode === "live" ? "Jump to Past Date & Time" : "Select Date & Time"}
                </Text>
                <Text style={styles.retentionText}>
                  {summary?.status.retentionDays ?? 3}d archive · 5m clips
                </Text>
              </View>

              <DateTimeJumpBar
                selectedDate={selectedDate}
                targetTime={targetTime}
                onSelectDate={(d) => {
                  setSelectedDate(d);
                  setActiveClipIndex(-1);
                  setJumpNotice(null);
                }}
                onJumpToDateTime={(dt) => void handleJumpToDateTime(dt)}
              />

              {jumpNotice && (
                <View style={styles.jumpNoticeBox}>
                  <Ionicons name="time" size={14} color="#38bdf8" />
                  <Text style={styles.jumpNoticeText}>{jumpNotice}</Text>
                </View>
              )}

              {loadingData && (
                <View style={styles.loadingClipsRow}>
                  <ActivityIndicator size="small" color="#38bdf8" />
                  <Text style={styles.mutedText}>Loading archived clips...</Text>
                </View>
              )}

              {mode === "live" && clips.length > 0 && (
                <Pressable
                  onPress={() => handleSelectClip(clips.length - 1, 0)}
                  style={styles.latestArchiveBtn}
                >
                  <Ionicons name="play-circle-outline" size={18} color="#38bdf8" />
                  <Text style={styles.latestArchiveBtnText}>
                    Open Continuous Archive ({clips.length} clips · Latest{" "}
                    {formatLocalTime(clips[clips.length - 1].startMs)})
                  </Text>
                </Pressable>
              )}
            </View>
          </View>
        }
        renderItem={({ item, index }) => {
          const isActive = index === activeClipIndex;
          return (
            <Pressable
              onPress={() => handleSelectClip(index, 0)}
              style={[styles.clipRow, isActive && styles.clipRowActive]}
            >
              <View style={styles.clipTimeCol}>
                <Text style={[styles.clipTimeText, isActive && styles.clipTimeTextActive]}>
                  {formatLocalTime(item.startMs)} → {formatLocalTime(item.endMs)}
                </Text>
                <Text style={styles.clipSubText}>
                  {formatLocalDate(new Date(item.startMs))} ·{" "}
                  {formatDurationSec(item.durationEstimateSec)} · {formatBytes(item.size)}
                </Text>
              </View>
              <View style={[styles.clipPlayPill, isActive && styles.clipPlayPillActive]}>
                <Ionicons
                  name={isActive ? "volume-high" : "play"}
                  size={13}
                  color={isActive ? "#09090b" : "#e4e4e7"}
                />
                <Text style={[styles.clipPlayText, isActive && styles.clipPlayTextActive]}>
                  {isActive ? "Playing" : "Watch"}
                </Text>
              </View>
            </Pressable>
          );
        }}
        ListEmptyComponent={
          mode === "archive" && !loadingData ? (
            <View style={styles.emptyBox}>
              <Ionicons name="film-outline" size={28} color="#71717a" />
              <Text style={styles.emptyTitle}>No recordings for this date</Text>
              <Text style={styles.emptySub}>
                Select "All" dates or another day within the 3-day retention window.
              </Text>
            </View>
          ) : undefined
        }
      />
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <CctvMobileRoot />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: "#09090b",
  },
  centerScreen: {
    flex: 1,
    backgroundColor: "#09090b",
    justifyContent: "center",
    alignItems: "center",
    gap: 12,
  },
  mutedText: {
    color: "#a1a1aa",
    fontSize: 13,
  },
  authScreen: {
    flex: 1,
    backgroundColor: "#09090b",
  },
  authScroll: {
    flexGrow: 1,
    justifyContent: "center",
    padding: 20,
  },
  authCard: {
    backgroundColor: "#18181b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 20,
    padding: 22,
    gap: 14,
  },
  authBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  authBadgeText: {
    color: "#38bdf8",
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 0.7,
  },
  authTitle: {
    color: "#fafafa",
    fontSize: 22,
    fontWeight: "800",
  },
  authDesc: {
    color: "#a1a1aa",
    fontSize: 13,
    lineHeight: 19,
  },
  authErrBox: {
    backgroundColor: "rgba(127, 29, 29, 0.35)",
    borderColor: "#991b1b",
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
  },
  authErrText: {
    color: "#fecaca",
    fontSize: 12,
  },
  primaryAuthBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: "#38bdf8",
    borderRadius: 12,
    paddingVertical: 14,
  },
  primaryAuthText: {
    color: "#09090b",
    fontSize: 14,
    fontWeight: "800",
  },
  secondaryAuthBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: "#27272a",
    borderRadius: 12,
    paddingVertical: 13,
  },
  secondaryAuthText: {
    color: "#f4f4f5",
    fontSize: 13,
    fontWeight: "700",
  },
  advancedToggle: {
    alignSelf: "center",
    paddingVertical: 4,
  },
  advancedToggleText: {
    color: "#71717a",
    fontSize: 12,
  },
  urlInput: {
    backgroundColor: "#09090b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 10,
    color: "#f4f4f5",
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
  },
  disabledOpacity: {
    opacity: 0.45,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#27272a",
    gap: 10,
  },
  topTitle: {
    color: "#fafafa",
    fontSize: 15,
    fontWeight: "800",
    letterSpacing: 0.4,
  },
  topSub: {
    color: "#a1a1aa",
    fontSize: 11,
    marginTop: 1,
  },
  topActions: {
    flexDirection: "row",
    gap: 8,
  },
  topIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: "#18181b",
    borderWidth: 1,
    borderColor: "#27272a",
    alignItems: "center",
    justifyContent: "center",
  },
  modeTabs: {
    flexDirection: "row",
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  modeTab: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#18181b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 12,
    paddingVertical: 10,
  },
  modeTabActive: {
    backgroundColor: "#38bdf8",
    borderColor: "#38bdf8",
  },
  modeTabText: {
    color: "#d4d4d8",
    fontSize: 13,
    fontWeight: "700",
  },
  modeTabTextActive: {
    color: "#09090b",
  },
  listContent: {
    paddingHorizontal: 14,
    paddingBottom: 32,
  },
  headerSections: {
    gap: 12,
    marginBottom: 10,
  },
  compactPanBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#18181b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 14,
    padding: 8,
  },
  compactPanBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#38bdf8",
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  compactPanBtnText: {
    color: "#09090b",
    fontSize: 13,
    fontWeight: "800",
  },
  compactAnglePill: {
    flex: 1,
    alignItems: "center",
  },
  compactAngleText: {
    color: "#e4e4e7",
    fontSize: 12,
    fontWeight: "700",
  },
  archiveSectionBox: {
    backgroundColor: "#18181b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 10,
  },
  archiveHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  archiveSectionTitle: {
    color: "#f4f4f5",
    fontSize: 14,
    fontWeight: "700",
  },
  retentionText: {
    color: "#a1a1aa",
    fontSize: 11,
  },
  jumpNoticeBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(56, 189, 248, 0.12)",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  jumpNoticeText: {
    color: "#7dd3fc",
    fontSize: 12,
    fontWeight: "600",
  },
  loadingClipsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  latestArchiveBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: "#09090b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 12,
    paddingVertical: 11,
    paddingHorizontal: 12,
  },
  latestArchiveBtnText: {
    color: "#38bdf8",
    fontSize: 12,
    fontWeight: "700",
  },
  clipRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: "#18181b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 13,
    paddingVertical: 11,
    marginBottom: 8,
    gap: 10,
  },
  clipRowActive: {
    borderColor: "#38bdf8",
    backgroundColor: "rgba(56, 189, 248, 0.1)",
  },
  clipTimeCol: {
    flex: 1,
    gap: 2,
  },
  clipTimeText: {
    color: "#f4f4f5",
    fontSize: 13,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  clipTimeTextActive: {
    color: "#38bdf8",
  },
  clipSubText: {
    color: "#a1a1aa",
    fontSize: 11,
  },
  clipPlayPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#27272a",
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  clipPlayPillActive: {
    backgroundColor: "#38bdf8",
  },
  clipPlayText: {
    color: "#e4e4e7",
    fontSize: 11,
    fontWeight: "700",
  },
  clipPlayTextActive: {
    color: "#09090b",
  },
  emptyBox: {
    alignItems: "center",
    paddingVertical: 28,
    gap: 6,
  },
  emptyTitle: {
    color: "#e4e4e7",
    fontSize: 14,
    fontWeight: "700",
  },
  emptySub: {
    color: "#a1a1aa",
    fontSize: 12,
    textAlign: "center",
  },
});
