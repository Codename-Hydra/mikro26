import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";

interface AuditRow {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown>;
  ip_address: string | null;
  created_at: Date;
  actor_name: string | null;
  actor_email: string | null;
}

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const res = await query<AuditRow>(`
    SELECT
      a.id::text,
      a.action,
      a.target_type,
      a.target_id,
      a.metadata,
      a.ip_address,
      a.created_at,
      u.full_name AS actor_name,
      u.email AS actor_email
    FROM audit_logs a
    LEFT JOIN users u ON u.id = a.actor_user_id
    ORDER BY a.id DESC
    LIMIT 150
  `);

  return NextResponse.json({
    logs: res.rows.map((r) => ({
      id: r.id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      metadata: r.metadata,
      ipAddress: r.ip_address,
      createdAt: r.created_at.toISOString(),
      actorName: r.actor_name,
      actorEmail: r.actor_email,
    })),
  });
}
