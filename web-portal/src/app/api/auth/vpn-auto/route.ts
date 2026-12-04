import { NextResponse } from "next/server";
import { getRequestIp, setSessionCookie } from "@/lib/auth";
import {
  getVerifiedTunnelIpFromHeaders,
  isBridgeEligibleForRequest,
  recordVpnAutoLogin,
  resolveVpnIdentityByTunnelIp,
} from "@/lib/vpn-identity";

export async function POST(req: Request) {
  try {
    const tunnelIp = getVerifiedTunnelIpFromHeaders(req.headers);
    if (!tunnelIp) {
      const cfIp = await getRequestIp();
      const bridgeEligible = await isBridgeEligibleForRequest(cfIp);
      return NextResponse.json({
        authenticated: false,
        bridgeEligible,
      });
    }

    const identity = await resolveVpnIdentityByTunnelIp(tunnelIp);
    if (!identity.ok) {
      if (identity.reason === "banned") {
        return NextResponse.json(
          {
            authenticated: false,
            code: "BANNED",
            error: "Your account has been suspended by an administrator.",
            bannedNotice: {
              email: identity.user.email,
              fullName: identity.user.fullName,
              reason: identity.user.banReason,
            },
          },
          { status: 403 }
        );
      }

      return NextResponse.json({
        authenticated: false,
        reason: identity.reason,
      });
    }

    await recordVpnAutoLogin({
      userId: identity.user.id,
      email: identity.user.email,
      commonName: identity.commonName,
      configId: identity.configId,
      tunnelIp: identity.tunnelIp,
      method: "direct_tun0",
    });

    const res = NextResponse.json({
      authenticated: true,
      method: "direct_tun0",
      user: identity.user,
    });
    setSessionCookie(res, req, identity.user.id);
    return res;
  } catch (err) {
    console.error("VPN auto-login error:", err);
    return NextResponse.json({ authenticated: false }, { status: 500 });
  }
}
