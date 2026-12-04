import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/auth";
import { presignCctvRecording, type CctvPresignResult } from "@/lib/vpn-helper";

export const dynamic = "force-dynamic";

const KEY_REGEX = /^recordings\/[0-9A-Za-z._/-]+\.mp4$/;
const PRESIGN_CACHE_TTL_MS = 180_000;
const presignCache = new Map<string, { expiresAt: number; data: CctvPresignResult }>();
const presignInFlight = new Map<string, Promise<CctvPresignResult>>();

async function getCachedPresign(key: string): Promise<CctvPresignResult> {
  const now = Date.now();
  const cached = presignCache.get(key);
  if (cached && now < cached.expiresAt) {
    return cached.data;
  }

  let pending = presignInFlight.get(key);
  if (!pending) {
    pending = presignCctvRecording(key)
      .then((data) => {
        presignCache.set(key, { expiresAt: Date.now() + PRESIGN_CACHE_TTL_MS, data });
        if (presignCache.size > 100) {
          const oldestKey = presignCache.keys().next().value;
          if (oldestKey) presignCache.delete(oldestKey);
        }
        return data;
      })
      .finally(() => {
        presignInFlight.delete(key);
      });
    presignInFlight.set(key, pending);
  }
  return pending;
}

export async function GET(req: Request) {
  const authRes = await requireSuperAdmin();
  if (authRes.error) return authRes.error;

  const { searchParams } = new URL(req.url);
  const key = searchParams.get("key")?.trim() || "";
  const download = searchParams.get("download") === "1";

  if (!KEY_REGEX.test(key) || key.includes("..")) {
    return NextResponse.json({ error: "Invalid recording key." }, { status: 400 });
  }

  try {
    const presigned = await getCachedPresign(key);
    const rangeHeader = req.headers.get("range");
    const fetchHeaders: Record<string, string> = {};
    if (rangeHeader) {
      fetchHeaders["Range"] = rangeHeader;
    }

    const upstream = await fetch(presigned.url, {
      headers: fetchHeaders,
      cache: "no-store",
    });

    if (!upstream.ok && upstream.status !== 206) {
      if (upstream.status === 403 || upstream.status === 404) {
        presignCache.delete(key);
      }
      return NextResponse.json(
        { error: "Failed to fetch recording from storage." },
        { status: upstream.status === 404 ? 404 : 502 }
      );
    }

    const headers = new Headers();
    headers.set("Content-Type", upstream.headers.get("content-type") || "video/mp4");
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "private, max-age=300");

    const contentLength = upstream.headers.get("content-length");
    if (contentLength) headers.set("Content-Length", contentLength);

    const contentRange = upstream.headers.get("content-range");
    if (contentRange) headers.set("Content-Range", contentRange);

    if (download) {
      const filename = key.split("/").pop() || "recording.mp4";
      headers.set("Content-Disposition", `attachment; filename="${filename}"`);
    }

    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Recording lookup failed." },
      { status: 500 }
    );
  }
}
