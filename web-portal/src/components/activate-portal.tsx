"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import {
  Badge,
  Banner,
  Button,
  Input,
  LayerCard,
  Surface,
  Text,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  KeyIcon,
  LockSimpleIcon,
  TicketIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import type { AuthUser } from "@/lib/auth";
import { PortalShell } from "./portal-shell";

export function ActivatePortal({ user }: { user: AuthUser }) {
  const router = useRouter();
  const toast = useKumoToastManager();

  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmed = code.trim();
    if (!trimmed) {
      setError("Please enter an invite code.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/invite/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };

      if (!res.ok || !data.ok) {
        setError(data.error || "Invalid or expired invite code.");
        setSubmitting(false);
        return;
      }

      toast.add({
        title: "Account Activated",
        description: "You are now authorized for life to manage VPN configurations.",
        variant: "success",
      });
      router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("Network error while activating invite code.");
      setSubmitting(false);
    }
  };

  return (
    <PortalShell user={user}>
      <div className="mx-auto max-w-xl space-y-6 py-4">
        <LayerCard>
          <LayerCard.Secondary className="flex items-center justify-between px-6 py-4">
            <div className="flex items-center gap-2">
              <TicketIcon size={18} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Invite Code Required
              </span>
            </div>
            <Badge variant="warning">Pending Activation</Badge>
          </LayerCard.Secondary>

          <LayerCard.Primary className="p-6 space-y-6">
            <div className="space-y-1.5">
              <Text variant="heading" as="h1">
                Activate Lifetime VPN Access
              </Text>
              <div>
                <Text variant="secondary" size="sm">
                  Your institutional identity has been verified. Enter an administrator
                  invite code below to unlock lifetime VPN configuration access.
                </Text>
              </div>
            </div>

            <Surface className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-wider text-kumo-subtle">
                  Verified Identity
                </span>
                <span className="inline-flex items-center gap-1 text-xs text-kumo-subtle">
                  <LockSimpleIcon size={12} />
                  Locked profile
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div className="text-xs text-kumo-subtle">Full Name</div>
                  <div className="mt-0.5 text-sm font-semibold text-kumo-strong">
                    {user.fullName}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-kumo-subtle">Institutional Email</div>
                  <div className="mt-0.5 text-sm font-mono text-kumo-default break-all">
                    {user.email}
                  </div>
                </div>
              </div>
            </Surface>

            {error && (
              <Banner
                variant="error"
                icon={<WarningCircleIcon weight="fill" />}
                title="Activation Failed"
                description={error}
              />
            )}

            <form onSubmit={handleRedeem} className="space-y-4">
              <Input
                label="Invite Code"
                placeholder="e.g. VPN-ABCD-1234"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.toUpperCase());
                  if (error) setError(null);
                }}
                variant={error ? "error" : "default"}
                disabled={submitting}
                autoFocus
                description="Once redeemed, your account stays authorized for life."
              />

              <Button
                type="submit"
                variant="primary"
                size="lg"
                className="w-full justify-center"
                loading={submitting}
                icon={<KeyIcon size={17} />}
              >
                Redeem Invite Code
              </Button>
            </form>
          </LayerCard.Primary>
        </LayerCard>
      </div>
    </PortalShell>
  );
}
