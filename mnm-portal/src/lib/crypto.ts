import crypto from "crypto";
import { getSessionSecret } from "./config";

export interface SessionTokenPayload {
  uid: string;
  exp: number;
}

export interface InstitutionGatePayload {
  domain: string;
  exp: number;
}

function signPayload(payload: object): string {
  const secret = getSessionSecret();
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifySignedPayload<T extends { exp: number }>(token: string): T | null {
  if (!token || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;

  const secret = getSessionSecret();
  const expectedSig = crypto.createHmac("sha256", secret).update(data).digest("base64url");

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

export function createSessionToken(
  userId: string,
  ttlMs = 1000 * 60 * 60 * 24 * 14
): string {
  return signPayload({
    uid: userId,
    exp: Date.now() + ttlMs,
  } satisfies SessionTokenPayload);
}

export function verifySessionToken(token: string): SessionTokenPayload | null {
  return verifySignedPayload<SessionTokenPayload>(token);
}

export function createInstitutionGateToken(
  domain: string,
  ttlMs = 1000 * 60 * 10
): string {
  return signPayload({
    domain,
    exp: Date.now() + ttlMs,
  } satisfies InstitutionGatePayload);
}

export function verifyInstitutionGateToken(token: string): InstitutionGatePayload | null {
  return verifySignedPayload<InstitutionGatePayload>(token);
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}
