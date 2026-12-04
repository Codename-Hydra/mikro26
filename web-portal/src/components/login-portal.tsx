"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Badge,
  Banner,
  Button,
  Dialog,
  Input,
  LayerCard,
  Surface,
  Text,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  BuildingsIcon,
  CheckCircleIcon,
  GlobeHemisphereWestIcon,
  LockKeyIcon,
  MoonIcon,
  ShieldCheckIcon,
  SignOutIcon,
  SunIcon,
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

interface LoginPortalProps {
  bannedNotice?: {
    email: string;
    fullName: string;
    reason: string | null;
  } | null;
  vpnAutoMethod?: "direct_tun0" | "bridge_tun0" | null;
  vpnErrorParam?: string | null;
}

function mapVpnErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  switch (code) {
    case "banned":
      return "Your VPN portal account has been suspended by an administrator.";
    case "revoked_config":
      return "Your active VPN configuration has been revoked. Sign in below to manage your configs.";
    case "unregistered_cert":
      return "This VPN certificate is not linked to a registered portal account.";
    case "ambiguous_tunnel":
    case "identity_mismatch":
      return "VPN tunnel identity verification failed due to a conflict. Please sign in manually.";
    case "replay":
    case "invalid_challenge":
      return "VPN auto-login verification expired. Refresh or sign in below.";
    default:
      return null;
  }
}

