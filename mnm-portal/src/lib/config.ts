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

export function getTelemetryIngestToken(): string {
  const token = process.env.TELEMETRY_INGEST_TOKEN?.trim();
  if (!token || token.length < 24) {
    throw new Error("TELEMETRY_INGEST_TOKEN environment variable must be at least 24 characters.");
  }
  return token;
}

export function getFaceIngestToken(): string {
  const token = process.env.FACE_INGEST_TOKEN?.trim();
  if (token && token.length >= 24) {
    return token;
  }
  return getTelemetryIngestToken();
}

export function getFaceStorageDir(): string {
  return process.env.FACE_STORAGE_DIR?.trim() || "/var/lib/mnm-faces";
}

export function getJetsonFaceApiUrl(): string | null {
  const raw = process.env.JETSON_FACE_API_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

export function getVpnHelperPath(): string {
  return process.env.VPN_HELPER_PATH || "/usr/local/sbin/vpn-helper.sh";
}

export function getPortalOrigin(): string {
  const origin = process.env.PORTAL_ORIGIN?.trim() || "https://mnm.gabrielseto.dev";
  return origin.replace(/\/+$/, "");
}
