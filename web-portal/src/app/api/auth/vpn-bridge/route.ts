import crypto from "crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getPortalOrigin } from "@/lib/config";
import { createVpnBridgeCodeToken } from "@/lib/crypto";
import {
  getVerifiedTunnelIpFromHeaders,
  resolveVpnIdentityByTunnelIp,
} from "@/lib/vpn-identity";

const NONCE_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

export async function GET(req: NextRequest) {
  const portalOrigin = getPortalOrigin();
  const nonce = req.nextUrl.searchParams.get("nonce")?.trim() || "";
  if (!NONCE_REGEX.test(nonce)) {
    return NextResponse.redirect(`${portalOrigin}/?vpn_error=invalid_challenge`, 302);
  }

  const tunnelIp = getVerifiedTunnelIpFromHeaders(req.headers);
  if (!tunnelIp) {
    return NextResponse.redirect(`${portalOrigin}/?vpn_error=unavailable`, 302);
  }

  const identity = await resolveVpnIdentityByTunnelIp(tunnelIp);
  if (!identity.ok) {
    return NextResponse.redirect(
      `${portalOrigin}/?vpn_error=${encodeURIComponent(identity.reason)}`,
      302
    );
  }

  const code = createVpnBridgeCodeToken(
    {
      jti: crypto.randomUUID(),
      uid: identity.user.id,
      cn: identity.commonName,
      tunnelIp: identity.tunnelIp,
      nonce,
    },
    30_000
  );

  return NextResponse.redirect(
    `${portalOrigin}/api/auth/vpn-complete?code=${encodeURIComponent(code)}`,
    302
  );
}
