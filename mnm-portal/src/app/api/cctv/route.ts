import { NextResponse } from "next/server";
import { requireAuthorizedUser } from "@/lib/auth";
import { getCctvSummary, type CctvSummaryResult } from "@/lib/cctv-helper";

const CACHE_TTL_MS = 10_000;
const summaryCache = new Map<string, { expiresAt: number; data: CctvSummaryResult }>();
const inFlight = new Map<string, Promise<CctvSummaryResult>>();

export async function GET(req: Request) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;

  const { searchParams } = new URL(req.url);
  const dateParam = searchParams.get("date")?.trim() || undefined;
  const force = searchParams.get("refresh") === "1";
  if (dateParam && !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
    return NextResponse.json({ error: "Invalid date filter." }, { status: 400 });
  }

  const cacheKey = dateParam || "__all__";
  const now = Date.now();
  const cached = summaryCache.get(cacheKey);
  if (!force && cached && now < cached.expiresAt) {
    return NextResponse.json(cached.data);
  }

  let pending = inFlight.get(cacheKey);
  if (!pending) {
    pending = getCctvSummary(dateParam)
      .then((data) => {
        summaryCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, data });
        return data;
      })
      .finally(() => {
        inFlight.delete(cacheKey);
      });
    inFlight.set(cacheKey, pending);
  }

  try {
    const data = await pending;
    return NextResponse.json(data);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load CCTV summary." },
      { status: 500 }
    );
  }
}
