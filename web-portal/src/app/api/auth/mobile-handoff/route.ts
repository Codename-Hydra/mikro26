import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser, isSuperAdmin, requireSuperAdmin } from "@/lib/auth";
import { createMobileAuthCodeToken } from "@/lib/crypto";

export const dynamic = "force-dynamic";

const ALLOWED_REDIRECT_PREFIXES = [
  "mikro26cctv://",
  "exp://",
  "exps://",
  "http://localhost",
  "http://127.0.0.1",
];

const BodySchema = z.object({
  redirectUri: z.string().min(6).max(512),
  nonce: z.string().min(12).max(128),
});

function isAllowedRedirectUri(uri: string): boolean {
  return ALLOWED_REDIRECT_PREFIXES.some((prefix) => uri.startsWith(prefix));
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({
      authenticated: false,
      isSuperAdmin: false,
    });
  }
  return NextResponse.json({
    authenticated: true,
    isSuperAdmin: isSuperAdmin(user),
    email: user.email,
  });
}

export async function POST(req: Request) {
  const authRes = await requireSuperAdmin();
  if (authRes.error) return authRes.error;

  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success || !isAllowedRedirectUri(parsed.data.redirectUri)) {
    return NextResponse.json({ error: "Invalid mobile redirect parameters." }, { status: 400 });
  }

  const code = createMobileAuthCodeToken({
    jti: crypto.randomUUID(),
    uid: authRes.user.id,
    nonce: parsed.data.nonce,
  });

  const sep = parsed.data.redirectUri.includes("?") ? "&" : "?";
  const redirectUrl = `${parsed.data.redirectUri}${sep}code=${encodeURIComponent(code)}&nonce=${encodeURIComponent(parsed.data.nonce)}`;
  return NextResponse.json({ redirectUrl });
}
