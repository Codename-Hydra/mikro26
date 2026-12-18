"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Badge, Button, cn, useKumoToastManager } from "@cloudflare/kumo";
import {
  MoonIcon,
  PulseIcon,
  ShieldCheckIcon,
  SignOutIcon,
  SunIcon,
  UserCircleIcon,
  WrenchIcon,
  KeyIcon,
} from "@phosphor-icons/react";
import type { AuthUser } from "@/lib/auth";
import { getFirebaseAuth } from "@/lib/firebase-client";
import { signOut } from "firebase/auth";
import { useThemeMode } from "./providers";

export function PortalShell({
  user,
  children,
}: {
  user: AuthUser;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const { mode, toggleMode } = useThemeMode();
  const toast = useKumoToastManager();
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("vpn_autologin") === "1") {
      toast.add({
        title: "Auto-signed in via VPN",
        description: "Identity verified from your active VPN tunnel.",
        variant: "success",
      });
      params.delete("vpn_autologin");
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}`;
      window.history.replaceState({}, "", nextUrl);
    }
  }, [toast]);

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      await signOut(getFirebaseAuth()).catch(() => undefined);
    } finally {
      window.location.assign("/");
    }
  };

  return (
    <div className="min-h-screen bg-kumo-canvas text-kumo-default flex flex-col">
      <header className="sticky top-0 z-30 border-b border-kumo-hairline bg-kumo-base/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
          <div className="flex items-center gap-6">
            <Link
              href={user.status === "authorized" ? "/dashboard" : "/activate"}
              className="flex items-center gap-2.5 text-kumo-strong no-underline"
            >
              <div className="flex size-8 items-center justify-center rounded-lg bg-kumo-brand text-white shadow-xs">
                <ShieldCheckIcon size={18} weight="bold" />
              </div>
              <div className="flex flex-col">
                <span className="text-sm font-semibold leading-tight tracking-tight">
                  Campus VPN
                </span>
                <span className="text-[11px] text-kumo-subtle leading-tight">
                  Academic Gateway
                </span>
              </div>
            </Link>

            {user.status === "authorized" && (
              <nav className="hidden sm:flex items-center gap-1">
                <Link
                  href="/dashboard"
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors no-underline",
                    pathname === "/dashboard"
                      ? "bg-kumo-tint text-kumo-strong"
                      : "text-kumo-subtle hover:bg-kumo-tint/60 hover:text-kumo-default"
                  )}
                >
                  <KeyIcon size={15} />
                  My VPN Configs
                </Link>
                <Link
                  href="/uptime"
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors no-underline",
                    pathname.startsWith("/uptime")
                      ? "bg-kumo-tint text-kumo-strong"
                      : "text-kumo-subtle hover:bg-kumo-tint/60 hover:text-kumo-default"
                  )}
                >
                  <PulseIcon size={15} />
                  Raspi Uptime
                </Link>
                {user.role === "admin" && (
                  <Link
                    href="/admin"
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors no-underline",
                      pathname.startsWith("/admin")
                        ? "bg-kumo-tint text-kumo-strong"
                        : "text-kumo-subtle hover:bg-kumo-tint/60 hover:text-kumo-default"
                    )}
                  >
                    <WrenchIcon size={15} />
                    Admin Console
                  </Link>
                )}
              </nav>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            <div className="hidden md:flex items-center gap-2 rounded-lg border border-kumo-hairline bg-kumo-elevated px-2.5 py-1">
              <UserCircleIcon size={16} className="text-kumo-subtle shrink-0" />
              <span className="text-xs font-medium text-kumo-strong max-w-[160px] truncate">
                {user.fullName}
              </span>
              <span className="text-xs text-kumo-subtle hidden lg:inline max-w-[180px] truncate">
                ({user.email})
              </span>
              {user.role === "admin" && <Badge variant="info">Admin</Badge>}
            </div>

            <Button
              variant="ghost"
              size="sm"
              shape="square"
              aria-label={mode === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              onClick={toggleMode}
              icon={mode === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
            />

            <Button
              variant="secondary"
              size="sm"
              loading={loggingOut}
              onClick={handleLogout}
              icon={<SignOutIcon size={15} />}
            >
              Sign Out
            </Button>
          </div>
        </div>

        {user.status === "authorized" && (
          <div className="flex sm:hidden items-center gap-1.5 border-t border-kumo-hairline px-3 py-2">
            <Link
              href="/dashboard"
              className={cn(
                "flex-1 min-w-0 truncate text-center rounded-md px-2 py-1.5 text-xs font-medium no-underline",
                pathname === "/dashboard"
                  ? "bg-kumo-tint text-kumo-strong"
                  : "text-kumo-subtle"
              )}
            >
              VPN Configs
            </Link>
            <Link
              href="/uptime"
              className={cn(
                "flex-1 min-w-0 truncate text-center rounded-md px-2 py-1.5 text-xs font-medium no-underline",
                pathname.startsWith("/uptime")
                  ? "bg-kumo-tint text-kumo-strong"
                  : "text-kumo-subtle"
              )}
            >
              Raspi Uptime
            </Link>
            {user.role === "admin" && (
              <Link
                href="/admin"
                className={cn(
                  "flex-1 min-w-0 truncate text-center rounded-md px-2 py-1.5 text-xs font-medium no-underline",
                  pathname.startsWith("/admin")
                    ? "bg-kumo-tint text-kumo-strong"
                    : "text-kumo-subtle"
                )}
              >
                Admin
              </Link>
            )}
          </div>
        )}
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 min-w-0 px-4 py-6 sm:py-8 sm:px-6 lg:px-8 overflow-x-clip">
        {children}
      </main>
    </div>
  );
}
