import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { getAdminEmail } from "./config";
import { createSessionToken, verifySessionToken } from "./crypto";
import { query } from "./db";

export const SESSION_COOKIE_NAME = "vpn_session";
export const INST_GATE_COOKIE_NAME = "vpn_inst_gate";
export const VPN_BRIDGE_NONCE_COOKIE_NAME = "vpn_bridge_nonce";
export const SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 14;

export type UserRole = "admin" | "user";
export type UserStatus = "pending_invite" | "authorized" | "banned";

export interface AuthUser {
  id: string;
  firebaseUid: string;
  email: string;
  domain: string;
  fullName: string;
  photoUrl: string | null;
  role: UserRole;
  status: UserStatus;
  banReason: string | null;
  bannedAt: string | null;
  authorizedAt: string | null;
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
  status: UserStatus;
  ban_reason: string | null;
  banned_at: Date | null;
  authorized_at: Date | null;
  created_at: Date;
  last_login_at: Date;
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
    status: row.status,
    banReason: row.ban_reason,
    bannedAt: row.banned_at ? row.banned_at.toISOString() : null,
    authorizedAt: row.authorized_at ? row.authorized_at.toISOString() : null,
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

export async function ensureAdminPromotion(row: UserRow): Promise<UserRow> {
  if (
    row.email.toLowerCase() === getAdminEmail() &&
    (row.role !== "admin" || row.status === "pending_invite")
  ) {
    const promoted = await query<UserRow>(
      `UPDATE users
       SET role = 'admin',
           status = CASE WHEN status = 'banned' THEN 'banned' ELSE 'authorized' END,
           authorized_at = COALESCE(authorized_at, NOW())
       WHERE id = $1
       RETURNING id, firebase_uid, email, domain, full_name, photo_url, role, status,
                 ban_reason, banned_at, authorized_at, created_at, last_login_at`,
      [row.id]
    );
    return promoted.rows[0] ?? row;
  }
  return row;
}

export async function findUserById(userId: string): Promise<AuthUser | null> {
  const res = await query<UserRow>(
    `SELECT id, firebase_uid, email, domain, full_name, photo_url, role, status,
            ban_reason, banned_at, authorized_at, created_at, last_login_at
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [userId]
  );

  const row = res.rows[0];
  if (!row) return null;

  const normalized = await ensureAdminPromotion(row);
  return mapUserRow(normalized);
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

export async function requireAuthenticatedUser(): Promise<
  { user: AuthUser; error?: never } | { user?: never; error: NextResponse }
> {
  const user = await getCurrentUser();
  if (!user) {
    return {
      error: NextResponse.json({ error: "Authentication required." }, { status: 401 }),
    };
  }
  if (user.status === "banned") {
    return {
      error: NextResponse.json(
        { error: "Account has been suspended by an administrator.", code: "BANNED", reason: user.banReason },
        { status: 403 }
      ),
    };
  }
  return { user };
}

export async function requireAuthorizedUser(): Promise<
  { user: AuthUser; error?: never } | { user?: never; error: NextResponse }
> {
  const res = await requireAuthenticatedUser();
  if (res.error) return res;
  if (res.user.status !== "authorized") {
    return {
      error: NextResponse.json(
        { error: "Invite code activation is required before accessing VPN configurations.", code: "INVITE_REQUIRED" },
        { status: 403 }
      ),
    };
  }
  return { user: res.user };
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

export function isSuperAdmin(user: AuthUser): boolean {
  return (
    user.status === "authorized" &&
    user.role === "admin" &&
    user.email.toLowerCase() === getAdminEmail()
  );
}

export async function requireSuperAdmin(): Promise<
  { user: AuthUser; error?: never } | { user?: never; error: NextResponse }
> {
  const res = await requireAdmin();
  if (res.error) return res;
  if (!isSuperAdmin(res.user)) {
    return {
      error: NextResponse.json({ error: "Superadmin privileges required." }, { status: 403 }),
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
