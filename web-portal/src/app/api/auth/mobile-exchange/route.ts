import { NextResponse } from "next/server";
import { z } from "zod";
import { findUserById, getRequestIp, isSuperAdmin, recordAuditLog } from "@/lib/auth";
import { createSessionToken, verifyMobileAuthCodeToken } from "@/lib/crypto";

export const dynamic = "force-dynamic";

const BodySchema = z.object({
  code: z.string().min(10).max(2048),
  nonce: z.string().min(12).max(128),
});

export async function POST(req: Request) {
  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Missing mobile exchange parameters." }, { status: 400 });
  }

  const payload = verifyMobileAuthCodeToken(parsed.data.code);
  if (!payload || payload.nonce !== parsed.data.nonce) {
    return NextResponse.json({ error: "Invalid or expired login handoff code." }, { status: 401 });
  }

  const user = await findUserById(payload.uid);
  if (!user || user.status === "banned" || !isSuperAdmin(user)) {
    return NextResponse.json({ error: "Superadmin privileges required." }, { status: 403 });
  }

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: user.id,
    action: "login_success",
    targetType: "user",
    targetId: user.id,
    metadata: { email: user.email, method: "mobile_handoff" },
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({
    token: createSessionToken(user.id),
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
    },
  });
}
