import React from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { ServoAction, ServoStatusResult } from "../types";

interface ServoControlPanelProps {
  servo: ServoStatusResult | null;
  servoError: string | null;
  stepDeg: number;
  moving: boolean;
  onChangeStep: (step: number) => void;
  onMove: (action: ServoAction, value?: number) => void;
}

const STEP_OPTIONS = [5, 15, 30];
const ANGLE_PRESETS = [0, 45, 90, 135, 180];

export function ServoControlPanel({
  servo,
  servoError,
  stepDeg,
  moving,
  onChangeStep,
  onMove,
}: ServoControlPanelProps) {
  const angle = servo?.angle ?? 90;
  const targetAngle = servo?.targetAngle ?? angle;
  const isMoving = Boolean(servo?.moving);
  const patrolActive = Boolean(servo?.patrol);
  const disabledManual = patrolActive || moving;
  const markerLeftPct = Math.max(2, Math.min(98, (180 - angle) / 1.8));

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.titleRow}>
          <Ionicons name="options-outline" size={18} color="#38bdf8" />
          <Text style={styles.cardTitle}>Pan Servo Control (GPIO18)</Text>
        </View>
        <View style={styles.badgesRow}>
          {patrolActive && (
            <View style={[styles.badge, styles.badgePrimary]}>
              <Text style={styles.badgePrimaryText}>PATROL 20°/s</Text>
            </View>
          )}
          {!patrolActive && isMoving && (
            <View style={[styles.badge, styles.badgeOutline]}>
              <Text style={styles.badgeOutlineText}>→ {targetAngle}°</Text>
            </View>
          )}
          <View style={[styles.badge, servo ? styles.badgeInfo : styles.badgeDanger]}>
            <Text style={servo ? styles.badgeInfoText : styles.badgeDangerText}>
              {servo ? `${angle}°` : "Offline"}
            </Text>
          </View>
        </View>
      </View>

      {servoError && (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{servoError}</Text>
        </View>
      )}

      {/* Primary Left / Center / Right Buttons */}
      <View style={styles.lcrRow}>
        <Pressable
          accessibilityLabel="Pan Left"
          disabled={disabledManual || targetAngle >= 180}
          onPress={() => onMove("left")}
          style={({ pressed }) => [
            styles.panBtn,
            styles.panBtnPrimary,
            (disabledManual || targetAngle >= 180) && styles.btnDisabled,
            pressed && styles.btnPressed,
          ]}
        >
          <Ionicons name="arrow-back" size={20} color="#09090b" />
          <Text style={styles.panBtnPrimaryText}>Left (+{stepDeg}°)</Text>
        </Pressable>

        <Pressable
          accessibilityLabel="Center Camera"
          disabled={disabledManual}
          onPress={() => onMove("center", 90)}
          style={({ pressed }) => [
            styles.panBtn,
            styles.panBtnSecondary,
            disabledManual && styles.btnDisabled,
            pressed && styles.btnPressed,
          ]}
        >
          <Ionicons name="locate-outline" size={18} color="#e4e4e7" />
          <Text style={styles.panBtnSecondaryText}>90°</Text>
        </Pressable>

        <Pressable
          accessibilityLabel="Pan Right"
          disabled={disabledManual || targetAngle <= 0}
          onPress={() => onMove("right")}
          style={({ pressed }) => [
            styles.panBtn,
            styles.panBtnPrimary,
            (disabledManual || targetAngle <= 0) && styles.btnDisabled,
            pressed && styles.btnPressed,
          ]}
        >
          <Text style={styles.panBtnPrimaryText}>Right (-{stepDeg}°)</Text>
          <Ionicons name="arrow-forward" size={20} color="#09090b" />
        </Pressable>
      </View>

      {/* Angle Indicator Track */}
      <View style={styles.trackSection}>
        <View style={styles.trackLabels}>
          <Text style={styles.trackHint}>← Left (180°)</Text>
          <Text style={styles.trackCurrent}>
            {angle}°{isMoving && targetAngle !== angle ? ` → ${targetAngle}°` : ""}
          </Text>
          <Text style={styles.trackHint}>Right (0°) →</Text>
        </View>
        <View style={styles.trackBar}>
          <View style={[styles.trackThumb, { left: `${markerLeftPct}%` }]} />
        </View>
      </View>

      {/* Step Size */}
      <View style={styles.rowBetween}>
        <Text style={styles.sectionLabel}>Step Size</Text>
        <View style={styles.stepGroup}>
          {STEP_OPTIONS.map((step) => {
            const active = stepDeg === step;
            return (
              <Pressable
                key={step}
                disabled={disabledManual}
                onPress={() => onChangeStep(step)}
                style={[
                  styles.chipBtn,
                  active && styles.chipBtnActive,
                  disabledManual && styles.btnDisabled,
                ]}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]}>{step}°</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Quick Presets */}
      <View style={styles.presetRow}>
        {ANGLE_PRESETS.map((preset) => {
          const active = targetAngle === preset;
          return (
            <Pressable
              key={preset}
              disabled={disabledManual}
              onPress={() => onMove("set", preset)}
              style={[
                styles.presetBtn,
                active && styles.presetBtnActive,
                disabledManual && styles.btnDisabled,
              ]}
            >
              <Text style={[styles.presetText, active && styles.presetTextActive]}>
                {preset}°
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Patrol Mode Row */}
      <View style={styles.patrolBox}>
        <View style={{ flex: 1 }}>
          <Text style={styles.patrolTitle}>Patrol Mode (0° ↔ 180°)</Text>
          <Text style={styles.patrolSub}>
            Smooth {servo?.patrolSpeedDps ?? 20}°/s sweep · 1s pause every 30°
          </Text>
        </View>
        <Pressable
          disabled={moving}
          onPress={() => onMove(patrolActive ? "patrol_off" : "patrol_on")}
          style={[
            styles.patrolBtn,
            patrolActive ? styles.patrolBtnStop : styles.patrolBtnStart,
            moving && styles.btnDisabled,
          ]}
        >
          {moving ? (
            <ActivityIndicator size="small" color="#ffffff" />
          ) : (
            <Text style={styles.patrolBtnText}>
              {patrolActive ? "Stop Patrol" : "Start Patrol"}
            </Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: "#18181b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  cardTitle: {
    color: "#f4f4f5",
    fontSize: 14,
    fontWeight: "700",
  },
  badgesRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  badgePrimary: {
    backgroundColor: "rgba(56, 189, 248, 0.2)",
  },
  badgePrimaryText: {
    color: "#38bdf8",
    fontSize: 11,
    fontWeight: "700",
  },
  badgeOutline: {
    borderWidth: 1,
    borderColor: "#3f3f46",
  },
  badgeOutlineText: {
    color: "#d4d4d8",
    fontSize: 11,
    fontWeight: "600",
  },
  badgeInfo: {
    backgroundColor: "#27272a",
  },
  badgeInfoText: {
    color: "#e4e4e7",
    fontSize: 11,
    fontWeight: "700",
  },
  badgeDanger: {
    backgroundColor: "rgba(239, 68, 68, 0.2)",
  },
  badgeDangerText: {
    color: "#fca5a5",
    fontSize: 11,
    fontWeight: "700",
  },
  errorBox: {
    backgroundColor: "rgba(127, 29, 29, 0.35)",
    borderColor: "#991b1b",
    borderWidth: 1,
    borderRadius: 10,
    padding: 8,
  },
  errorText: {
    color: "#fecaca",
    fontSize: 12,
  },
  lcrRow: {
    flexDirection: "row",
    gap: 8,
  },
  panBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 12,
    paddingVertical: 13,
    paddingHorizontal: 10,
  },
  panBtnPrimary: {
    flex: 1,
    backgroundColor: "#38bdf8",
  },
  panBtnPrimaryText: {
    color: "#09090b",
    fontSize: 13,
    fontWeight: "800",
  },
  panBtnSecondary: {
    minWidth: 68,
    backgroundColor: "#27272a",
    borderColor: "#3f3f46",
    borderWidth: 1,
  },
  panBtnSecondaryText: {
    color: "#f4f4f5",
    fontSize: 13,
    fontWeight: "700",
  },
  btnDisabled: {
    opacity: 0.4,
  },
  btnPressed: {
    opacity: 0.85,
  },
  trackSection: {
    gap: 6,
  },
  trackLabels: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  trackHint: {
    color: "#a1a1aa",
    fontSize: 11,
  },
  trackCurrent: {
    color: "#f4f4f5",
    fontSize: 12,
    fontWeight: "700",
  },
  trackBar: {
    height: 10,
    borderRadius: 999,
    backgroundColor: "#27272a",
    position: "relative",
    overflow: "hidden",
  },
  trackThumb: {
    position: "absolute",
    top: 0,
    width: 14,
    height: 10,
    marginLeft: -7,
    borderRadius: 999,
    backgroundColor: "#38bdf8",
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sectionLabel: {
    color: "#a1a1aa",
    fontSize: 12,
    fontWeight: "600",
  },
  stepGroup: {
    flexDirection: "row",
    gap: 6,
  },
  chipBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: "#27272a",
  },
  chipBtnActive: {
    backgroundColor: "#0284c7",
  },
  chipText: {
    color: "#d4d4d8",
    fontSize: 12,
    fontWeight: "700",
  },
  chipTextActive: {
    color: "#ffffff",
  },
  presetRow: {
    flexDirection: "row",
    gap: 6,
  },
  presetBtn: {
    flex: 1,
    alignItems: "center",
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#27272a",
    backgroundColor: "#09090b",
  },
  presetBtnActive: {
    borderColor: "#38bdf8",
    backgroundColor: "rgba(56, 189, 248, 0.14)",
  },
  presetText: {
    color: "#a1a1aa",
    fontSize: 12,
    fontWeight: "600",
  },
  presetTextActive: {
    color: "#38bdf8",
    fontWeight: "700",
  },
  patrolBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: "#09090b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
  },
  patrolTitle: {
    color: "#f4f4f5",
    fontSize: 13,
    fontWeight: "600",
  },
  patrolSub: {
    color: "#a1a1aa",
    fontSize: 11,
    marginTop: 2,
  },
  patrolBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    minWidth: 96,
    alignItems: "center",
  },
  patrolBtnStart: {
    backgroundColor: "#0284c7",
  },
  patrolBtnStop: {
    backgroundColor: "#dc2626",
  },
  patrolBtnText: {
    color: "#ffffff",
    fontSize: 12,
    fontWeight: "700",
  },
});
