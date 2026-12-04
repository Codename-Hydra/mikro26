import { NextResponse } from "next/server";
import { requireAuthorizedUser } from "@/lib/auth";
import { decryptOvpnContent } from "@/lib/crypto";
import { query } from "@/lib/db";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;
  const user = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid configuration ID." }, { status: 400 });
  }

  const res = await query<{
    id: string;
    user_id: string;
    label: string;
    common_name: string;
    ovpn_content: string;
    status: string;
  }>(
    `SELECT id, user_id, label, common_name, ovpn_content, status
     FROM vpn_configs
     WHERE id = $1
     LIMIT 1`,
    [id]
  );

  const row = res.rows[0];
  if (!row) {
    return NextResponse.json({ error: "VPN configuration not found." }, { status: 404 });
  }

  if (row.user_id !== user.id && user.role !== "admin") {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  if (row.status !== "active") {
    return NextResponse.json(
      { error: "Revoked VPN configurations cannot be downloaded." },
      { status: 400 }
    );
  }

  const ovpn = decryptOvpnContent(row.ovpn_content);
  const safeName = row.label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || row.common_name;

  return new NextResponse(ovpn, {
    status: 200,
    headers: {
      "Content-Type": "application/x-openvpn-profile; charset=utf-8",
      "Content-Disposition": `attachment; filename="${safeName}-${row.common_name}.ovpn"`,
      "Cache-Control": "no-store",
    },
  });
}
