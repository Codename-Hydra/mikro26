import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin, type UserRole } from "@/lib/auth";
import { getAdminEmail, getAllowedInstitutionDomain } from "@/lib/config";
import { query } from "@/lib/db";

const AddSchema = z.object({
  email: z.string().trim().email().max(255),
  note: z.string().trim().max(120).optional(),
  role: z.enum(["user", "admin"]).default("user"),
});

interface WhitelistJoinedRow {
  id: string;
  email: string;
  role: UserRole;
  note: string | null;
  added_by_email: string | null;
  created_at: Date;
  user_id: string | null;
  full_name: string | null;
  photo_url: string | null;
  last_login_at: Date | null;
}

interface AuditRow {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown>;
  ip_address: string | null;
  created_at: Date;
  actor_email: string | null;
  actor_name: string | null;
}

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const [entriesRes, auditRes] = await Promise.all([
    query<WhitelistJoinedRow>(
      `SELECT ae.id, ae.email, ae.role, ae.note, ae.added_by_email, ae.created_at,
              u.id AS user_id, u.full_name, u.photo_url, u.last_login_at
       FROM allowed_emails ae
       LEFT JOIN users u ON LOWER(u.email) = LOWER(ae.email)
       ORDER BY (LOWER(ae.email) = $1) DESC, (ae.role = 'admin') DESC, ae.created_at DESC`,
      [getAdminEmail()]
    ),
    query<AuditRow>(
      `SELECT al.id::text, al.action, al.target_type, al.target_id, al.metadata,
              al.ip_address, al.created_at,
              u.email AS actor_email, u.full_name AS actor_name
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.actor_user_id
       ORDER BY al.created_at DESC
       LIMIT 50`
    ),
  ]);

  return NextResponse.json({
    primaryAdminEmail: getAdminEmail(),
    allowedDomain: getAllowedInstitutionDomain(),
    entries: entriesRes.rows.map((r) => ({
      id: r.id,
      email: r.email,
      role: r.role,
      note: r.note,
      addedByEmail: r.added_by_email,
      createdAt: r.created_at.toISOString(),
      userId: r.user_id,
      fullName: r.full_name,
      photoUrl: r.photo_url,
      lastLoginAt: r.last_login_at ? r.last_login_at.toISOString() : null,
      isPrimaryAdmin: r.email.toLowerCase() === getAdminEmail(),
    })),
    auditLogs: auditRes.rows.map((a) => ({
      id: a.id,
      action: a.action,
      targetType: a.target_type,
      targetId: a.target_id,
      metadata: a.metadata,
      ipAddress: a.ip_address,
      createdAt: a.created_at.toISOString(),
      actorEmail: a.actor_email,
      actorName: a.actor_name,
    })),
  });
}

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const json = await req.json().catch(() => null);
  const parsed = AddSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Please provide a valid email address." }, { status: 400 });
  }

  const email = parsed.data.email.toLowerCase();
  const allowedDomain = getAllowedInstitutionDomain();
  const atIndex = email.lastIndexOf("@");
  const domain = atIndex >= 0 ? email.slice(atIndex + 1) : "";

  if (domain !== allowedDomain) {
    return NextResponse.json(
      { error: `Email must belong to the @${allowedDomain} institutional domain.` },
      { status: 400 }
    );
  }

  const isPrimaryAdmin = email === getAdminEmail();
  const role: UserRole = isPrimaryAdmin ? "admin" : parsed.data.role;
  const note = parsed.data.note ? parsed.data.note : null;

  const res = await query<{
    id: string;
    email: string;
    role: UserRole;
    note: string | null;
    added_by_email: string | null;
    created_at: Date;
  }>(
    `INSERT INTO allowed_emails (email, role, note, added_by_email)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO UPDATE
       SET role = EXCLUDED.role,
           note = COALESCE(EXCLUDED.note, allowed_emails.note),
           added_by_email = EXCLUDED.added_by_email
     RETURNING id, email, role, note, added_by_email, created_at`,
    [email, role, note, admin.email]
  );

  await query(
    `UPDATE users SET role = $1 WHERE LOWER(email) = $2 AND role <> $1`,
    [role, email]
  ).catch(() => undefined);

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "whitelist_email_added",
    targetType: "allowed_email",
    targetId: email,
    metadata: { email, role, note },
    ipAddress: ip,
  }).catch(() => undefined);

  const row = res.rows[0];
  return NextResponse.json(
    {
      entry: {
        id: row.id,
        email: row.email,
        role: row.role,
        note: row.note,
        addedByEmail: row.added_by_email,
        createdAt: row.created_at.toISOString(),
        isPrimaryAdmin,
      },
    },
    { status: 201 }
  );
}