export function LoginPortal({
  bannedNotice,
  vpnAutoMethod = null,
  vpnErrorParam = null,
}: LoginPortalProps) {
  const router = useRouter();
  const toast = useKumoToastManager();
  const { mode, toggleMode } = useThemeMode();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [domain, setDomain] = useState("");
  const [domainError, setDomainError] = useState<string | null>(null);
  const [verifiedHd, setVerifiedHd] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(() =>
    mapVpnErrorMessage(vpnErrorParam)
  );
  const [loading, setLoading] = useState(false);
  const [vpnProbing, setVpnProbing] = useState(
    Boolean(!bannedNotice && !vpnErrorParam && vpnAutoMethod)
  );
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [signingOutBanned, setSigningOutBanned] = useState(false);
  const autoLoginStartedRef = useRef(false);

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
        reason?: string | null;
        user?: { status: string };
      };

      if (!res.ok || !data.user) {
        await signOut(getFirebaseAuth()).catch(() => undefined);
        if (data.code === "BANNED") {
          throw new Error(
            data.reason
              ? `Account suspended: ${data.reason}`
              : "Your account has been suspended by an administrator."
          );
        }
        throw new Error(data.error || "Unable to complete institutional authentication.");
      }

      toast.add({
        title: "Signed in",
        description: "Institutional identity verified.",
        variant: "success",
      });

      const target = data.user.status === "authorized" ? "/dashboard" : "/activate";
      router.replace(target);
      router.refresh();
    },
    [router, toast]
  );

  // Clean any vpn_error query parameter so refreshing retries cleanly
  useEffect(() => {
    if (vpnErrorParam) {
      window.history.replaceState({}, "", "/");
    }
  }, [vpnErrorParam]);

  // Automatic login when the user's VPN tunnel is active
  useEffect(() => {
    if (bannedNotice || vpnErrorParam || !vpnAutoMethod || autoLoginStartedRef.current) {
      return;
    }
    autoLoginStartedRef.current = true;

    let active = true;
    let stopTimer: number | undefined;

    const clearTimer = () => {
      if (stopTimer !== undefined) {
        window.clearTimeout(stopTimer);
        stopTimer = undefined;
      }
    };

    const runAutoLogin = async () => {
      setVpnProbing(true);
      try {
        if (vpnAutoMethod === "direct_tun0") {
          const res = await fetch("/api/auth/vpn-auto", {
            method: "POST",
            cache: "no-store",
          });
          const data = (await res.json().catch(() => ({}))) as {
            authenticated?: boolean;
            code?: string;
            error?: string;
            user?: { status: string };
          };

          if (!active) return;

          if (res.ok && data.authenticated && data.user) {
            toast.add({
              title: "Auto-signed in via VPN",
              description: "Identity verified from your active VPN tunnel.",
              variant: "success",
            });
            const target = data.user.status === "authorized" ? "/dashboard" : "/activate";
            router.replace(target);
            router.refresh();
            return;
          }

          if (data.code === "BANNED") {
            router.refresh();
            return;
          }
        } else if (vpnAutoMethod === "bridge_tun0") {
          const res = await fetch("/api/auth/vpn-challenge", {
            method: "POST",
            cache: "no-store",
          });
          const data = (await res.json().catch(() => ({}))) as {
            bridgeUrl?: string;
          };

          if (!active || !data.bridgeUrl) {
            if (active) setVpnProbing(false);
            return;
          }

          window.addEventListener("pagehide", clearTimer, { once: true });
          stopTimer = window.setTimeout(() => {
            try {
              window.stop();
            } catch {
              // Ignore abort errors
            }
            if (active) setVpnProbing(false);
          }, 2500);

          window.location.assign(data.bridgeUrl);
          return;
        }
      } catch {
        // Fall through to standard institutional login UI
      }
      if (active) setVpnProbing(false);
    };

    runAutoLogin();

    return () => {
      active = false;
      clearTimer();
      window.removeEventListener("pagehide", clearTimer);
    };
  }, [bannedNotice, vpnErrorParam, vpnAutoMethod, router, toast]);

  // Handle Google OAuth redirect return if redirect fallback was used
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
        const msg = err instanceof Error ? err.message : "Authentication failed.";
        setAuthError(msg);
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

  const handleClearBannedSession = async () => {
    setSigningOutBanned(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      await signOut(getFirebaseAuth()).catch(() => undefined);
    } finally {
      router.refresh();
      setSigningOutBanned(false);
    }
  };

  return (
    <div className="min-h-screen bg-kumo-canvas text-kumo-default flex flex-col">
      <header className="border-b border-kumo-hairline bg-kumo-base">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-lg bg-kumo-brand text-white shadow-xs">
              <ShieldCheckIcon size={18} weight="bold" />
            </div>
            <div>
              <p className="text-sm font-semibold text-kumo-strong leading-tight">
                Campus VPN
              </p>
              <p className="text-[11px] text-kumo-subtle leading-tight">
                Institutional Access Portal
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
          {bannedNotice && (
            <Banner
              variant="error"
              icon={<WarningCircleIcon weight="fill" />}
              title={`Access Suspended (${bannedNotice.email})`}
              description={
                bannedNotice.reason ||
                "Your VPN portal account has been suspended by an administrator."
              }
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  loading={signingOutBanned}
                  onClick={handleClearBannedSession}
                  icon={<SignOutIcon size={14} />}
                >
                  Sign Out
                </Button>
              }
            />
          )}

          {vpnProbing && !bannedNotice && (
            <Banner
              variant="default"
              icon={<ShieldCheckIcon weight="fill" />}
              title={
                vpnAutoMethod === "direct_tun0"
                  ? "Active VPN Detected"
                  : "Checking VPN Tunnel"
              }
              description={
                vpnAutoMethod === "direct_tun0"
                  ? "Verifying your VPN tunnel identity and signing you in automatically..."
                  : "Checking whether this browser is routed through an active VPN tunnel..."
              }
            />
          )}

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
                <Badge variant="info">OpenVPN Gateway</Badge>
                <Badge variant="outline">Invite-Only</Badge>
              </div>
              <span className="text-xs font-mono text-kumo-subtle">AES-256-GCM</span>
            </LayerCard.Secondary>

            <LayerCard.Primary className="p-6 sm:p-8 space-y-6">
              <div className="space-y-2.5">
                <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">
                  Secure Institutional VPN Access
                </h1>
                <p className="text-sm leading-relaxed text-kumo-subtle">
                  Verify your academic institution and redeem an invitation code to
                  provision personal OpenVPN device certificates.
                </p>
              </div>

              <div className="pt-1">
                <Button
                  variant="primary"
                  size="lg"
                  className="w-full justify-center"
                  icon={<BuildingsIcon size={18} weight="bold" />}
                  loading={(loading && !dialogOpen) || vpnProbing}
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
                    <BuildingsIcon size={15} className="text-kumo-brand" />
                    1. Institution SSO
                  </div>
                  <p className="mt-1 text-xs text-kumo-subtle">
                    Domain-verified academic Google login
                  </p>
                </Surface>
                <Surface className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-3">
                  <div className="flex items-center gap-2 text-xs font-medium text-kumo-strong">
                    <LockKeyIcon size={15} className="text-kumo-brand" />
                    2. Invite Code
                  </div>
                  <p className="mt-1 text-xs text-kumo-subtle">
                    One-time activation for lifetime access
                  </p>
                </Surface>
                <Surface className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-3">
                  <div className="flex items-center gap-2 text-xs font-medium text-kumo-strong">
                    <GlobeHemisphereWestIcon size={15} className="text-kumo-brand" />
                    3. VPN Profiles
                  </div>
                  <p className="mt-1 text-xs text-kumo-subtle">
                    Generate &amp; revoke up to 2 device configs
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
                Enter your institution domain to continue to Google authentication.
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
              placeholder="e.g. university.edu"
              value={domain}
              onChange={(e) => {
                setDomain(e.target.value);
                if (domainError) setDomainError(null);
              }}
              error={domainError || undefined}
              variant={domainError ? "error" : "default"}
              disabled={loading}
              autoFocus
              description="Enter only the domain name associated with your academic email."
            />

            {verifiedHd && (
              <Banner
                icon={<CheckCircleIcon weight="fill" />}
                title="Institution verified"
                description="Continue signing in using your institutional Google account."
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
