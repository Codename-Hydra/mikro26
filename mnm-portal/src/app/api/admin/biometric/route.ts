import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import {
  type BiometricSession,
  proxyJetsonBiometricJson,
} from "@/lib/biometric";
import { getJetsonInferStatus } from "@/lib/face-infer";

export const dynamic = "force-dynamic";

const StartSchema = z.object({
  targetScore: z.number().finite().min(50).max(95).optional(),
  maxDurationSec: z.number().finite().min(5).max(60).optional(),
  settleSec: z.number().finite().min(1).max(8).optional(),
});

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const status = await getJetsonInferStatus();
  if (!status.available) {
    return NextResponse.json({
      jetsonOnline: false,
      detectorProvider: null,
      session: null,
    });
  }

  const res = await proxyJetsonBiometricJson<{
    ok: boolean;
    session: BiometricSession | null;
  }>("GET", "/biometric/current");

  if (!res.data) {
    return NextResponse.json({
      jetsonOnline: false,
      detectorProvider: status.detectorProvider,
      session: null,
      error: res.error,
    });
  }

  return NextResponse.json({
    jetsonOnline: true,
    detectorProvider: status.detectorProvider,
    session: res.data.session ?? null,
  });
}

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const json = await req.json().catch(() => ({}));
  const parsed = StartSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid biometric capture parameters." },
      { status: 400 }
    );
  }

  const res = await proxyJetsonBiometricJson<{
    ok: boolean;
    session: BiometricSession;
  }>("POST", "/biometric/start", parsed.data);

  if (!res.data) {
    return NextResponse.json(
      { error: res.error || "Failed to start biometric capture on Jetson." },
      { status: res.status }
    );
  }

  const ip = await getRequestIp();
  await recordAuditLog({
    actorUserId: admin.id,
    action: "biometric_capture_started",
    targetType: "biometric_capture",
    targetId: res.data.session.id,
    metadata: {
      targetScore: res.data.session.targetScore,
      maxDurationSec: res.data.session.maxDurationSec,
      settleSec: res.data.session.settleSec,
    },
    ipAddress: ip,
  }).catch(() => undefined);

  return NextResponse.json({ ok: true, session: res.data.session });
}
