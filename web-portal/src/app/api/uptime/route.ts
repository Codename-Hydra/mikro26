import { NextRequest, NextResponse } from "next/server";
import { requireAuthorizedUser } from "@/lib/auth";
import { getRaspiUptimeReport } from "@/lib/raspi-uptime";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;

  const range = req.nextUrl.searchParams.get("range");
  const report = await getRaspiUptimeReport(range);
  return NextResponse.json(report);
}
