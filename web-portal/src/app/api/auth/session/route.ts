import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getRequestIp,
  mapUserRow,
  recordAuditLog,
  setSessionCookie,
  type UserRole,
  type UserStatus,
} from "@/lib/auth";
import { getAdminEmail } from "@/lib/config";
import { withTransaction } from "@/lib/db";
import { verifyGoogleInstitutionToken } from "@/lib/firebase-admin";

const BodySchema = z.object({
  idToken: z.string().min(10),
});

interface DbUserRow {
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

export async function POST(req: Request) {
  try {
    const json = await req.json().catch(() => null);
    const parsed = BodySchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json({ error: "Missing authentication token." }, { status: 400 });
    }

    const ip = await getRequestIp();
    let identity;
    try {
      identity = await verifyGoogleInstitutionToken(parsed.data.idToken);
    } catch (err) {
      await recordAuditLog({
        action: "login_rejected_domain",
        metadata: { reason: err instanceof Error ? err.message : "verification_failed" },
        ipAddress: ip,
      }).catch(() => undefined);
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Institution account verification failed." },
        { status: 403 }
      );
    }

    const isAdminEmail = identity.email === getAdminEmail();

    const userRow = await withTransaction(async (client) => {
      const existingRes = await client.query<DbUserRow>(
        `SELECT id, firebase_uid, email, domain, full_name, photo_url, role, status,
                ban_reason, banned_at, authorized_at, created_at, last_login_at
         FROM users
         WHERE firebase_uid = $1 OR LOWER(email) = $2
         LIMIT 1
         FOR UPDATE`,
        [identity.uid, identity.email]
      );

      const existing = existingRes.rows[0];
      if (existing) {
        const nextRole: UserRole = isAdminEmail ? "admin" : existing.role;
        const nextStatus: UserStatus =
          existing.status === "banned"
            ? "banned"
            : isAdminEmail
              ? "authorized"
              : existing.status;

        // Preserve stored full_name so users cannot change their name after initial login.
        const updated = await client.query<DbUserRow>(
          `UPDATE users
           SET firebase_uid = $1,
               photo_url = COALESCE($2, photo_url),
               role = $3,
               status = $4,
               authorized_at = CASE WHEN $4 = 'authorized' AND authorized_at IS NULL THEN NOW() ELSE authorized_at END,
               last_login_at = NOW()
           WHERE id = $5
           RETURNING id, firebase_uid, email, domain, full_name, photo_url, role, status,
                     ban_reason, banned_at, authorized_at, created_at, last_login_at`,
          [identity.uid, identity.photoUrl, nextRole, nextStatus, existing.id]
        );
        return updated.rows[0];
      }

      const initialRole: UserRole = isAdminEmail ? "admin" : "user";
      const initialStatus: UserStatus = isAdminEmail ? "authorized" : "pending_invite";

      const inserted = await client.query<DbUserRow>(
        `INSERT INTO users (firebase_uid, email, domain, full_name, photo_url, role, status, authorized_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 = 'authorized' THEN NOW() ELSE NULL END)
         RETURNING id, firebase_uid, email, domain, full_name, photo_url, role, status,
                   ban_reason, banned_at, authorized_at, created_at, last_login_at`,
        [
          identity.uid,
          identity.email,
          identity.domain,
          identity.fullName,
          identity.photoUrl,
          initialRole,
          initialStatus,
        ]
      );
      return inserted.rows[0];
    });

    if (userRow.status === "banned") {
      await recordAuditLog({
        actorUserId: userRow.id,
        action: "login_blocked_banned",
        targetType: "user",
        targetId: userRow.id,
        ipAddress: ip,
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error: "Your account has been suspended by an administrator.",
          code: "BANNED",
          reason: userRow.ban_reason,
        },
        { status: 403 }
      );
    }

    await recordAuditLog({
      actorUserId: userRow.id,
      action: "login_success",
      targetType: "user",
      targetId: userRow.id,
      metadata: { email: userRow.email, role: userRow.role, status: userRow.status },
      ipAddress: ip,
    }).catch(() => undefined);

    const user = mapUserRow(userRow);
    const res = NextResponse.json({ user });
    setSessionCookie(res, req, userRow.id);
    return res;
  } catch (err) {
    console.error("Session creation error:", err);
    return NextResponse.json(
      { error: "Unable to complete sign-in. Please try again." },
      { status: 500 }
    );
  }
}
