import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import {
  type BiometricSession,
  proxyJetsonBiometricJson,
} from "@/lib/biometric";
import { UUID_REGEX } from "@/lib/faces";

export const dynamic = "force-dynamic";

const ActionSchema = z.object({
  action: z.literal("stop"),
});

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid biometric session ID." }, { status: 400 });
  }

  const res = await proxyJetsonBiometricJson<{
    ok: boolean;
    session: BiometricSession;
  }>("GET", `/biometric/${id}`);

  if (!res.data) {
    return NextResponse.json(
      { error: res.error || "Biometric session unavailable." },
      { status: res.status }
    );
  }

  return NextResponse.json({ ok: true, session: res.data.session });
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid biometric session ID." }, { status: 400 });
  }

  const json = await req.json().catch(() => null);
  const parsed = ActionSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid action." }, { status: 400 });
  }

  const res = await proxyJetsonBiometricJson<{
    ok: boolean;
    session: BiometricSession;
  }>("POST", `/biometric/${id}/stop`, {});

  if (!res.data) {
    return NextResponse.json(
      { error: res.error || "Could not stop biometric capture." },
      { status: res.status }
    );
  }

  return NextResponse.json({ ok: true, session: res.data.session });
}

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid biometric session ID." }, { status: 400 });
  }

  const res = await proxyJetsonBiometricJson<{ ok: boolean; discarded: boolean }>(
    "DELETE",
    `/biometric/${id}`
  );

  if (!res.data) {
    return NextResponse.json(
      { error: res.error || "Could not discard biometric capture." },
      { status: res.status }
    );
  }

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "biometric_capture_discarded",
    targetType: "biometric_capture",
    targetId: id,
    metadata: { discarded: true },
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true, discarded: true });
}
