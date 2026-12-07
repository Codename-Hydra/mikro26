import type { CctvRecordingItem, ParsedRecording } from "../types";

const CLIP_NAME_RE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_Z\.mp4$/;
const DEFAULT_SEGMENT_MS = 300_000;
const MAX_CONTIGUOUS_GAP_MS = 305_000;

export function parseClipStartMs(name: string, fallbackEndMs: number): number {
  const m = CLIP_NAME_RE.exec(name);
  if (m) {
    const [, y, mo, d, h, mi, s] = m;
    return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  }
  return Math.max(0, fallbackEndMs - DEFAULT_SEGMENT_MS);
}

export function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatLocalTime(ms: number, withSeconds = true): string {
  const d = new Date(ms);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  if (!withSeconds) return `${h}:${m}`;
  const s = String(d.getSeconds()).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

export function formatLocalDateTime(ms: number): string {
  const d = new Date(ms);
  return `${formatLocalDate(d)} ${formatLocalTime(ms, true)}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function formatDurationSec(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return "0s";
  const secs = Math.floor(totalSec);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * Returns the UTC YYYY-MM-DD prefixes in Backblaze B2 that overlap a local calendar day
 * (plus the preceding UTC day so segments crossing UTC midnight are included).
 */
export function getUtcDatePrefixesForLocalDate(localDate: Date): string[] {
  const startMs = new Date(
    localDate.getFullYear(),
    localDate.getMonth(),
    localDate.getDate(),
    0,
    0,
    0,
    0
  ).getTime();
  const endMs = new Date(
    localDate.getFullYear(),
    localDate.getMonth(),
    localDate.getDate(),
    23,
    59,
    59,
    999
  ).getTime();

  const dates = new Set<string>();
  dates.add(formatUtcDate(startMs - 86_400_000));
  dates.add(formatUtcDate(startMs));
  dates.add(formatUtcDate(endMs));
  return Array.from(dates);
}

/**
 * Deduplicates clips, computes start/end timestamps, optionally filters to a local calendar
 * day, and sorts chronologically (oldest -> newest) for continuous sequential playback.
 */
export function normalizeAndSortRecordings(
  lists: CctvRecordingItem[][],
  localDateFilter: Date | null
): ParsedRecording[] {
  const byKey = new Map<string, { item: CctvRecordingItem; startMs: number }>();

  for (const list of lists) {
    for (const item of list) {
      if (byKey.has(item.key)) continue;
      const startMs = parseClipStartMs(item.name, item.timestampMs);
      byKey.set(item.key, { item, startMs });
    }
  }

  const sortedRaw = Array.from(byKey.values()).sort((a, b) => a.startMs - b.startMs);

  // Use segment duration / next clip start rather than B2 upload timestampMs,
  // because queued B2 uploads lag behind actual recording end time.
  let items: ParsedRecording[] = sortedRaw.map(({ item, startMs }, idx) => {
    const nextStartMs =
      idx + 1 < sortedRaw.length ? sortedRaw[idx + 1].startMs : Number.POSITIVE_INFINITY;
    const maxWindowEnd = startMs + DEFAULT_SEGMENT_MS;
    const contiguousNextEnd =
      nextStartMs > startMs && nextStartMs - startMs <= MAX_CONTIGUOUS_GAP_MS
        ? nextStartMs
        : maxWindowEnd;
    const endMs = Math.max(startMs + 1000, Math.min(contiguousNextEnd, item.timestampMs));
    return {
      ...item,
      startMs,
      endMs,
      durationEstimateSec: Math.max(1, (endMs - startMs) / 1000),
    };
  });

  if (localDateFilter) {
    const dayStartMs = new Date(
      localDateFilter.getFullYear(),
      localDateFilter.getMonth(),
      localDateFilter.getDate(),
      0,
      0,
      0,
      0
    ).getTime();
    const dayEndMs = new Date(
      localDateFilter.getFullYear(),
      localDateFilter.getMonth(),
      localDateFilter.getDate(),
      23,
      59,
      59,
      999
    ).getTime();
    items = items.filter((clip) => clip.endMs >= dayStartMs && clip.startMs <= dayEndMs);
  }

  return items;
}

export function findClipAndOffsetForTimestamp(
  clips: ParsedRecording[],
  targetMs: number
): { index: number; seekSec: number; exactMatch: boolean } | null {
  if (clips.length === 0) return null;

  for (let i = 0; i < clips.length; i += 1) {
    const c = clips[i];
    if (targetMs >= c.startMs && targetMs <= c.endMs) {
      return {
        index: i,
        seekSec: Math.max(0, (targetMs - c.startMs) / 1000),
        exactMatch: true,
      };
    }
  }

  // Not strictly inside any clip window; pick the first clip starting at/after targetMs, or nearest.
  let bestIdx = clips.length - 1;
  let bestDist = Infinity;
  for (let i = 0; i < clips.length; i += 1) {
    const c = clips[i];
    if (c.startMs >= targetMs) {
      return { index: i, seekSec: 0, exactMatch: false };
    }
    const dist = Math.abs(c.endMs - targetMs);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return { index: bestIdx, seekSec: 0, exactMatch: false };
}
