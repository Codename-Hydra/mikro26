import crypto from "crypto";
import { NextResponse } from "next/server";
import { isSecureRequest, VPN_BRIDGE_NONCE_COOKIE_NAME } from "@/lib/auth";
import { createVpnBridgeNonceToken } from "@/lib/crypto";

export async function POST(req: Request) {
  const nonce = crypto.randomBytes(24).toString("base64url");
  const token = createVpnBridgeNonceToken(nonce, 60_000);
  const bridgeOrigin = process.env.VPN_BRIDGE_ORIGIN?.trim() || "http://10.8.0.1:8080";
  const bridgeUrl = `${bridgeOrigin.replace(/\/+$/, "")}/api/auth/vpn-bridge?nonce=${encodeURIComponent(nonce)}`;

  const res = NextResponse.json({ bridgeUrl });
  res.cookies.set(VPN_BRIDGE_NONCE_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
    maxAge: 60,
  });
  return res;
}
