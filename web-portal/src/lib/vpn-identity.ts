import crypto from "crypto";
import {
  ensureAdminPromotion,
  mapUserRow,
  recordAuditLog,
  type AuthUser,
  type UserRow,
} from "./auth";
import { getVpnInternalSecret } from "./config";
import { query } from "./db";
import { getZeroTierExitPublicIp } from "./traffic-sync";
import { getLiveVpnClients, type LiveVpnClient } from "./vpn-helper";

const TUNNEL_IP_REGEX = /^10\.8\.0\.([2-9]|[1-9]\d|1\d{2}|2[0-4]\d|25[0-4])$/;
const COMMON_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const RESERVED_CNS = new Set(["server", "ca", "client1", "undef"]);

interface VpnConfigUserRow extends UserRow {
  config_id: string;
  config_label: string;
  common_name: string;
  config_status: "active" | "revoked";
}

export type VpnIdentityFailureReason =
  | "invalid_tunnel_ip"
  | "no_live_tunnel"
  | "ambiguous_tunnel"
  | "invalid_common_name"
  | "unregistered_cert"
  | "revoked_config"
  | "banned";

export type VpnIdentityResult =
  | {
      ok: true;
      user: AuthUser;
      tunnelIp: string;
      commonName: string;
      configId: string;
      configLabel: string;
      connectedSinceTs: number;
    }
  | {
      ok: false;
      reason: Exclude<VpnIdentityFailureReason, "banned">;
    }
  | {
      ok: false;
      reason: "banned";
      user: AuthUser;
    };

function timingSafeSecretEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Extracts the OpenVPN client tunnel IP ONLY when the internal reverse-proxy
 * secret matches, preventing header spoofing over Cloudflare Tunnel.
 */
export function getVerifiedTunnelIpFromHeaders(hdrs: Headers): string | null {
  const expectedSecret = getVpnInternalSecret();
  if (!expectedSecret) return null;

  const providedSecret = hdrs.get("x-vpn-internal-secret");
  if (!providedSecret || !timingSafeSecretEquals(providedSecret, expectedSecret)) {
    return null;
  }

  const rawIp = hdrs.get("x-vpn-tunnel-ip")?.trim() || "";
  if (!TUNNEL_IP_REGEX.test(rawIp)) {
    return null;
  }

  return rawIp;
}

/**
 * Resolves the exact portal user from a verified OpenVPN tunnel IP by querying
 * OpenVPN's live management state (`status 2`) and cross-checking active config
 * ownership in PostgreSQL. Refuses on any ambiguity, revocation, or ban.
 */
export async function resolveVpnIdentityByTunnelIp(
  tunnelIp: string
): Promise<VpnIdentityResult> {
  if (!TUNNEL_IP_REGEX.test(tunnelIp)) {
    return { ok: false, reason: "invalid_tunnel_ip" };
  }

  let liveClients: LiveVpnClient[];
  try {
    liveClients = await getLiveVpnClients();
  } catch {
    return { ok: false, reason: "no_live_tunnel" };
  }
  const matches = liveClients.filter((client) => client.virtualAddress === tunnelIp);

  if (matches.length === 0) {
    return { ok: false, reason: "no_live_tunnel" };
  }

  if (matches.length > 1) {
    await recordAuditLog({
      action: "vpn_identity_ambiguous",
      targetType: "tunnel_ip",
      targetId: tunnelIp,
      metadata: {
        commonNames: matches.map((m) => m.commonName),
      },
      ipAddress: tunnelIp,
    }).catch(() => undefined);
    return { ok: false, reason: "ambiguous_tunnel" };
  }

  const liveClient = matches[0];
  const cn = liveClient.commonName?.trim() || "";
  if (
    !COMMON_NAME_REGEX.test(cn) ||
    RESERVED_CNS.has(cn.toLowerCase()) ||
    !liveClient.connectedSinceTs
  ) {
    return { ok: false, reason: "invalid_common_name" };
  }

  const res = await query<VpnConfigUserRow>(
    `SELECT c.id AS config_id,
            c.label AS config_label,
            c.common_name,
            c.status AS config_status,
            u.id,
            u.firebase_uid,
            u.email,
            u.domain,
            u.full_name,
            u.photo_url,
            u.role,
            u.status,
            u.ban_reason,
            u.banned_at,
            u.authorized_at,
            u.created_at,
            u.last_login_at
     FROM vpn_configs c
     JOIN users u ON u.id = c.user_id
     WHERE c.common_name = $1
     LIMIT 2`,
    [cn]
  );

  if (res.rows.length !== 1) {
    return { ok: false, reason: "unregistered_cert" };
  }

  const row = res.rows[0];
  if (row.config_status !== "active") {
    return { ok: false, reason: "revoked_config" };
  }

  const normalized = await ensureAdminPromotion(row);
  const user = mapUserRow(normalized);

  if (user.status === "banned") {
    return { ok: false, reason: "banned", user };
  }

  return {
    ok: true,
    user,
    tunnelIp,
    commonName: row.common_name,
    configId: row.config_id,
    configLabel: row.config_label,
    connectedSinceTs: liveClient.connectedSinceTs,
  };
}

export async function recordVpnAutoLogin(params: {
  userId: string;
  email: string;
  commonName: string;
  configId: string;
  tunnelIp: string;
  method: "direct_tun0" | "bridge_tun0";
}): Promise<void> {
  await query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [params.userId]);
  await recordAuditLog({
    actorUserId: params.userId,
    action: "vpn_auto_login",
    targetType: "vpn_config",
    targetId: params.configId,
    metadata: {
      email: params.email,
      commonName: params.commonName,
      tunnelIp: params.tunnelIp,
      method: params.method,
    },
    ipAddress: params.tunnelIp,
  }).catch(() => undefined);
}

/**
 * Atomically consumes a single-use bridge token ID to prevent replay attacks.
 */
export async function consumeVpnBridgeTokenJti(
  jti: string,
  expiresAtMs: number
): Promise<boolean> {
  await query(`DELETE FROM vpn_consumed_tokens WHERE expires_at < NOW()`).catch(() => undefined);
  const res = await query<{ jti: string }>(
    `INSERT INTO vpn_consumed_tokens (jti, expires_at)
     VALUES ($1, $2)
     ON CONFLICT (jti) DO NOTHING
     RETURNING jti`,
    [jti, new Date(expiresAtMs).toISOString()]
  );
  return (res.rowCount ?? 0) === 1;
}

/**
 * Checks whether a Cloudflare-routed request shares the ZeroTier exit IP
 * while at least one VPN client is currently connected, making it eligible
 * for the direct-tunnel bridge probe.
 */
export async function isBridgeEligibleForRequest(requestIp: string | null): Promise<boolean> {
  if (!requestIp) return false;
  const exitIp = await getZeroTierExitPublicIp();
  if (!exitIp || requestIp !== exitIp) return false;
  const clients = await getLiveVpnClients().catch(() => []);
  return clients.length > 0;
}
