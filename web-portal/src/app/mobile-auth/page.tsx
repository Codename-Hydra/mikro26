"use client";

import React, { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { getRedirectResult, signInWithPopup, signInWithRedirect, signOut } from "firebase/auth";
import { createInstitutionGoogleProvider, getFirebaseAuth } from "@/lib/firebase-client";

const ALLOWED_DOMAIN = "student.ub.ac.id";

function MobileAuthInner() {
  const searchParams = useSearchParams();
  const redirectUri = searchParams.get("redirect") || "";
  const nonce = searchParams.get("nonce") || "";

  const [status, setStatus] = useState("Checking existing session...");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);

  const completeHandoff = useCallback(async (): Promise<boolean> => {
    if (!redirectUri || !nonce) {
      setError("Missing redirect URI or nonce from mobile app.");
      return false;
    }
    const res = await fetch("/api/auth/mobile-handoff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirectUri, nonce }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      redirectUrl?: string;
      error?: string;
    };
    if (!res.ok || !json.redirectUrl) {
      if (res.status === 403) {
        setError("Signed-in account is not authorized as CCTV superadmin.");
      } else if (json.error && res.status !== 401) {
        setError(json.error);
      }
      return false;
    }
    setStatus("Returning to Mikro26 CCTV app...");
    window.location.replace(json.redirectUrl);
    return true;
  }, [redirectUri, nonce]);

  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const auth = getFirebaseAuth();
        const redir = await getRedirectResult(auth).catch(() => null);
        if (redir && active) {
          setStatus("Verifying institutional Google account...");
          const idToken = await redir.user.getIdToken();
          const sRes = await fetch("/api/auth/session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idToken }),
          });
          if (!sRes.ok) {
            await signOut(auth).catch(() => undefined);
            const sErr = (await sRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(sErr.error || "Session creation failed.");
          }
        }

        if (!active) return;
        const probe = await fetch("/api/auth/mobile-handoff", { cache: "no-store" });
        const pJson = (await probe.json().catch(() => ({}))) as {
          authenticated?: boolean;
          isSuperAdmin?: boolean;
        };
        if (pJson.authenticated && pJson.isSuperAdmin) {
          if (await completeHandoff()) return;
        }

        // Try OpenVPN auto-login if opened from inside the tunnel
        const vpnRes = await fetch("/api/auth/vpn-auto", { method: "POST", cache: "no-store" });
        const vpnJson = (await vpnRes.json().catch(() => ({}))) as { authenticated?: boolean };
        if (vpnRes.ok && vpnJson.authenticated && active) {
          if (await completeHandoff()) return;
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : "Authentication failed.");
        }
      } finally {
        if (active) {
          setBusy(false);
          setStatus("Sign in with your authorized @student.ub.ac.id account.");
        }
      }
    }
    void init();
    return () => {
      active = false;
    };
  }, [completeHandoff]);

  async function handleGoogleLogin() {
    setBusy(true);
    setError(null);
    setStatus("Opening Google Sign-In...");
    const auth = getFirebaseAuth();
    const provider = createInstitutionGoogleProvider(ALLOWED_DOMAIN);
    try {
      const cred = await signInWithPopup(auth, provider);
      setStatus("Verifying account...");
      const idToken = await cred.user.getIdToken();
      const res = await fetch("/api/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken }),
      });
      if (!res.ok) {
        await signOut(auth).catch(() => undefined);
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error || "Account verification failed.");
      }
      await completeHandoff();
    } catch (err) {
      const code = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
        await signInWithRedirect(auth, provider);
        return;
      }
      setError(err instanceof Error ? err.message : "Google Sign-In failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center p-6">
      <div className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-900 p-6 space-y-5 shadow-xl">
        <div className="space-y-1">
          <div className="text-xs font-semibold uppercase tracking-wider text-sky-400">
            Mikro26 CCTV App
          </div>
          <h1 className="text-xl font-bold">Mobile Authentication</h1>
          <p className="text-sm text-zinc-400">{status}</p>
        </div>

        {error && (
          <div className="rounded-lg border border-red-800/70 bg-red-950/60 px-3 py-2 text-xs text-red-200">
            {error}
          </div>
        )}

        <button
          type="button"
          disabled={busy || !redirectUri || !nonce}
          onClick={() => void handleGoogleLogin()}
          className="w-full rounded-xl bg-sky-500 hover:bg-sky-400 disabled:opacity-50 px-4 py-3 text-sm font-semibold text-zinc-950 transition cursor-pointer"
        >
          {busy ? "Please wait..." : "Continue with Google (@student.ub.ac.id)"}
        </button>
      </div>
    </div>
  );
}

export default function MobileAuthPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-zinc-950 text-zinc-300 flex items-center justify-center p-6 text-sm">
          Loading mobile sign-in...
        </div>
      }
    >
      <MobileAuthInner />
    </Suspense>
  );
}
