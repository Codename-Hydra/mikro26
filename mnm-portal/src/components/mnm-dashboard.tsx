"use client";

import React, { useState } from "react";
import { Tabs } from "@cloudflare/kumo";
import type { AuthUser } from "@/lib/auth";
import { PortalShell } from "./portal-shell";
import { BiometricCapturePanel } from "./biometric-capture-panel";
import { CctvPanel } from "./cctv-panel";
import { EnvironmentPanel } from "./environment-panel";
import { FacesAdminPanel } from "./faces-admin-panel";
import { FacesDashboardPanel } from "./faces-dashboard-panel";
import { ModelDetailsPanel } from "./model-details-panel";
import { WhitelistPanel } from "./whitelist-panel";

type DashboardTab =
  | "cctv"
  | "environment"
  | "faces"
  | "faces-admin"
  | "model"
  | "biometric"
  | "whitelist";

export function MnmDashboard({ user }: { user: AuthUser }) {
  const [tab, setTab] = useState<DashboardTab>("cctv");

  return (
    <PortalShell user={user}>
      <div className="space-y-6">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">
            Microcontroller &amp; Microprocessor Project
          </h1>
          <p className="text-sm text-kumo-subtle">
            Live CCTV monitoring, archive playback, pan servo control, OpenCR environment logs, and
            Jetson face recognition.
          </p>
        </div>

        <Tabs
          variant="underline"
          value={tab}
          onValueChange={(v) => setTab(v as DashboardTab)}
          tabs={[
            { value: "cctv", label: "Camera, Archives & Control" },
            { value: "environment", label: "Environment Dashboard" },
            { value: "faces", label: "People & Sightings" },
            ...(user.role === "admin"
              ? [
                  { value: "faces-admin", label: "Face Management" },
                  { value: "model", label: "AI Model" },
                  { value: "biometric", label: "Biometric Capture" },
                  { value: "whitelist", label: "Whitelist Management" },
                ]
              : []),
          ]}
        />

        {tab === "cctv" && <CctvPanel />}
        {tab === "environment" && <EnvironmentPanel />}
        {tab === "faces" && <FacesDashboardPanel />}
        {tab === "faces-admin" && user.role === "admin" && <FacesAdminPanel />}
        {tab === "model" && user.role === "admin" && <ModelDetailsPanel />}
        {tab === "biometric" && user.role === "admin" && <BiometricCapturePanel />}
        {tab === "whitelist" && user.role === "admin" && (
          <WhitelistPanel currentUserEmail={user.email} />
        )}
      </div>
    </PortalShell>
  );
}
