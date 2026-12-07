import * as Linking from "expo-linking";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import type { VideoSource } from "expo-video";
import type {
  AuthSession,
  AuthUser,
  CctvSummaryResponse,
  ParsedRecording,
  ServoAction,
  ServoStatusResult,
} from "../types";
import {
  getUtcDatePrefixesForLocalDate,
  normalizeAndSortRecordings,
} from "./recordings";

export const DEFAULT_BASE_URL = "https://vpn1.gabrielseto.dev";
const STORE_SESSION_KEY = "mikro26_cctv_session_v1";

function normalizeBaseUrl(raw: string): string {
  return (raw.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Cookie: `vpn_session=${token}`,
  };
}

function generateNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let out = "";
  for (let i = 0; i < 32; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

export async function loadSavedSession(): Promise<AuthSession | null> {
  try {
    const raw = await SecureStore.getItemAsync(STORE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed?.token || !parsed?.baseUrl) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveSession(session: AuthSession): Promise<void> {
  await SecureStore.setItemAsync(STORE_SESSION_KEY, JSON.stringify(session));
}

export async function clearSavedSession(): Promise<void> {
  await SecureStore.deleteItemAsync(STORE_SESSION_KEY).catch(() => undefined);
}

export async function tryVpnAutoLogin(rawBaseUrl: string): Promise<AuthSession | null> {
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(`${baseUrl}/api/auth/vpn-auto`, {
      method: "POST",
      headers: {
        "X-Mobile-Client": "1",
      },
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as {
      authenticated?: boolean;
      token?: string;
      user?: AuthUser;
    };
    if (res.ok && data.authenticated && data.token && data.user) {
      const session: AuthSession = { baseUrl, token: data.token, user: data.user };
      await saveSession(session);
      return session;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function loginViaBrowser(rawBaseUrl: string): Promise<AuthSession> {
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  const nonce = generateNonce();
  const redirectUri = Linking.createURL("auth");
  const authUrl = `${baseUrl}/mobile-auth?redirect=${encodeURIComponent(
    redirectUri
  )}&nonce=${encodeURIComponent(nonce)}`;

  const result = await WebBrowser.openAuthSessionAsync(authUrl, redirectUri);
  if (result.type !== "success" || !result.url) {
    throw new Error("Sign-in cancelled.");
  }

  const parsed = Linking.parse(result.url);
  const code = typeof parsed.queryParams?.code === "string" ? parsed.queryParams.code : "";
  const returnedNonce =
    typeof parsed.queryParams?.nonce === "string" ? parsed.queryParams.nonce : "";
  if (!code || returnedNonce !== nonce) {
    throw new Error("Invalid authentication callback received.");
  }

  const exRes = await fetch(`${baseUrl}/api/auth/mobile-exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, nonce }),
  });
  const exJson = (await exRes.json().catch(() => ({}))) as {
    token?: string;
    user?: AuthUser;
    error?: string;
  };
  if (!exRes.ok || !exJson.token || !exJson.user) {
    throw new Error(exJson.error || "Could not complete mobile authentication.");
  }

  const session: AuthSession = {
    baseUrl,
    token: exJson.token,
    user: exJson.user,
  };
  await saveSession(session);
  return session;
}

export class UnauthorizedError extends Error {
  constructor(message = "Session expired or unauthorized.") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

async function fetchCctvSummaryRaw(
  baseUrl: string,
  token: string,
  utcDate?: string,
  force?: boolean
): Promise<CctvSummaryResponse> {
  const params = new URLSearchParams();
  if (utcDate) params.set("date", utcDate);
  if (force) params.set("refresh", "1");
  const qs = params.toString() ? `?${params.toString()}` : "";

  const res = await fetch(`${baseUrl}/api/admin/cctv${qs}`, {
    headers: authHeaders(token),
  });
  if (res.status === 401 || res.status === 403) {
    throw new UnauthorizedError();
  }
  const json = (await res.json().catch(() => ({}))) as CctvSummaryResponse & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || `Failed to load CCTV data (${res.status}).`);
  }
  return json;
}

export async function fetchCctvForLocalDate(
  session: AuthSession,
  localDate: Date | null,
  force = false
): Promise<{
  summary: CctvSummaryResponse;
  clips: ParsedRecording[];
}> {
  if (!localDate) {
    const summary = await fetchCctvSummaryRaw(session.baseUrl, session.token, undefined, force);
    const clips = normalizeAndSortRecordings([summary.recordings || []], null);
    return { summary, clips };
  }

  const utcDates = getUtcDatePrefixesForLocalDate(localDate);
  const results = await Promise.all(
    utcDates.map((d, idx) =>
      fetchCctvSummaryRaw(session.baseUrl, session.token, d, force && idx === utcDates.length - 1)
    )
  );
  const latest = results[results.length - 1];
  const clips = normalizeAndSortRecordings(
    results.map((r) => r.recordings || []),
    localDate
  );
  return {
    summary: {
      ...latest,
      recordings: clips,
    },
    clips,
  };
}

export async function fetchServoStatus(session: AuthSession): Promise<ServoStatusResult> {
  const res = await fetch(`${session.baseUrl}/api/admin/cctv/servo`, {
    headers: authHeaders(session.token),
  });
  if (res.status === 401 || res.status === 403) {
    throw new UnauthorizedError();
  }
  const json = (await res.json().catch(() => ({}))) as ServoStatusResult & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || "Failed to fetch servo status.");
  }
  return json;
}

export async function moveServo(
  session: AuthSession,
  action: ServoAction,
  value?: number
): Promise<ServoStatusResult> {
  const res = await fetch(`${session.baseUrl}/api/admin/cctv/servo`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(session.token),
    },
    body: JSON.stringify({ action, value }),
  });
  if (res.status === 401 || res.status === 403) {
    throw new UnauthorizedError();
  }
  const json = (await res.json().catch(() => ({}))) as ServoStatusResult & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || "Servo command failed.");
  }
  return json;
}

export function buildLiveStreamSource(session: AuthSession, reloadKey: number): VideoSource {
  return {
    uri: `${session.baseUrl}/api/admin/cctv/live/index.m3u8?_r=${reloadKey}`,
    headers: authHeaders(session.token),
  };
}

export function buildRecordingSource(session: AuthSession, key: string): VideoSource {
  return {
    uri: `${session.baseUrl}/api/admin/cctv/recordings/stream?key=${encodeURIComponent(key)}`,
    headers: authHeaders(session.token),
  };
}
