import { NextResponse } from "next/server";
import { requireAuthorizedUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { readFaceThumbnail, UUID_REGEX } from "@/lib/faces";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;
  const user = authRes.user;

  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: "Invalid sample ID." }, { status: 400 });
  }

  const res = await query<{
    status: "active" | "removed" | "false_positive";
    image_path: string;
  }>(
    `SELECT status, image_path
     FROM face_samples
     WHERE id = $1
     LIMIT 1`,
    [id]
  );

  const row = res.rows[0];
  if (!row) {
    return NextResponse.json({ error: "Sample not found." }, { status: 404 });
  }

  if (row.status !== "active" && user.role !== "admin") {
    return NextResponse.json({ error: "Sample not available." }, { status: 404 });
  }

  try {
    const imgBuf = await readFaceThumbnail(row.image_path);
    return new NextResponse(new Uint8Array(imgBuf), {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json({ error: "Thumbnail file missing." }, { status: 404 });
  }
}
