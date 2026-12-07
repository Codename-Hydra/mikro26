import { NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/auth";

export const dynamic = "force-dynamic";

const MTX_HLS_BASE = "http://127.0.0.1:8888/cctv";
const ASSET_REGEX = /^[A-Za-z0-9_.-]+$/;

let cachedHlsSession: string | null = null;
let refreshPromise: Promise<string | null> | null = null;

function extractHlsSession(res: Response): string | null {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [];
  for (const header of setCookies) {
    const m = header.match(/(?:^|;\s*)hlsSession=([^;]+)/);
    if (m?.[1]) return m[1];
  }
  const single = res.headers.get("set-cookie");
  if (single) {
    const m = single.match(/hlsSession=([^;]+)/);
    if (m?.[1]) return m[1];
  }
  return null;
}

async function refreshMtxSession(
  extraParams?: URLSearchParams
): Promise<{ sid: string | null; status: number; indexBody?: ArrayBuffer; indexRes?: Response }> {
  const params = new URLSearchParams(extraParams);
  params.set("cookieCheck", "1");
  const res = await fetch(`${MTX_HLS_BASE}/index.m3u8?${params.toString()}`, {
    headers: { Cookie: "cookieCheck=1" },
    redirect: "manual",
    cache: "no-store",
  });
  const sid = extractHlsSession(res);
  if (sid) {
    cachedHlsSession = sid;
  }
  if (res.status === 200) {
    const indexBody = await res.arrayBuffer();
    return { sid: cachedHlsSession, status: res.status, indexBody, indexRes: res };
  }
  return { sid: cachedHlsSession, status: res.status };
}

async function getHlsSession(): Promise<string | null> {
  if (cachedHlsSession) return cachedHlsSession;
  if (!refreshPromise) {
    refreshPromise = refreshMtxSession()
      .then((r) => r.sid)
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
}

export async function GET(
  req: Request,
  context: { params: Promise<{ slug?: string[] }> }
) {
  const authRes = await requireSuperAdmin();
  if (authRes.error) return authRes.error;

  const { slug } = await context.params;
  const parts = slug && slug.length > 0 ? slug : ["index.m3u8"];
  if (parts.length !== 1) {
    return NextResponse.json({ error: "Invalid stream asset path." }, { status: 400 });
  }
  const asset = parts[0];
  if (!ASSET_REGEX.test(asset) || asset.includes("..")) {
    return NextResponse.json({ error: "Invalid stream asset name." }, { status: 400 });
  }

  const reqUrl = new URL(req.url);
  const upstreamParams = new URLSearchParams(reqUrl.searchParams);
  // Strip client-only cache-busters (e.g. mobile ?_r=...) before forwarding to MediaMTX.
  upstreamParams.delete("_r");
  const upstreamQs = upstreamParams.toString();
  const querySuffix = upstreamQs ? `?${upstreamQs}` : "";

  try {
    if (asset === "index.m3u8") {
      const { status, indexBody, indexRes } = await refreshMtxSession(upstreamParams);
      if (indexBody && indexRes) {
        return new NextResponse(indexBody, {
          status: 200,
          headers: {
            "Content-Type":
              indexRes.headers.get("content-type") || "application/vnd.apple.mpegurl",
            "Cache-Control": "no-store",
          },
        });
      }
      return NextResponse.json(
        { error: "Live stream currently offline." },
        { status: status === 404 ? 404 : 502 }
      );
    }

    let sid = await getHlsSession();
    const target = `${MTX_HLS_BASE}/${asset}${querySuffix}`;

    let upstream = await fetch(target, {
      headers: sid ? { Cookie: `cookieCheck=1; hlsSession=${sid}` } : { Cookie: "cookieCheck=1" },
      redirect: "manual",
      cache: "no-store",
    });

    if (upstream.status === 401 || upstream.status === 302) {
      const refreshed = await refreshMtxSession();
      sid = refreshed.sid;
      upstream = await fetch(target, {
        headers: sid ? { Cookie: `cookieCheck=1; hlsSession=${sid}` } : { Cookie: "cookieCheck=1" },
        redirect: "manual",
        cache: "no-store",
      });
    }

    if (!upstream.ok) {
      return NextResponse.json(
        { error: "Live stream currently offline." },
        { status: upstream.status === 404 ? 404 : 502 }
      );
    }

    const defaultCt = asset.endsWith(".m3u8")
      ? "application/vnd.apple.mpegurl"
      : asset.endsWith(".mp4") || asset.endsWith(".m4s")
      ? "video/mp4"
      : "application/octet-stream";

    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("content-type") || defaultCt,
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return NextResponse.json(
      { error: "MediaMTX HLS server unreachable." },
      { status: 502 }
    );
  }
}
