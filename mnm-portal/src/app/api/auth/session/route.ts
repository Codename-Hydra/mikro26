import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getRequestIp,
  mapUserRow,
  recordAuditLog,
  setSessionCookie,
  type UserRole,
  type UserRow,
} from "@/lib/auth";
import { getAdminEmail } from "@/lib/config";
import { withTransaction } from "@/lib/db";
import { verifyGoogleInstitutionToken } from "@/lib/firebase-admin";

const BodySchema = z.object({
  idToken: z.string().min(10),
});

interface AllowedEmailRow {
  id: string;
  role: UserRole;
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

    const result = await withTransaction(async (client) => {
      const whitelistRes = await client.query<AllowedEmailRow>(
        `SELECT id, role
         FROM allowed_emails
         WHERE LOWER(email) = $1
         LIMIT 1`,
        [identity.email]
      );
      const whitelistEntry = whitelistRes.rows[0] ?? null;

      if (!isAdminEmail && !whitelistEntry) {
        return { allowed: false as const };
      }

      const effectiveRole: UserRole =
        isAdminEmail || whitelistEntry?.role === "admin" ? "admin" : "user";

      const existingRes = await client.query<UserRow>(
        `SELECT id, firebase_uid, email, domain, full_name, photo_url, role, created_at, last_login_at
         FROM users
         WHERE firebase_uid = $1 OR LOWER(email) = $2
         LIMIT 1
         FOR UPDATE`,
        [identity.uid, identity.email]
      );

      const existing = existingRes.rows[0];
      if (existing) {
        const updated = await client.query<UserRow>(
          `UPDATE users
           SET firebase_uid = $1,
               photo_url = COALESCE($2, photo_url),
               role = $3,
               last_login_at = NOW()
           WHERE id = $4
           RETURNING id, firebase_uid, email, domain, full_name, photo_url, role, created_at, last_login_at`,
          [identity.uid, identity.photoUrl, effectiveRole, existing.id]
        );
        return { allowed: true as const, userRow: updated.rows[0] };
      }

      const inserted = await client.query<UserRow>(
        `INSERT INTO users (firebase_uid, email, domain, full_name, photo_url, role)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, firebase_uid, email, domain, full_name, photo_url, role, created_at, last_login_at`,
        [
          identity.uid,
          identity.email,
          identity.domain,
          identity.fullName,
          identity.photoUrl,
          effectiveRole,
        ]
      );
      return { allowed: true as const, userRow: inserted.rows[0] };
    });

    if (!result.allowed) {
      await recordAuditLog({
        action: "login_rejected_not_whitelisted",
        targetType: "email",
        targetId: identity.email,
        metadata: { email: identity.email },
        ipAddress: ip,
      }).catch(() => undefined);

      return NextResponse.json(
        {
          error:
            "Your account is not on the authorized access whitelist. Ask the administrator to add your email.",
          code: "NOT_WHITELISTED",
        },
        { status: 403 }
      );
    }

    const userRow = result.userRow;
    await recordAuditLog({
      actorUserId: userRow.id,
      action: "login_success",
      targetType: "user",
      targetId: userRow.id,
      metadata: { email: userRow.email, role: userRow.role },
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
