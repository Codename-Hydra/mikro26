import crypto from "crypto";
import { getOvpnEncryptionKey, getSessionSecret } from "./config";

export interface SessionTokenPayload {
  uid: string;
  exp: number;
}

export interface InstitutionGatePayload {
  domain: string;
  exp: number;
}

export interface VpnBridgeNoncePayload {
  typ: "vpn_nonce";
  nonce: string;
  exp: number;
}

export interface VpnBridgeCodePayload {
  typ: "vpn_code";
  jti: string;
  uid: string;
  cn: string;
  tunnelIp: string;
  nonce: string;
  exp: number;
}

export interface MobileAuthCodePayload {
  typ: "mobile_code";
  jti: string;
  uid: string;
  nonce: string;
  exp: number;
}

function signPayload(payload: object): string {
  const secret = getSessionSecret();
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

function verifySignedPayload<T extends { exp: number }>(token: string): T | null {
  if (!token || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;

  const secret = getSessionSecret();
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");

  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as T;
    if (typeof decoded.exp !== "number" || Date.now() > decoded.exp) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function createSessionToken(userId: string, ttlMs = 1000 * 60 * 60 * 24 * 14): string {
  return signPayload({
    uid: userId,
    exp: Date.now() + ttlMs,
  } satisfies SessionTokenPayload);
}

export function verifySessionToken(token: string): SessionTokenPayload | null {
  return verifySignedPayload<SessionTokenPayload>(token);
}

export function createInstitutionGateToken(domain: string, ttlMs = 1000 * 60 * 10): string {
  return signPayload({
    domain,
    exp: Date.now() + ttlMs,
  } satisfies InstitutionGatePayload);
}

export function verifyInstitutionGateToken(token: string): InstitutionGatePayload | null {
  return verifySignedPayload<InstitutionGatePayload>(token);
}

export function createVpnBridgeNonceToken(nonce: string, ttlMs = 60_000): string {
  return signPayload({
    typ: "vpn_nonce",
    nonce,
    exp: Date.now() + ttlMs,
  } satisfies VpnBridgeNoncePayload);
}

export function verifyVpnBridgeNonceToken(token: string): VpnBridgeNoncePayload | null {
  const payload = verifySignedPayload<VpnBridgeNoncePayload>(token);
  if (!payload || payload.typ !== "vpn_nonce" || typeof payload.nonce !== "string") {
    return null;
  }
  return payload;
}

export function createVpnBridgeCodeToken(
  params: { jti: string; uid: string; cn: string; tunnelIp: string; nonce: string },
  ttlMs = 30_000
): string {
  return signPayload({
    typ: "vpn_code",
    jti: params.jti,
    uid: params.uid,
    cn: params.cn,
    tunnelIp: params.tunnelIp,
    nonce: params.nonce,
    exp: Date.now() + ttlMs,
  } satisfies VpnBridgeCodePayload);
}

export function verifyVpnBridgeCodeToken(token: string): VpnBridgeCodePayload | null {
  const payload = verifySignedPayload<VpnBridgeCodePayload>(token);
  if (
    !payload ||
    payload.typ !== "vpn_code" ||
    typeof payload.jti !== "string" ||
    typeof payload.uid !== "string" ||
    typeof payload.cn !== "string" ||
    typeof payload.tunnelIp !== "string" ||
    typeof payload.nonce !== "string"
  ) {
    return null;
  }
  return payload;
}

export function createMobileAuthCodeToken(
  params: { jti: string; uid: string; nonce: string },
  ttlMs = 60_000
): string {
  return signPayload({
    typ: "mobile_code",
    jti: params.jti,
    uid: params.uid,
    nonce: params.nonce,
    exp: Date.now() + ttlMs,
  } satisfies MobileAuthCodePayload);
}

export function verifyMobileAuthCodeToken(token: string): MobileAuthCodePayload | null {
  const payload = verifySignedPayload<MobileAuthCodePayload>(token);
  if (
    !payload ||
    payload.typ !== "mobile_code" ||
    typeof payload.jti !== "string" ||
    typeof payload.uid !== "string" ||
    typeof payload.nonce !== "string"
  ) {
    return null;
  }
  return payload;
}

export function encryptOvpnContent(plaintext: string): string {
  const key = getOvpnEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptOvpnContent(stored: string): string {
  if (!stored.startsWith("v1:")) {
    return stored;
  }
  const parts = stored.split(":");
  if (parts.length !== 4) {
    throw new Error("Corrupted encrypted VPN profile payload.");
  }
  const key = getOvpnEncryptionKey();
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

export function generateInviteCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const pick = (len: number) => {
    const bytes = crypto.randomBytes(len);
    let out = "";
    for (let i = 0; i < len; i++) {
      out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
  };
  return `VPN-${pick(4)}-${pick(4)}`;
}
