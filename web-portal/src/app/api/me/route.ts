import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { MAX_ACTIVE_VPN_CONFIGS_USER } from "@/lib/config";
import { query } from "@/lib/db";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ user: null }, { status: 401 });
  }

  const countRes = await query<{ active_count: string }>(
    `SELECT COUNT(*)::text AS active_count
     FROM vpn_configs
     WHERE user_id = $1 AND status = 'active'`,
    [user.id]
  );

  return NextResponse.json({
    user,
    quota: {
      activeCount: Number(countRes.rows[0]?.active_count ?? 0),
      maxActive: user.role === "admin" ? null : MAX_ACTIVE_VPN_CONFIGS_USER,
    },
  });
}
