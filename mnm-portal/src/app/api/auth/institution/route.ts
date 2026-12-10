import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getRequestIp,
  INST_GATE_COOKIE_NAME,
  isSecureRequest,
  recordAuditLog,
} from "@/lib/auth";
import { getAllowedInstitutionDomain } from "@/lib/config";
import { createInstitutionGateToken } from "@/lib/crypto";

const BodySchema = z.object({
  domain: z.string().min(1).max(255),
});

function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^@/, "")
    .split("/")[0]
    .split(":")[0]
    .trim();
}

export async function POST(req: Request) {
  try {
    const json = await req.json().catch(() => null);
    const parsed = BodySchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Please enter a valid institution domain." },
        { status: 400 }
      );
    }

    const submitted = normalizeDomain(parsed.data.domain);
    const allowed = getAllowedInstitutionDomain();

    if (!submitted || submitted !== allowed) {
      const ip = await getRequestIp();
      await recordAuditLog({
        action: "institution_domain_rejected",
        targetType: "domain",
        targetId: submitted || "empty",
        ipAddress: ip,
      }).catch(() => undefined);

      return NextResponse.json(
        { error: `Only @${allowed} accounts are permitted for this portal.` },
        { status: 403 }
      );
    }

    const token = createInstitutionGateToken(submitted);
    const res = NextResponse.json({ ok: true, hd: submitted });
    res.cookies.set(INST_GATE_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureRequest(req),
      path: "/",
      maxAge: 600,
    });
    return res;
  } catch (err) {
    console.error("Institution check error:", err);
    return NextResponse.json({ error: "Unable to verify domain." }, { status: 500 });
  }
}
