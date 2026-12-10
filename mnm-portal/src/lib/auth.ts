import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { getAdminEmail } from "./config";
import { createSessionToken, verifySessionToken } from "./crypto";
import { query } from "./db";

export const SESSION_COOKIE_NAME = "mnm_session";
export const INST_GATE_COOKIE_NAME = "mnm_inst_gate";
export const SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 14;

export type UserRole = "admin" | "user";

export interface AuthUser {
  id: string;
  firebaseUid: string;
  email: string;
  domain: string;
  fullName: string;
  photoUrl: string | null;
  role: UserRole;
  createdAt: string;
  lastLoginAt: string;
}

export interface UserRow {
  id: string;
  firebase_uid: string;
  email: string;
  domain: string;
  full_name: string;
  photo_url: string | null;
  role: UserRole;
  created_at: Date;
  last_login_at: Date;
  whitelist_role?: UserRole | null;
}

export function mapUserRow(row: UserRow): AuthUser {
  return {
    id: row.id,
    firebaseUid: row.firebase_uid,
    email: row.email,
    domain: row.domain,
    fullName: row.full_name,
    photoUrl: row.photo_url,
    role: row.role,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at.toISOString(),
  };
}

export async function getRequestIp(): Promise<string | null> {
  const hdrs = await headers();
  const cfIp = hdrs.get("cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const xff = hdrs.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || null;
  return hdrs.get("x-real-ip")?.trim() || null;
}

export function isSecureRequest(req: Request): boolean {
  const xfProto = req.headers.get("x-forwarded-proto");
  if (xfProto) {
    return xfProto.split(",")[0]?.trim().toLowerCase() === "https";
  }
  return req.url.startsWith("https://");
}

export function setSessionCookie(res: NextResponse, req: Request, userId: string): void {
  const sessionToken = createSessionToken(userId);
  res.cookies.set(SESSION_COOKIE_NAME, sessionToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
    maxAge: SESSION_COOKIE_MAX_AGE,
  });
}

export async function findUserById(userId: string): Promise<AuthUser | null> {
  const res = await query<UserRow>(
    `SELECT u.id, u.firebase_uid, u.email, u.domain, u.full_name, u.photo_url,
            u.role, u.created_at, u.last_login_at, ae.role AS whitelist_role
     FROM users u
     LEFT JOIN allowed_emails ae ON LOWER(ae.email) = LOWER(u.email)
     WHERE u.id = $1
     LIMIT 1`,
    [userId]
  );

  const row = res.rows[0];
  if (!row) return null;

  const isPrimaryAdmin = row.email.toLowerCase() === getAdminEmail();
  if (!isPrimaryAdmin && !row.whitelist_role) {
    return null;
  }

  const effectiveRole: UserRole =
    isPrimaryAdmin || row.whitelist_role === "admin" ? "admin" : "user";

  if (row.role !== effectiveRole) {
    const updated = await query<UserRow>(
      `UPDATE users
       SET role = $1
       WHERE id = $2
       RETURNING id, firebase_uid, email, domain, full_name, photo_url, role, created_at, last_login_at`,
      [effectiveRole, row.id]
    );
    return mapUserRow(updated.rows[0] ?? { ...row, role: effectiveRole });
  }

  return mapUserRow(row);
}

export async function getCurrentUser(): Promise<AuthUser | null> {
  const hdrs = await headers();
  const authHeader = hdrs.get("authorization");
  let token: string | undefined;
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.slice(7).trim();
  }

  if (!token) {
    const cookieStore = await cookies();
    token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  }
  if (!token) return null;

  const payload = verifySessionToken(token);
  if (!payload) return null;

  return findUserById(payload.uid);
}

export async function requireAuthorizedUser(): Promise<
  { user: AuthUser; error?: never } | { user?: never; error: NextResponse }
> {
  const user = await getCurrentUser();
  if (!user) {
    return {
      error: NextResponse.json(
        { error: "Authentication and whitelist authorization required." },
        { status: 401 }
      ),
    };
  }
  return { user };
}

export async function requireAdmin(): Promise<
  { user: AuthUser; error?: never } | { user?: never; error: NextResponse }
> {
  const res = await requireAuthorizedUser();
  if (res.error) return res;
  if (res.user.role !== "admin") {
    return {
      error: NextResponse.json({ error: "Administrator privileges required." }, { status: 403 }),
    };
  }
  return { user: res.user };
}

export async function recordAuditLog(params: {
  actorUserId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, metadata, ip_address)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      params.actorUserId ?? null,
      params.action,
      params.targetType ?? null,
      params.targetId ?? null,
      JSON.stringify(params.metadata ?? {}),
      params.ipAddress ?? null,
    ]
  );
}
