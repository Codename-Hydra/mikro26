import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { LoginPortal } from "@/components/login-portal";
import { getCurrentUser, getRequestIp } from "@/lib/auth";
import {
  getVerifiedTunnelIpFromHeaders,
  isBridgeEligibleForRequest,
  resolveVpnIdentityByTunnelIp,
} from "@/lib/vpn-identity";

export const dynamic = "force-dynamic";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ vpn_error?: string }>;
}) {
  const user = await getCurrentUser();

  if (user) {
    if (user.status === "banned") {
      return (
        <LoginPortal
          bannedNotice={{
            email: user.email,
            fullName: user.fullName,
            reason: user.banReason,
          }}
        />
      );
    }
    if (user.status === "pending_invite") {
      redirect("/activate");
    }
    redirect("/dashboard");
  }

  const params = await searchParams;
  const vpnErrorParam = typeof params?.vpn_error === "string" ? params.vpn_error : null;

  const hdrs = await headers();
  const tunnelIp = getVerifiedTunnelIpFromHeaders(hdrs);

  if (tunnelIp) {
    const identity = await resolveVpnIdentityByTunnelIp(tunnelIp);
    if (identity.ok) {
      return (
        <LoginPortal
          vpnAutoMethod="direct_tun0"
          vpnErrorParam={vpnErrorParam}
        />
      );
    }
    if (identity.reason === "banned") {
      return (
        <LoginPortal
          bannedNotice={{
            email: identity.user.email,
            fullName: identity.user.fullName,
            reason: identity.user.banReason,
          }}
        />
      );
    }
    return <LoginPortal vpnAutoMethod={null} vpnErrorParam={vpnErrorParam} />;
  }

  let vpnAutoMethod: "bridge_tun0" | null = null;
  if (!vpnErrorParam) {
    const requestIp = await getRequestIp();
    const eligible = await isBridgeEligibleForRequest(requestIp);
    if (eligible) {
      vpnAutoMethod = "bridge_tun0";
    }
  }

  return <LoginPortal vpnAutoMethod={vpnAutoMethod} vpnErrorParam={vpnErrorParam} />;
}
