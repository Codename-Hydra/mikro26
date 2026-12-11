import { NextResponse } from "next/server";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import {
  type BiometricEmbeddingPayload,
  proxyJetsonBiometricJson,
} from "@/lib/biometric";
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
  const downloadParam = searchParams.get("download");
  const copyParam = searchParams.get("copy");
  const isDownload = downloadParam === "1" || downloadParam === "true";
  const isCopy = copyParam === "1" || copyParam === "true";

  const res = await proxyJetsonBiometricJson<BiometricEmbeddingPayload>(
    "GET",
    `/biometric/${id}/embedding`
  );
  if (!res.data) {
    return NextResponse.json(
      { error: res.error || "Biometric embedding unavailable." },
      { status: res.status }
    );
  }

  if (isDownload || isCopy) {
    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: admin.id,
      action: "biometric_embedding_exported",
      targetType: "biometric_capture",
      targetId: id,
      metadata: {
        mode: isDownload ? "download" : "copy",
        dimensions: res.data.dimensions,
      },
      ipAddress: ip,
    }).catch(() => undefined);
  }

  const exportObj = {
    format: res.data.format,
    model: res.data.model,
    detector: res.data.detector,
    dimensions: res.data.dimensions,
    normalized: res.data.normalized,
    sessionId: res.data.sessionId,
    capturedAt: res.data.capturedAt,
    expiresAt: res.data.expiresAt,
    biometricScore: res.data.biometricScore,
    grade: res.data.grade,
    embedding: res.data.embedding,
  };

  if (isDownload) {
    return new NextResponse(JSON.stringify(exportObj, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, max-age=0",
        "Content-Disposition": `attachment; filename="biometric-embedding-${id.slice(
          0,
          8
        )}.json"`,
      },
    });
  }

  return NextResponse.json(exportObj, {
    status: 200,
    headers: {
      "Cache-Control": "no-store, max-age=0",
    },
  });
}
