import { execFile } from "child_process";
import crypto from "crypto";
import { promisify } from "util";
import { getVpnHelperPath } from "./config";

const execFileAsync = promisify(execFile);

const CN_REGEX = /^[a-z0-9][a-z0-9_-]{1,47}$/;

export interface CreatedVpnClient {
  commonName: string;
  serial: string;
  ovpn: string;
}

export interface LiveVpnClient {
  commonName: string;
  realAddress: string;
  virtualAddress: string;
  bytesReceived: number;
  bytesSent: number;
  connectedSince: string;
  connectedSinceTs: number;
  cipher: string;
}

export interface VpnLiveStatus {
  openvpnService: string;
  zerotierService: string;
  zerotierNetworks: Array<{
    id: string;
    name: string;
    status: string;
    allowDefault: boolean;
    assignedAddresses: string[];
    portDeviceName: string;
  }>;
  clients: LiveVpnClient[];
}

export function generateSafeCommonName(email: string): string {
  const localPart = (email.split("@")[0] || "user")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 18);
  const rand = crypto.randomBytes(4).toString("hex");
  const base = localPart.length > 0 ? localPart : "member";
  return `u-${base}-${rand}`;
}

function assertValidCommonName(commonName: string): void {
  if (!CN_REGEX.test(commonName) || commonName === "server" || commonName === "ca") {
    throw new Error(`Invalid VPN certificate common name: ${commonName}`);
  }
}

async function runHelper<T>(args: string[]): Promise<T> {
  const helperPath = getVpnHelperPath();
  const { stdout, stderr } = await execFileAsync("sudo", [helperPath, ...args], {
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });

  if (!stdout || !stdout.trim()) {
    throw new Error(stderr?.trim() || "VPN helper returned empty output.");
  }

  return JSON.parse(stdout) as T;
}

export async function createVpnClient(commonName: string): Promise<CreatedVpnClient> {
  assertValidCommonName(commonName);
  return runHelper<CreatedVpnClient>(["create", commonName]);
}

export async function revokeVpnClient(commonName: string): Promise<void> {
  assertValidCommonName(commonName);
  await runHelper<{ ok: boolean }>(["revoke", commonName]);
}

export async function kickVpnClient(commonName: string): Promise<void> {
  assertValidCommonName(commonName);
  await runHelper<{ ok: boolean }>(["kick", commonName]);
}

export async function getVpnLiveStatus(): Promise<VpnLiveStatus> {
  return runHelper<VpnLiveStatus>(["status"]);
}

export async function getLiveVpnClients(): Promise<LiveVpnClient[]> {
  const res = await runHelper<{ clients: LiveVpnClient[] }>(["clients"]);
  return Array.isArray(res.clients) ? res.clients : [];
}

export interface DnsLogEntry {
  ts: string;
  clientIp: string;
  qtype: string;
  domain: string;
}

export interface DnsReadResult {
  inode: string;
  offset: number;
  hasMore: boolean;
  entries: DnsLogEntry[];
}

export async function readDnsLogs(inode: string, offset: number): Promise<DnsReadResult> {
  const safeInode = /^[0-9]{1,24}$/.test(inode) ? inode : "0";
  const safeOffset = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
  return runHelper<DnsReadResult>(["dns-read", safeInode, String(safeOffset)]);
}

export interface ExitProbeResult {
  exitGatewayIp: string | null;
  exitInterface: string | null;
  exitNodeReachable: boolean;
  exitNodeLatencyMs: number | null;
  dnsmasqService: string;
  cloudflaredService: string;
}

export interface RaspiProbeResult {
  targetIp: string | null;
  interface: string | null;
  reachable: boolean;
  latencyMs: number | null;
  error: string | null;
}

export async function getExitNodeProbe(): Promise<ExitProbeResult> {
  return runHelper<ExitProbeResult>(["exit-probe"]);
}

export async function getRaspiProbe(): Promise<RaspiProbeResult> {
  return runHelper<RaspiProbeResult>(["raspi-probe"]);
}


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
  pwmEnabled: boolean;
  patrol?: boolean;
  patrolSpeedDps?: number;
  patrolPauseSec?: number;
  patrolPauseAngles?: number[];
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
  updatedAt: string;
}

export async function getCctvStatus(): Promise<CctvStatusResult> {
  return runHelper<CctvStatusResult>(["cctv-status"]);
}

export async function listCctvRecordings(date?: string): Promise<CctvListResult> {
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return runHelper<CctvListResult>(["cctv-list", date]);
  }
  return runHelper<CctvListResult>(["cctv-list"]);
}

export async function presignCctvRecording(key: string): Promise<CctvPresignResult> {
  if (!/^recordings\/[0-9A-Za-z._\/-]+\.mp4$/.test(key) || key.includes("..")) {
    throw new Error("Invalid recording key.");
  }
  return runHelper<CctvPresignResult>(["cctv-presign", key]);
}

export async function getCctvServoStatus(): Promise<ServoStatusResult> {
  return runHelper<ServoStatusResult>(["cctv-servo-status"]);
}

export async function moveCctvServo(
  action: "left" | "right" | "center" | "set" | "patrol_on" | "patrol_off",
  value?: number
): Promise<ServoMoveResult> {
  if (value !== undefined) {
    return runHelper<ServoMoveResult>(["cctv-servo-move", action, String(Math.round(value))]);
  }
  return runHelper<ServoMoveResult>(["cctv-servo-move", action]);
}


export interface CctvSummaryResult {
  status: CctvStatusResult;
  statusError: string | null;
  recordings: CctvRecordingItem[];
  recordingsError: string | null;
  servo: ServoStatusResult | null;
  servoError: string | null;
}

export async function getCctvSummary(date?: string): Promise<CctvSummaryResult> {
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return runHelper<CctvSummaryResult>(["cctv-summary", date]);
  }
  return runHelper<CctvSummaryResult>(["cctv-summary"]);
}
