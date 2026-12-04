import crypto from "crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  isSecureRequest,
  SESSION_COOKIE_NAME,
  setSessionCookie,
  VPN_BRIDGE_NONCE_COOKIE_NAME,
} from "@/lib/auth";
import { getPortalOrigin } from "@/lib/config";
import { verifyVpnBridgeCodeToken, verifyVpnBridgeNonceToken } from "@/lib/crypto";
import {
  consumeVpnBridgeTokenJti,
  recordVpnAutoLogin,
  resolveVpnIdentityByTunnelIp,
} from "@/lib/vpn-identity";

function redirectWithClearCookie(req: Request, url: string, clearSession = false): NextResponse {
  const res = NextResponse.redirect(url, 302);
  const secure = isSecureRequest(req);
  res.cookies.set(VPN_BRIDGE_NONCE_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge: 0,
  });
  if (clearSession) {
    res.cookies.set(SESSION_COOKIE_NAME, "", {
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/",
      maxAge: 0,
    });
  }
  return res;
}

export async function GET(req: NextRequest) {
  const portalOrigin = getPortalOrigin();
  const codeParam = req.nextUrl.searchParams.get("code")?.trim() || "";
  const nonceCookie = req.cookies.get(VPN_BRIDGE_NONCE_COOKIE_NAME)?.value || "";

  const codePayload = verifyVpnBridgeCodeToken(codeParam);
  const cookiePayload = verifyVpnBridgeNonceToken(nonceCookie);

  if (!codePayload || !cookiePayload) {
    return redirectWithClearCookie(req, `${portalOrigin}/?vpn_error=invalid_challenge`);
  }

  const nonceA = Buffer.from(codePayload.nonce, "utf8");
  const nonceB = Buffer.from(cookiePayload.nonce, "utf8");
  if (nonceA.length !== nonceB.length || !crypto.timingSafeEqual(nonceA, nonceB)) {
    return redirectWithClearCookie(req, `${portalOrigin}/?vpn_error=invalid_challenge`);
  }

  const consumed = await consumeVpnBridgeTokenJti(codePayload.jti, codePayload.exp);
  if (!consumed) {
    return redirectWithClearCookie(req, `${portalOrigin}/?vpn_error=replay`);
  }

  const identity = await resolveVpnIdentityByTunnelIp(codePayload.tunnelIp);
  if (!identity.ok) {
    return redirectWithClearCookie(
      req,
      `${portalOrigin}/?vpn_error=${encodeURIComponent(identity.reason)}`,
      identity.reason === "banned"
    );
  }

  if (identity.user.id !== codePayload.uid || identity.commonName !== codePayload.cn) {
    return redirectWithClearCookie(req, `${portalOrigin}/?vpn_error=identity_mismatch`);
  }

  await recordVpnAutoLogin({
    userId: identity.user.id,
    email: identity.user.email,
    commonName: identity.commonName,
    configId: identity.configId,
    tunnelIp: identity.tunnelIp,
    method: "bridge_tun0",
  });

  const targetPath = identity.user.status === "authorized" ? "/dashboard" : "/activate";
  const res = redirectWithClearCookie(req, `${portalOrigin}${targetPath}?vpn_autologin=1`);
  setSessionCookie(res, req, identity.user.id);
  return res;
}
