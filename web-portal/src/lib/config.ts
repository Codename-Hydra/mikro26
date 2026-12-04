export const MAX_ACTIVE_VPN_CONFIGS_USER = 2;

export function getAllowedInstitutionDomain(): string {
  return (process.env.ALLOWED_INSTITUTION_DOMAIN || "student.ub.ac.id")
    .trim()
    .toLowerCase();
}

export function getAdminEmail(): string {
  return (process.env.ADMIN_EMAIL || "gabrielseto@student.ub.ac.id")
    .trim()
    .toLowerCase();
}

export function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET environment variable must be at least 32 characters.");
  }
  return secret;
}

export function getOvpnEncryptionKey(): Buffer {
  const hex = process.env.OVPN_ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error("OVPN_ENCRYPTION_KEY must be a 64-char hex string (32 bytes).");
  }
  return Buffer.from(hex, "hex");
}

export function getVpnHelperPath(): string {
  return process.env.VPN_HELPER_PATH || "/usr/local/sbin/vpn-helper.sh";
}

export function getVpnInternalSecret(): string | null {
  const secret = process.env.VPN_INTERNAL_SECRET?.trim();
  if (!secret || secret.length < 32) {
    return null;
  }
  return secret;
}

export function getPortalOrigin(): string {
  const origin = process.env.PORTAL_ORIGIN?.trim() || "https://vpn1.gabrielseto.dev";
  return origin.replace(/\/+$/, "");
}
