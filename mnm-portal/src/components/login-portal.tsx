"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Badge,
  Banner,
  Button,
  Dialog,
  Input,
  LayerCard,
  Surface,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  BuildingsIcon,
  CheckCircleIcon,
  CpuIcon,
  MoonIcon,
  PulseIcon,
  ShieldCheckIcon,
  SunIcon,
  VideoCameraIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import {
  getRedirectResult,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from "firebase/auth";
import {
  createInstitutionGoogleProvider,
  getFirebaseAuth,
} from "@/lib/firebase-client";
import { useThemeMode } from "./providers";

export function LoginPortal() {
  const router = useRouter();
  const toast = useKumoToastManager();
  const { mode, toggleMode } = useThemeMode();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [domain, setDomain] = useState("");
  const [domainError, setDomainError] = useState<string | null>(null);
  const [verifiedHd, setVerifiedHd] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);

  const exchangeFirebaseToken = useCallback(
    async (idToken: string) => {
      const res = await fetch("/api/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        user?: { role: string };
      };

      if (!res.ok || !data.user) {
        await signOut(getFirebaseAuth()).catch(() => undefined);
        throw new Error(data.error || "Unable to complete institutional authentication.");
      }

      toast.add({
        title: "Signed in",
        description: "Institutional whitelist access verified.",
        variant: "success",
      });

      router.replace("/dashboard");
      router.refresh();
    },
    [router, toast]
  );

  useEffect(() => {
    let active = true;
    const auth = getFirebaseAuth();
    getRedirectResult(auth)
      .then(async (cred) => {
        if (!active || !cred) return;
        setLoading(true);
        const idToken = await cred.user.getIdToken();
        await exchangeFirebaseToken(idToken);
      })
      .catch((err) => {
        if (!active) return;
        setAuthError(err instanceof Error ? err.message : "Authentication failed.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [exchangeFirebaseToken]);

  const startGoogleSignIn = async (hd: string, forceRedirect = false) => {
    setAuthError(null);
    setPopupBlocked(false);
    setLoading(true);
    try {
      const auth = getFirebaseAuth();
      const provider = createInstitutionGoogleProvider(hd);

      if (forceRedirect) {
        await signInWithRedirect(auth, provider);
        return;
      }

      const cred = await signInWithPopup(auth, provider);
      const idToken = await cred.user.getIdToken();
      await exchangeFirebaseToken(idToken);
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code: string }).code)
          : "";
      if (code === "auth/popup-blocked") {
        setPopupBlocked(true);
        setAuthError(
          "Your browser blocked the sign-in window. Use one of the options below to continue."
        );
      } else if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        setAuthError("Sign-in window was closed before completion.");
      } else {
        setAuthError(err instanceof Error ? err.message : "Failed to sign in with Google.");
      }
      setLoading(false);
    }
  };

  const handleDomainSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setDomainError(null);
    setAuthError(null);
    setPopupBlocked(false);

    const trimmed = domain.trim();
    if (!trimmed) {
      setDomainError("Please enter your institution domain.");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch("/api/auth/institution", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        hd?: string;
        error?: string;
      };

      if (!res.ok || !data.ok || !data.hd) {
        setDomainError(data.error || "Unable to verify institution domain.");
        setLoading(false);
        return;
      }

      setVerifiedHd(data.hd);
      await startGoogleSignIn(data.hd, false);
    } catch {
      setDomainError("Network error while verifying institution domain.");
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-kumo-canvas text-kumo-default flex flex-col">
      <header className="border-b border-kumo-hairline bg-kumo-base">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-lg bg-kumo-brand text-white shadow-xs">
              <CpuIcon size={18} weight="bold" />
            </div>
            <div>
              <p className="text-sm font-semibold text-kumo-strong leading-tight">
                MnM Project Portal
              </p>
              <p className="text-[11px] text-kumo-subtle leading-tight">
                Microcontroller &amp; Microprocessor
              </p>
            </div>
          </div>

          <Button
            variant="ghost"
            size="sm"
            shape="square"
            aria-label={mode === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            onClick={toggleMode}
            icon={mode === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
          />
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col items-center justify-center px-4 py-12 sm:px-6">
        <div className="w-full max-w-lg space-y-6">
          {authError && !dialogOpen && (
            <Banner
              variant="error"
              icon={<WarningCircleIcon weight="fill" />}
              title="Authentication Error"
              description={authError}
            />
          )}

          <LayerCard className="overflow-hidden">
            <LayerCard.Secondary className="flex items-center justify-between gap-2 px-6 py-4">
              <div className="flex items-center gap-2">
                <Badge variant="info">OpenCR Telemetry</Badge>
                <Badge variant="outline">Whitelist Only</Badge>
              </div>
              <span className="text-xs font-mono text-kumo-subtle">student.ub.ac.id</span>
            </LayerCard.Secondary>

            <LayerCard.Primary className="p-6 sm:p-8 space-y-6">
              <div className="space-y-2.5">
                <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">
                  Microcontroller &amp; Microprocessor Project
                </h1>
                <p className="text-sm leading-relaxed text-kumo-subtle">
                  Monitor live room CCTV feeds, archived footage, pan servo control, and real-time
                  temperature, humidity, light intensity, and PIR motion telemetry.
                </p>
              </div>

              <div className="pt-1">
                <Button
                  variant="primary"
                  size="lg"
                  className="w-full justify-center"
                  icon={<BuildingsIcon size={18} weight="bold" />}
                  loading={loading && !dialogOpen}
                  onClick={() => {
                    setDomainError(null);
                    setAuthError(null);
                    setPopupBlocked(false);
                    setVerifiedHd(null);
                    setDialogOpen(true);
                  }}
                >
                  Login with Your Institution
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-3 border-t border-kumo-hairline pt-5 sm:grid-cols-3">
                <Surface className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-3">
                  <div className="flex items-center gap-2 text-xs font-medium text-kumo-strong">
                    <ShieldCheckIcon size={15} className="text-kumo-brand" />
                    1. Whitelist SSO
                  </div>
                  <p className="mt-1 text-xs text-kumo-subtle">
                    Authorized @student.ub.ac.id accounts
                  </p>
                </Surface>
                <Surface className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-3">
                  <div className="flex items-center gap-2 text-xs font-medium text-kumo-strong">
                    <VideoCameraIcon size={15} className="text-kumo-brand" />
                    2. CCTV &amp; Pan
                  </div>
                  <p className="mt-1 text-xs text-kumo-subtle">
                    Live feed, B2 archives &amp; servo control
                  </p>
                </Surface>
                <Surface className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-3">
                  <div className="flex items-center gap-2 text-xs font-medium text-kumo-strong">
                    <PulseIcon size={15} className="text-kumo-brand" />
                    3. Env Telemetry
                  </div>
                  <p className="mt-1 text-xs text-kumo-subtle">
                    DHT11, LDR light &amp; PIR motion logs
                  </p>
                </Surface>
              </div>
            </LayerCard.Primary>
          </LayerCard>
        </div>
      </main>

      <Dialog.Root open={dialogOpen} onOpenChange={setDialogOpen}>
        <Dialog size="base" className="p-6 sm:p-7">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Dialog.Title className="text-lg font-semibold text-kumo-strong">
                Institution Sign-In
              </Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                Enter your institution domain to continue with authorized Google authentication.
              </Dialog.Description>
            </div>
            <Dialog.Close
              aria-label="Close"
              render={(props) => (
                <Button
                  {...props}
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={<XIcon size={16} />}
                  aria-label="Close"
                />
              )}
            />
          </div>

          <form onSubmit={handleDomainSubmit} className="space-y-4">
            <Input
              label="Institution Domain"
              placeholder="e.g. student.ub.ac.id"
              value={domain}
              onChange={(e) => {
                setDomain(e.target.value);
                if (domainError) setDomainError(null);
              }}
              error={domainError || undefined}
              variant={domainError ? "error" : "default"}
              disabled={loading}
              autoFocus
              description="Only whitelisted @student.ub.ac.id accounts can access the dashboard."
            />

            {verifiedHd && (
              <Banner
                icon={<CheckCircleIcon weight="fill" />}
                title="Institution verified"
                description="Continue signing in using your authorized Google account."
              />
            )}

            {authError && (
              <Banner
                variant="error"
                icon={<WarningCircleIcon weight="fill" />}
                title="Sign-in issue"
                description={authError}
              />
            )}

            {popupBlocked && verifiedHd ? (
              <div className="flex flex-col gap-2 pt-1">
                <Button
                  type="button"
                  variant="primary"
                  className="w-full justify-center"
                  loading={loading}
                  onClick={() => startGoogleSignIn(verifiedHd, false)}
                >
                  Open Google Sign-In
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  className="w-full justify-center"
                  loading={loading}
                  onClick={() => startGoogleSignIn(verifiedHd, true)}
                >
                  Redirect to Google Login
                </Button>
              </div>
            ) : (
              <div className="flex items-center justify-end gap-2 pt-2">
                <Dialog.Close
                  render={(props) => (
                    <Button {...props} type="button" variant="secondary" disabled={loading}>
                      Cancel
                    </Button>
                  )}
                />
                <Button type="submit" variant="primary" loading={loading}>
                  Continue
                </Button>
              </div>
            )}
          </form>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}
