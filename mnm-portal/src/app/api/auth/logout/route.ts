import { NextResponse } from "next/server";
import {
  INST_GATE_COOKIE_NAME,
  isSecureRequest,
  SESSION_COOKIE_NAME,
} from "@/lib/auth";

export async function POST(req: Request) {
  const res = NextResponse.json({ ok: true });
  const secure = isSecureRequest(req);
  for (const name of [SESSION_COOKIE_NAME, INST_GATE_COOKIE_NAME]) {
    res.cookies.set(name, "", {
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/",
      maxAge: 0,
    });
  }
  return res;
}
