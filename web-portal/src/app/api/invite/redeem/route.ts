import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getRequestIp,
  mapUserRow,
  requireAuthenticatedUser,
  type UserRole,
  type UserStatus,
} from "@/lib/auth";
import { withTransaction } from "@/lib/db";

const BodySchema = z.object({
  code: z.string().trim().min(3).max(64),
});

interface InviteRow {
  id: string;
  code: string;
  max_uses: number;
  used_count: number;
  is_revoked: boolean;
}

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
  const authRes = await requireAuthenticatedUser();
  if (authRes.error) return authRes.error;
  const authUser = authRes.user;

  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Please enter a valid invite code." }, { status: 400 });
  }

  const normalizedCode = parsed.data.code.trim().toUpperCase();
  const ip = await getRequestIp();

  try {
    const updatedUser = await withTransaction(async (client) => {
      const userRes = await client.query<{ id: string; status: UserStatus }>(
        `SELECT id, status FROM users WHERE id = $1 FOR UPDATE`,
        [authUser.id]
      );
      const lockedUser = userRes.rows[0];
      if (!lockedUser) {
        throw Object.assign(new Error("User record not found."), { status: 404 });
      }
      if (lockedUser.status === "banned") {
        throw Object.assign(new Error("Account is suspended."), { status: 403 });
      }
      if (lockedUser.status === "authorized") {
        throw Object.assign(new Error("Your account is already authorized."), { status: 409 });
      }

      const codeRes = await client.query<InviteRow>(
        `SELECT id, code, max_uses, used_count, is_revoked
         FROM invite_codes
         WHERE UPPER(code) = $1
         LIMIT 1
         FOR UPDATE`,
        [normalizedCode]
      );
      const invite = codeRes.rows[0];
      if (!invite) {
        throw Object.assign(new Error("Invalid invite code."), { status: 404 });
      }
      if (invite.is_revoked) {
        throw Object.assign(new Error("This invite code has been revoked."), { status: 400 });
      }
      if (invite.used_count >= invite.max_uses) {
        throw Object.assign(
          new Error("This invite code has reached its redemption limit."),
          { status: 400 }
        );
      }

      await client.query(
        `INSERT INTO invite_redemptions (invite_code_id, user_id) VALUES ($1, $2)`,
        [invite.id, authUser.id]
      );

      await client.query(
        `UPDATE invite_codes SET used_count = used_count + 1 WHERE id = $1`,
        [invite.id]
      );

      const nextUserRes = await client.query<DbUserRow>(
        `UPDATE users
         SET status = 'authorized',
             authorized_at = NOW(),
             invited_by_code_id = $1
         WHERE id = $2
         RETURNING id, firebase_uid, email, domain, full_name, photo_url, role, status,
                   ban_reason, banned_at, authorized_at, created_at, last_login_at`,
        [invite.id, authUser.id]
      );

      await client.query(
        `INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, metadata, ip_address)
         VALUES ($1, 'invite_redeemed', 'invite_code', $2, $3::jsonb, $4)`,
        [authUser.id, invite.id, JSON.stringify({ code: invite.code }), ip]
      );

      return mapUserRow(nextUserRes.rows[0]);
    });

    return NextResponse.json({ ok: true, user: updatedUser });
  } catch (err) {
    const status =
      typeof err === "object" && err !== null && "status" in err
        ? Number((err as { status: number }).status)
        : 500;
    const message = err instanceof Error ? err.message : "Failed to redeem invite code.";
    return NextResponse.json({ error: message }, { status });
  }
}
