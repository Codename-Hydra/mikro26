"use client";

import React, { useState } from "react";
import { Tabs } from "@cloudflare/kumo";
import type { AuthUser } from "@/lib/auth";
import { PortalShell } from "./portal-shell";
import { CctvPanel } from "./cctv-panel";
import { EnvironmentPanel } from "./environment-panel";
import { WhitelistPanel } from "./whitelist-panel";

export function MnmDashboard({ user }: { user: AuthUser }) {
  const [tab, setTab] = useState<"cctv" | "environment" | "whitelist">("cctv");

  return (
    <PortalShell user={user}>
      <div className="space-y-6">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">
            Microcontroller &amp; Microprocessor Project
          </h1>
          <p className="text-sm text-kumo-subtle">
            Live CCTV monitoring, archive playback, pan servo control, and OpenCR environment logs.
          </p>
        </div>

        <Tabs
          variant="underline"
          value={tab}
          onValueChange={(v) => setTab(v as "cctv" | "environment" | "whitelist")}
          tabs={[
            { value: "cctv", label: "Camera, Archives & Control" },
            { value: "environment", label: "Environment Dashboard" },
            ...(user.role === "admin"
              ? [{ value: "whitelist", label: "Whitelist Management" }]
              : []),
          ]}
        />

        {tab === "cctv" && <CctvPanel />}
        {tab === "environment" && <EnvironmentPanel />}
        {tab === "whitelist" && user.role === "admin" && (
          <WhitelistPanel currentUserEmail={user.email} />
        )}
      </div>
    </PortalShell>
  );
}
