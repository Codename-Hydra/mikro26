import { execFile } from "child_process";
import { promisify } from "util";
import { getVpnHelperPath } from "./config";

const execFileAsync = promisify(execFile);

export interface CctvRecordingItem {
  key: string;
  name: string;
  size: number;
  lastModified: string;
  timestampMs: number;
}

export interface CctvStatusResult {
  hlsLive: boolean;
  localBufferedSegments: number;
  bucket: string;
  retentionDays: number;
  latestRecording: CctvRecordingItem | null;
}

export interface CctvListResult {
  bucket: string;
  endpoint: string;
  retentionDays: number;
  recordings: CctvRecordingItem[];
}

export interface CctvPresignResult {
  url: string;
  contentLength: number;
  contentType: string;
}

export interface ServoStatusResult {
  angle: number;
  targetAngle?: number;
  moving?: boolean;
  minAngle: number;
  maxAngle: number;
  defaultStep: number;
  gpio: number;
  pin?: number;
  backend?: string;
  serialConnected?: boolean;
  pwmEnabled: boolean;
  patrol?: boolean;
  patrolSpeedDps?: number;
  patrolPauseSec?: number;
  patrolPauseAngles?: number[];
  deviceReportedAngle?: number | null;
  lastDeviceAckAt?: string | null;
  updatedAt: string;
}

export interface ServoMoveResult {
  ok: boolean;
  action: "left" | "right" | "center" | "set" | "patrol_on" | "patrol_off";
  angle: number;
  targetAngle?: number;
  moving?: boolean;
  patrol?: boolean;
  patrolSpeedDps?: number;
  patrolPauseSec?: number;
  patrolPauseAngles?: number[];
  dutyNs: number;
  gpio: number;
  pin?: number;
  backend?: string;
  serialConnected?: boolean;
  updatedAt: string;
}

export interface CctvSummaryResult {
  status: CctvStatusResult;
  statusError: string | null;
  recordings: CctvRecordingItem[];
  recordingsError: string | null;
  servo: ServoStatusResult | null;
  servoError: string | null;
}

async function runCctvHelper<T>(args: string[]): Promise<T> {
  const helperPath = getVpnHelperPath();
  const { stdout, stderr } = await execFileAsync("sudo", [helperPath, ...args], {
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });

  if (!stdout || !stdout.trim()) {
    throw new Error(stderr?.trim() || "CCTV helper returned empty output.");
  }

  return JSON.parse(stdout) as T;
}

export async function getCctvStatus(): Promise<CctvStatusResult> {
  return runCctvHelper<CctvStatusResult>(["cctv-status"]);
}

export async function listCctvRecordings(date?: string): Promise<CctvListResult> {
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return runCctvHelper<CctvListResult>(["cctv-list", date]);
  }
  return runCctvHelper<CctvListResult>(["cctv-list"]);
}

export async function presignCctvRecording(key: string): Promise<CctvPresignResult> {
  if (!/^recordings\/[0-9A-Za-z._\/-]+\.mp4$/.test(key) || key.includes("..")) {
    throw new Error("Invalid recording key.");
  }
  return runCctvHelper<CctvPresignResult>(["cctv-presign", key]);
}

export async function getCctvServoStatus(): Promise<ServoStatusResult> {
  return runCctvHelper<ServoStatusResult>(["cctv-servo-status"]);
}

export async function moveCctvServo(
  action: "left" | "right" | "center" | "set" | "patrol_on" | "patrol_off",
  value?: number
): Promise<ServoMoveResult> {
  if (value !== undefined) {
    return runCctvHelper<ServoMoveResult>(["cctv-servo-move", action, String(Math.round(value))]);
  }
  return runCctvHelper<ServoMoveResult>(["cctv-servo-move", action]);
}

export async function getCctvSummary(date?: string): Promise<CctvSummaryResult> {
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return runCctvHelper<CctvSummaryResult>(["cctv-summary", date]);
  }
  return runCctvHelper<CctvSummaryResult>(["cctv-summary"]);
}
