import { NextResponse } from "next/server";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { fetchJetsonBiometricImage } from "@/lib/biometric";
import { UUID_REGEX } from "@/lib/faces";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid biometric session ID." }, { status: 400 });
  }

  const { searchParams } = new URL(req.url);
  const variantRaw = searchParams.get("variant");
  const variant: "portrait" | "full" = variantRaw === "full" ? "full" : "portrait";
  const downloadParam = searchParams.get("download");
  const isDownload = downloadParam === "1" || downloadParam === "true";

  const res = await fetchJetsonBiometricImage(id, variant);
  if (!res.bytes) {
    return NextResponse.json(
      { error: res.error || "Biometric image unavailable." },
      { status: res.status }
    );
  }

  if (isDownload) {
    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: admin.id,
      action: "biometric_capture_downloaded",
      targetType: "biometric_capture",
      targetId: id,
      metadata: { variant, bytes: res.bytes.length },
      ipAddress: ip,
    }).catch(() => undefined);
  }

  const headers: Record<string, string> = {
    "Content-Type": "image/jpeg",
    "Cache-Control": "no-store, max-age=0",
  };
  if (isDownload) {
    headers["Content-Disposition"] = `attachment; filename="biometric-${variant}-${id.slice(
      0,
      8
    )}.jpg"`;
  }

  return new NextResponse(new Uint8Array(res.bytes), {
    status: 200,
    headers,
  });
}
