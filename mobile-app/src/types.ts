export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: "admin" | "user";
}

export interface AuthSession {
  baseUrl: string;
  token: string;
  user: AuthUser;
}

export interface CctvRecordingItem {
  key: string;
  name: string;
  size: number;
  lastModified: string;
  timestampMs: number;
}

export interface ParsedRecording extends CctvRecordingItem {
  startMs: number;
  endMs: number;
  durationEstimateSec: number;
}

export interface CctvStatusResult {
  hlsLive: boolean;
  localBufferedSegments: number;
  bucket: string;
  retentionDays: number;
  latestRecording: CctvRecordingItem | null;
}

export type ServoAction = "left" | "right" | "center" | "set" | "patrol_on" | "patrol_off";

export interface ServoStatusResult {
  angle: number;
  targetAngle?: number;
  moving?: boolean;
  minAngle: number;
  maxAngle: number;
  defaultStep: number;
  gpio: number;
  pwmEnabled: boolean;
  patrol?: boolean;
  patrolSpeedDps?: number;
  patrolPauseSec?: number;
  patrolPauseAngles?: number[];
  updatedAt: string;
}

export interface CctvSummaryResponse {
  status: CctvStatusResult;
  statusError: string | null;
  recordings: CctvRecordingItem[];
  recordingsError: string | null;
  servo: ServoStatusResult | null;
  servoError: string | null;
}
