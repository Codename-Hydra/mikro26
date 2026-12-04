import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { generateInviteCode } from "@/lib/crypto";
import { query } from "@/lib/db";

const CreateInviteSchema = z.object({
  code: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .refine((s) => s === "" || /^[A-Z0-9_-]{4,32}$/.test(s), {
      message: "Custom code must be 4-32 characters (A-Z, 0-9, -, _).",
    })
    .optional(),
  maxUses: z.number().int().min(1).max(1000).default(1),
  note: z.string().trim().max(120).optional(),
});

interface InviteListRow {
  id: string;
  code: string;
  note: string | null;
  max_uses: number;
  used_count: number;
  is_revoked: boolean;
  revoked_at: Date | null;
  created_at: Date;
  created_by_email: string | null;
  redemptions: Array<{
    userId: string;
    fullName: string;
    email: string;
    redeemedAt: string;
  }>;
}

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const res = await query<InviteListRow>(`
    SELECT
      ic.id,
      ic.code,
      ic.note,
      ic.max_uses,
      ic.used_count,
      ic.is_revoked,
      ic.revoked_at,
      ic.created_at,
      creator.email AS created_by_email,
      COALESCE(
        JSON_AGG(
          JSON_BUILD_OBJECT(
            'userId', u.id,
            'fullName', u.full_name,
            'email', u.email,
            'redeemedAt', ir.redeemed_at
          )
          ORDER BY ir.redeemed_at DESC
        ) FILTER (WHERE ir.id IS NOT NULL),
        '[]'::json
      ) AS redemptions
    FROM invite_codes ic
    LEFT JOIN users creator ON creator.id = ic.created_by_user_id
    LEFT JOIN invite_redemptions ir ON ir.invite_code_id = ic.id
    LEFT JOIN users u ON u.id = ir.user_id
    GROUP BY ic.id, creator.email
    ORDER BY ic.created_at DESC
  `);

  return NextResponse.json({
    invites: res.rows.map((r) => ({
      id: r.id,
      code: r.code,
      note: r.note,
      maxUses: r.max_uses,
      usedCount: r.used_count,
      isRevoked: r.is_revoked,
      revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
      createdAt: r.created_at.toISOString(),
      createdByEmail: r.created_by_email,
      redemptions: r.redemptions,
    })),
  });
}

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const json = await req.json().catch(() => null);
  const parsed = CreateInviteSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid invite parameters." },
      { status: 400 }
    );
  }

  const code = parsed.data.code && parsed.data.code.length > 0 ? parsed.data.code : generateInviteCode();
  const maxUses = parsed.data.maxUses;
  const note = parsed.data.note?.trim() || null;
  const ip = await getRequestIp();

  try {
    const res = await query<{
      id: string;
      code: string;
      note: string | null;
      max_uses: number;
      used_count: number;
      is_revoked: boolean;
      created_at: Date;
    }>(
      `INSERT INTO invite_codes (code, note, max_uses, created_by_user_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id, code, note, max_uses, used_count, is_revoked, created_at`,
      [code, note, maxUses, admin.id]
    );

    const row = res.rows[0];

    await recordAuditLog({
      actorUserId: admin.id,
      action: "invite_created",
      targetType: "invite_code",
      targetId: row.id,
      metadata: { code: row.code, maxUses: row.max_uses, note: row.note },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        invite: {
          id: row.id,
          code: row.code,
          note: row.note,
          maxUses: row.max_uses,
          usedCount: row.used_count,
          isRevoked: row.is_revoked,
          createdAt: row.created_at.toISOString(),
          redemptions: [],
        },
      },
      { status: 201 }
    );
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && (err as { code: string }).code === "23505") {
      return NextResponse.json({ error: "That invite code already exists." }, { status: 409 });
    }
    return NextResponse.json({ error: "Failed to create invite code." }, { status: 500 });
  }
}
