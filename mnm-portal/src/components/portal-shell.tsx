"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Badge, Button, useKumoToastManager } from "@cloudflare/kumo";
import {
  CpuIcon,
  MoonIcon,
  SignOutIcon,
  SunIcon,
  UserCircleIcon,
} from "@phosphor-icons/react";
import { signOut } from "firebase/auth";
import type { AuthUser } from "@/lib/auth";
import { getFirebaseAuth } from "@/lib/firebase-client";
import { useThemeMode } from "./providers";

export function PortalShell({
  user,
  children,
}: {
  user: AuthUser;
  children: React.ReactNode;
}) {
  const { mode, toggleMode } = useThemeMode();
  const toast = useKumoToastManager();
  const [loggingOut, setLoggingOut] = useState(false);

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      await signOut(getFirebaseAuth()).catch(() => undefined);
    } catch {
      toast.add({
        title: "Sign out error",
        description: "Cleared local session.",
        variant: "info",
      });
    } finally {
      window.location.assign("/");
    }
  };

  return (
    <div className="min-h-screen bg-kumo-canvas text-kumo-default flex flex-col">
      <header className="sticky top-0 z-30 border-b border-kumo-hairline bg-kumo-base/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
          <Link
            href="/dashboard"
            className="flex items-center gap-2.5 text-kumo-strong no-underline"
          >
            <div className="flex size-8 items-center justify-center rounded-lg bg-kumo-brand text-white shadow-xs">
              <CpuIcon size={18} weight="bold" />
            </div>
            <div className="flex flex-col">
              <span className="text-sm font-semibold leading-tight tracking-tight">
                MnM Project
              </span>
              <span className="text-[11px] text-kumo-subtle leading-tight">
                Microcontroller &amp; Microprocessor
              </span>
            </div>
          </Link>

          <div className="flex items-center gap-2.5">
            <div className="hidden md:flex items-center gap-2 rounded-lg border border-kumo-hairline bg-kumo-elevated px-2.5 py-1">
              <UserCircleIcon size={16} className="text-kumo-subtle shrink-0" />
              <span className="text-xs font-medium text-kumo-strong max-w-[160px] truncate">
                {user.fullName}
              </span>
              <span className="text-xs text-kumo-subtle hidden lg:inline max-w-[190px] truncate">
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
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6 lg:px-8">
        {children}
      </main>
    </div>
  );
}
