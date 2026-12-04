"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Badge,
  Banner,
  Button,
  ClipboardText,
  Collapsible,
  Dialog,
  Empty,
  Grid,
  Input,
  LayerCard,
  Meter,
  Surface,
  Table,
  Text,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  DownloadSimpleIcon,
  GlobeHemisphereWestIcon,
  KeyIcon,
  LockSimpleIcon,
  PlusIcon,
  ShieldCheckIcon,
  TrashIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import type { AuthUser } from "@/lib/auth";
import { formatBytes, formatDateTime } from "@/lib/format";
import { PortalShell } from "./portal-shell";

interface VpnConfigItem {
  id: string;
  label: string;
  commonName: string;
  certSerial: string | null;
  status: "active" | "revoked";
  revokedReason: string | null;
  createdAt: string;
  revokedAt: string | null;
  totalRx: number;
  totalTx: number;
  isOnline: boolean;
  virtualAddress: string | null;
  realAddress: string | null;
  lastSeenAt: string | null;
}

interface QuotaState {
  activeCount: number;
  maxActive: number | null;
}

export function UserDashboard({ user }: { user: AuthUser }) {
  const toast = useKumoToastManager();

  const [configs, setConfigs] = useState<VpnConfigItem[]>([]);
  const [quota, setQuota] = useState<QuotaState>({
    activeCount: 0,
    maxActive: user.role === "admin" ? null : 2,
  });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [revokeTarget, setRevokeTarget] = useState<VpnConfigItem | null>(null);
  const [revoking, setRevoking] = useState(false);

  const loadConfigs = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);
    try {
      const res = await fetch("/api/vpn", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        configs: VpnConfigItem[];
        quota: QuotaState;
      };
      setConfigs(data.configs || []);
      if (data.quota) setQuota(data.quota);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadConfigs(false);
    const timer = setInterval(() => loadConfigs(true), 20_000);
    return () => clearInterval(timer);
  }, [loadConfigs]);

  const atLimit = quota.maxActive !== null && quota.activeCount >= quota.maxActive;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    const trimmed = newLabel.trim();
    if (!trimmed) {
      setCreateError("Please enter a device or configuration label.");
      return;
    }

    setCreating(true);
    try {
      const res = await fetch("/api/vpn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        config?: { id: string; label: string; commonName: string };
        error?: string;
      };

      if (!res.ok || !data.config) {
        setCreateError(data.error || "Unable to create VPN configuration.");
        setCreating(false);
        return;
      }

      setCreateOpen(false);
      setNewLabel("");
      toast.add({
        title: "VPN Configuration Created",
        description: `${data.config.label} (${data.config.commonName}) is ready to download.`,
        variant: "success",
      });
      await loadConfigs(true);
      window.location.href = `/api/vpn/${data.config.id}/download`;
    } catch {
      setCreateError("Network error while creating VPN configuration.");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      const res = await fetch(`/api/vpn/${revokeTarget.id}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        toast.add({
          title: "Revocation Failed",
          description: data.error || "Could not revoke VPN configuration.",
          variant: "error",
        });
        return;
      }

      toast.add({
        title: "Configuration Revoked",
        description: `${revokeTarget.label} has been permanently revoked and disconnected.`,
        variant: "info",
      });
      setRevokeTarget(null);
      await loadConfigs(true);
    } finally {
      setRevoking(false);
    }
  };

  return (
    <PortalShell user={user}>
      <div className="space-y-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">
              VPN Configurations
            </h1>
            <p className="mt-1 text-sm text-kumo-subtle">
              Provision and manage your personal OpenVPN client profiles.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              onClick={() => loadConfigs(true)}
              icon={<ArrowClockwiseIcon size={15} />}
            >
              Refresh
            </Button>
            <Button
              variant="primary"
              disabled={atLimit}
              onClick={() => {
                setCreateError(null);
                setNewLabel("");
                setCreateOpen(true);
              }}
              icon={<PlusIcon size={16} weight="bold" />}
            >
              Create VPN Config
            </Button>
          </div>
        </div>

        <Grid variant="3up" gap="base">
          <LayerCard>
            <LayerCard.Primary className="p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-wider text-kumo-subtle">
                  Identity
                </span>
                <Badge variant="success">Authorized for Life</Badge>
              </div>
              <div>
                <div className="flex items-center gap-1.5 text-base font-semibold text-kumo-strong">
                  <span>{user.fullName}</span>
                  <LockSimpleIcon
                    size={14}
                    className="text-kumo-subtle shrink-0"
                    aria-label="Name locked"
                  />
                </div>
                <div className="text-xs font-mono text-kumo-subtle mt-0.5 break-all">
                  {user.email}
                </div>
              </div>
              <p className="text-xs text-kumo-subtle">
                Name is permanently synced from your verified institutional profile.
              </p>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-wider text-kumo-subtle">
                  Configuration Quota
                </span>
                {quota.maxActive === null ? (
                  <Badge variant="info">Unlimited (Admin)</Badge>
                ) : atLimit ? (
                  <Badge variant="warning">Limit Reached</Badge>
                ) : (
                  <Badge variant="outline">Available</Badge>
                )}
              </div>

              {quota.maxActive === null ? (
                <div className="space-y-1">
                  <div className="text-2xl font-semibold text-kumo-strong">
                    {quota.activeCount} <span className="text-sm font-normal text-kumo-subtle">active</span>
                  </div>
                  <p className="text-xs text-kumo-subtle">
                    Administrator accounts have unlimited VPN configurations.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  <Meter
                    label="Active Slots"
                    value={quota.activeCount}
                    max={quota.maxActive}
                    customValue={`${quota.activeCount} / ${quota.maxActive} active`}
                  />
                  <p className="text-xs text-kumo-subtle">
                    Revoke an unused configuration at any time to free a slot.
                  </p>
                </div>
              )}
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Primary className="p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-wider text-kumo-subtle">
                  Tunnel Gateway
                </span>
                <Badge variant="outline">OpenVPN UDP</Badge>
              </div>
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-kumo-subtle">Endpoint</span>
                  <span className="font-mono text-kumo-strong">203.145.34.189:1194</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-kumo-subtle">Data Cipher</span>
                  <span className="font-mono text-kumo-strong">AES-256-GCM</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-kumo-subtle">Exit Route</span>
                  <span className="inline-flex items-center gap-1 text-kumo-strong font-medium">
                    <GlobeHemisphereWestIcon size={13} className="text-kumo-brand" />
                    ZeroTier Exit Node
                  </span>
                </div>
              </div>
            </LayerCard.Primary>
          </LayerCard>
        </Grid>

        {atLimit && (
          <Banner
            variant="alert"
            icon={<WarningCircleIcon weight="fill" />}
            title="Maximum Active Configurations Reached"
            description="You currently have 2 active VPN configurations. Revoke an existing configuration to create a new one."
          />
        )}

        <LayerCard className="overflow-hidden">
          <LayerCard.Secondary className="flex items-center justify-between px-6 py-4">
            <div className="flex items-center gap-2">
              <KeyIcon size={17} className="text-kumo-brand" />
              <span className="text-sm font-semibold text-kumo-strong">
                Your Device Certificates
              </span>
            </div>
            <span className="text-xs text-kumo-subtle">
              {configs.length} total · {quota.activeCount} active
            </span>
          </LayerCard.Secondary>

          {loading ? (
            <div className="p-8 text-center text-sm text-kumo-subtle">
              Loading VPN configurations...
            </div>
          ) : configs.length === 0 ? (
            <Empty
              icon={<ShieldCheckIcon size={44} />}
              title="No VPN configurations yet"
              description="Create your first OpenVPN configuration file to connect securely through the institutional gateway."
              contents={
                <Button
                  variant="primary"
                  icon={<PlusIcon size={16} />}
                  onClick={() => {
                    setCreateError(null);
                    setNewLabel("");
                    setCreateOpen(true);
                  }}
                >
                  Create VPN Config
                </Button>
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Device / Common Name</Table.Head>
                    <Table.Head>Status</Table.Head>
                    <Table.Head>Tunnel State</Table.Head>
                    <Table.Head>Traffic</Table.Head>
                    <Table.Head>Created</Table.Head>
                    <Table.Head className="text-right">Actions</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {configs.map((cfg) => (
                    <Table.Row key={cfg.id}>
                      <Table.Cell>
                        <div className="font-medium text-kumo-strong">{cfg.label}</div>
                        <div className="mt-0.5">
                          <ClipboardText text={cfg.commonName} size="sm" />
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        {cfg.status === "active" ? (
                          <Badge variant="success">Active</Badge>
                        ) : (
                          <Badge variant="secondary">Revoked</Badge>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        {cfg.status === "revoked" ? (
                          <span className="text-xs text-kumo-subtle">
                            Revoked {formatDateTime(cfg.revokedAt)}
                          </span>
                        ) : cfg.isOnline ? (
                          <div className="space-y-0.5">
                            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-kumo-success">
                              <span className="size-2 rounded-full bg-kumo-success" />
                              Connected
                            </div>
                            {cfg.virtualAddress && (
                              <div className="text-xs font-mono text-kumo-subtle">
                                {cfg.virtualAddress}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-kumo-subtle">Offline</span>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        <div className="text-xs font-mono space-y-0.5">
                          <div>↓ {formatBytes(cfg.totalRx)}</div>
                          <div className="text-kumo-subtle">↑ {formatBytes(cfg.totalTx)}</div>
                        </div>
                      </Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                        {formatDateTime(cfg.createdAt)}
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          {cfg.status === "active" && (
                            <>
                              <Button
                                variant="secondary"
                                size="sm"
                                icon={<DownloadSimpleIcon size={15} />}
                                onClick={() => {
                                  window.location.href = `/api/vpn/${cfg.id}/download`;
                                }}
                              >
                                .ovpn
                              </Button>
                              <Button
                                variant="secondary-destructive"
                                size="sm"
                                icon={<TrashIcon size={15} />}
                                onClick={() => setRevokeTarget(cfg)}
                              >
                                Revoke
                              </Button>
                            </>
                          )}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard>

        <Surface className="rounded-lg border border-kumo-hairline bg-kumo-base p-5">
          <Collapsible.Root defaultOpen={false}>
            <Collapsible.DefaultTrigger>
              How to Connect with OpenVPN
            </Collapsible.DefaultTrigger>
            <Collapsible.DefaultPanel className="pt-3 space-y-2 text-sm text-kumo-subtle">
              <p>
                1. Install <strong className="text-kumo-default">OpenVPN Connect</strong>{" "}
                (Windows, macOS, Android, iOS) or{" "}
                <code className="font-mono text-xs bg-kumo-recessed px-1.5 py-0.5 rounded">
                  openvpn
                </code>{" "}
                on Linux.
              </p>
              <p>
                2. Click <strong className="text-kumo-default">Create VPN Config</strong>{" "}
                above and download your{" "}
                <code className="font-mono text-xs bg-kumo-recessed px-1.5 py-0.5 rounded">
                  .ovpn
                </code>{" "}
                profile. Keep each file private — it embeds your unique device key.
              </p>
              <p>
                3. Import the{" "}
                <code className="font-mono text-xs bg-kumo-recessed px-1.5 py-0.5 rounded">
                  .ovpn
                </code>{" "}
                file into OpenVPN Connect and toggle the tunnel on.
              </p>
            </Collapsible.DefaultPanel>
          </Collapsible.Root>
        </Surface>
      </div>

      {/* Create VPN Config Modal */}
      <Dialog.Root open={createOpen} onOpenChange={setCreateOpen}>
        <Dialog size="base" className="p-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Dialog.Title className="text-lg font-semibold text-kumo-strong">
                Create VPN Configuration
              </Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                Generate a unique client certificate and inline .ovpn profile.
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

          <form onSubmit={handleCreate} className="space-y-4">
            <Input
              label="Device Label"
              placeholder="e.g. MacBook Pro, Pixel 9"
              value={newLabel}
              onChange={(e) => {
                setNewLabel(e.target.value);
                if (createError) setCreateError(null);
              }}
              error={createError || undefined}
              variant={createError ? "error" : "default"}
              disabled={creating}
              autoFocus
              description="Friendly name to help you recognize which device uses this certificate."
            />

            <div className="flex items-center justify-end gap-2 pt-2">
              <Dialog.Close
                render={(props) => (
                  <Button {...props} type="button" variant="secondary" disabled={creating}>
                    Cancel
                  </Button>
                )}
              />
              <Button type="submit" variant="primary" loading={creating}>
                Generate &amp; Download
              </Button>
            </div>
          </form>
        </Dialog>
      </Dialog.Root>

      {/* Revoke Confirmation Modal */}
      <Dialog.Root
        role="alertdialog"
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open && !revoking) setRevokeTarget(null);
        }}
      >
        <Dialog size="base" className="p-6">
          <Dialog.Title className="text-lg font-semibold text-kumo-strong">
            Revoke VPN Configuration?
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            Revoking <strong className="text-kumo-strong">{revokeTarget?.label}</strong>{" "}
            (<span className="font-mono">{revokeTarget?.commonName}</span>) immediately
            invalidates its certificate and terminates any active connection. This cannot
            be undone.
          </Dialog.Description>
          <div className="mt-6 flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              disabled={revoking}
              onClick={() => setRevokeTarget(null)}
            >
              Cancel
            </Button>
            <Button variant="destructive" loading={revoking} onClick={handleRevoke}>
              Revoke Configuration
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </PortalShell>
  );
}
