import React, { useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import DateTimePicker, {
  type DateTimePickerEvent,
} from "@react-native-community/datetimepicker";
import { Ionicons } from "@expo/vector-icons";
import { formatLocalDate, formatLocalTime } from "../lib/recordings";

interface DateTimeJumpBarProps {
  selectedDate: Date | null;
  targetTime: Date;
  onSelectDate: (date: Date | null) => void;
  onJumpToDateTime: (targetDateTime: Date) => void;
}

export function DateTimeJumpBar({
  selectedDate,
  targetTime,
  onSelectDate,
  onJumpToDateTime,
}: DateTimeJumpBarProps) {
  const [pickerMode, setPickerMode] = useState<"date" | "time" | null>(null);

  const now = new Date();
  const minDate = new Date(now.getTime() - 4 * 86_400_000);
  const pickerValue = selectedDate
    ? new Date(
        selectedDate.getFullYear(),
        selectedDate.getMonth(),
        selectedDate.getDate(),
        targetTime.getHours(),
        targetTime.getMinutes(),
        0,
        0
      )
    : targetTime;

  const handlePickerChange = (event: DateTimePickerEvent, value?: Date) => {
    const mode = pickerMode;
    if (Platform.OS === "android") {
      setPickerMode(null);
    }
    if (event.type === "dismissed" || !value || !mode) return;

    if (mode === "date") {
      const nextDate = new Date(value.getFullYear(), value.getMonth(), value.getDate());
      onSelectDate(nextDate);
    } else {
      const base = selectedDate ?? new Date();
      const combined = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate(),
        value.getHours(),
        value.getMinutes(),
        0,
        0
      );
      onJumpToDateTime(combined);
    }
  };

  const pickRelativeMinutesAgo = (minutesAgo: number) => {
    const target = new Date(Date.now() - minutesAgo * 60_000);
    onSelectDate(new Date(target.getFullYear(), target.getMonth(), target.getDate()));
    onJumpToDateTime(target);
  };

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86_400_000);

  return (
    <View style={styles.container}>
      <View style={styles.pickerRow}>
        <Pressable
          onPress={() => setPickerMode("date")}
          style={[styles.pickerBtn, styles.pickerBtnFlex]}
        >
          <Ionicons name="calendar-outline" size={16} color="#38bdf8" />
          <Text style={styles.pickerBtnText}>
            {selectedDate ? formatLocalDate(selectedDate) : "All Dates (Recent)"}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => setPickerMode("time")}
          style={[styles.pickerBtn, styles.pickerBtnFlex]}
        >
          <Ionicons name="time-outline" size={16} color="#38bdf8" />
          <Text style={styles.pickerBtnText}>
            Jump {formatLocalTime(pickerValue.getTime(), false)}
          </Text>
        </Pressable>

        {selectedDate && (
          <Pressable onPress={() => onSelectDate(null)} style={styles.clearBtn}>
            <Text style={styles.clearBtnText}>All</Text>
          </Pressable>
        )}
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.quickRow}
      >
        <Pressable
          onPress={() => onSelectDate(today)}
          style={[
            styles.quickChip,
            selectedDate && formatLocalDate(selectedDate) === formatLocalDate(today)
              ? styles.quickChipActive
              : null,
          ]}
        >
          <Text style={styles.quickChipText}>Today</Text>
        </Pressable>
        <Pressable
          onPress={() => onSelectDate(yesterday)}
          style={[
            styles.quickChip,
            selectedDate && formatLocalDate(selectedDate) === formatLocalDate(yesterday)
              ? styles.quickChipActive
              : null,
          ]}
        >
          <Text style={styles.quickChipText}>Yesterday</Text>
        </Pressable>
        <Pressable onPress={() => pickRelativeMinutesAgo(15)} style={styles.quickChip}>
          <Text style={styles.quickChipText}>-15 min</Text>
        </Pressable>
        <Pressable onPress={() => pickRelativeMinutesAgo(60)} style={styles.quickChip}>
          <Text style={styles.quickChipText}>-1 hr</Text>
        </Pressable>
        <Pressable onPress={() => pickRelativeMinutesAgo(180)} style={styles.quickChip}>
          <Text style={styles.quickChipText}>-3 hr</Text>
        </Pressable>
        <Pressable onPress={() => pickRelativeMinutesAgo(360)} style={styles.quickChip}>
          <Text style={styles.quickChipText}>-6 hr</Text>
        </Pressable>
      </ScrollView>

      {pickerMode && (
        <DateTimePicker
          value={pickerValue}
          mode={pickerMode}
          is24Hour
          minimumDate={pickerMode === "date" ? minDate : undefined}
          maximumDate={pickerMode === "date" ? now : undefined}
          onChange={handlePickerChange}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 10,
  },
  pickerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  pickerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#09090b",
    borderColor: "#27272a",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  pickerBtnFlex: {
    flex: 1,
  },
  pickerBtnText: {
    color: "#f4f4f5",
    fontSize: 13,
    fontWeight: "600",
  },
  clearBtn: {
    backgroundColor: "#27272a",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  clearBtnText: {
    color: "#e4e4e7",
    fontSize: 12,
    fontWeight: "700",
  },
  quickRow: {
    gap: 8,
    paddingRight: 8,
  },
  quickChip: {
    backgroundColor: "#27272a",
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  quickChipActive: {
    backgroundColor: "#0284c7",
  },
  quickChipText: {
    color: "#e4e4e7",
    fontSize: 12,
    fontWeight: "600",
  },
});
