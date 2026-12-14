import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAuthorizedUser } from "@/lib/auth";
import { getCctvServoStatus, moveCctvServo } from "@/lib/cctv-helper";

const ServoSchema = z.object({
  action: z.enum(["left", "right", "center", "set", "patrol_on", "patrol_off"]),
  value: z.number().int().min(0).max(180).optional(),
});

export async function GET() {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;

  try {
    const status = await getCctvServoStatus();
    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Servo controller unreachable." },
      { status: 502 }
    );
  }
}

export async function POST(req: Request) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;
  const user = authRes.user;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const parsed = ServoSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid servo command parameters." },
      { status: 400 }
    );
  }

  try {
    const result = await moveCctvServo(parsed.data.action, parsed.data.value);
    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: user.id,
      action:
        parsed.data.action === "patrol_on"
          ? "cctv_patrol_enabled"
          : parsed.data.action === "patrol_off"
          ? "cctv_patrol_disabled"
          : "cctv_servo_moved",
      targetType: "servo",
      targetId:
        result.backend === "opencr"
          ? `opencr-pin${result.pin ?? result.gpio}`
          : `gpio${result.gpio}`,
      metadata: {
        action: parsed.data.action,
        value: parsed.data.value ?? null,
        angle: result.angle,
        targetAngle: result.targetAngle ?? result.angle,
        moving: Boolean(result.moving),
        patrol: Boolean(result.patrol),
        backend: result.backend ?? null,
      },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to move servo." },
      { status: 502 }
    );
  }
}
