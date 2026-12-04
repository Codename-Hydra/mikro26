"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import * as echarts from "echarts/core";
import { LineChart } from "echarts/charts";
import {
  BrushComponent,
  GridComponent,
  ToolboxComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import {
  Badge,
  Banner,
  Button,
  ClipboardText,
  Dialog,
  Empty,
  Grid,
  Input,
  LayerCard,
  Select,
  Table,
  Tabs,
  Text,
  TimeseriesChart,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ChartLineUpIcon,
  CheckCircleIcon,
  DownloadSimpleIcon,
  EyeIcon,
  GlobeHemisphereWestIcon,
  KeyIcon,
  PlugsIcon,
  PlusIcon,
  ProhibitIcon,
  ShieldCheckIcon,
  TicketIcon,
  TrashIcon,
  UserCheckIcon,
  UsersIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import type { AuthUser } from "@/lib/auth";
import { formatBytes, formatDateTime, formatDateTimeWithSeconds } from "@/lib/format";
import { PortalShell } from "./portal-shell";
import { useThemeMode } from "./providers";
import { CctvPanel } from "./cctv-panel";
import { UserDetailsDialog } from "./user-details-dialog";

echarts.use([
  LineChart,
  GridComponent,
  TooltipComponent,
  BrushComponent,
  ToolboxComponent,
  CanvasRenderer,
]);

interface OverviewData {
  services: {
    openvpnService: string;
    zerotierService: string;
    zerotierNetworks: Array<{
      id: string;
      name: string;
      status: string;
      allowDefault: boolean;
      assignedAddresses: string[];
      portDeviceName: string;
    }>;
  };
  connectivity: {
    exitGatewayIp: string | null;
    exitInterface: string | null;
    exitNodeReachable: boolean;
    exitNodeLatencyMs: number | null;
    vpnInternetAvailable: boolean;
    exitPublicIp: string | null;
    exitColo: string | null;
    internetLatencyMs: number | null;
    upstreamDnsReachable: boolean;
    dnsmasqService: string;
    cloudflaredService: string;
    checkedAt: string;
  };
  metrics: {
    totalUsers: number;
    authorizedUsers: number;
    pendingUsers: number;
    bannedUsers: number;
    activeConfigs: number;
    revokedConfigs: number;
    activeInvites: number;
    activeTunnels: number;
    totalRx: number;
    totalTx: number;
    totalSessions: number;
  };
  liveClients: Array<{
    commonName: string;
    realAddress: string;
    virtualAddress: string;
    bytesReceived: number;
    bytesSent: number;
    connectedSince: string;
    connectedSinceTs: number;
    cipher: string;
    configId: string | null;
    label: string;
    ownerUserId: string | null;
    ownerName: string;
    ownerEmail: string | null;
  }>;
  samples: Array<{
    timestamp: number;
    activeClients: number;
    deltaRx: number;
    deltaTx: number;
    totalRx: number;
    totalTx: number;
  }>;
}

interface AdminUserRow {
  id: string;
  email: string;
  fullName: string;
  role: "admin" | "user";
  status: "pending_invite" | "authorized" | "banned";
  banReason: string | null;
  bannedAt: string | null;
  authorizedAt: string | null;
  createdAt: string;
  lastLoginAt: string;
  inviteCode: string | null;
  activeConfigs: number;
  totalConfigs: number;
  totalRx: number;
  totalTx: number;
  onlineTunnels: number;
}

interface AdminInviteRow {
  id: string;
  code: string;
  note: string | null;
  maxUses: number;
  usedCount: number;
  isRevoked: boolean;
  revokedAt: string | null;
  createdAt: string;
  createdByEmail: string | null;
  redemptions: Array<{
    userId: string;
    fullName: string;
    email: string;
    redeemedAt: string;
  }>;
}

interface AdminConfigRow {
  id: string;
  userId: string;
  ownerName: string;
  ownerEmail: string;
  ownerStatus: string;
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

interface AuditLogRow {
  id: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  createdAt: string;
  actorName: string | null;
  actorEmail: string | null;
}

export function AdminConsole({ user, isSuperAdmin = false }: { user: AuthUser; isSuperAdmin?: boolean }) {
  const toast = useKumoToastManager();
  const { mode } = useThemeMode();

  const [tab, setTab] = useState("overview");
  const [chartMetric, setChartMetric] = useState<"delta" | "cumulative">("delta");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [invites, setInvites] = useState<AdminInviteRow[]>([]);
  const [configs, setConfigs] = useState<AdminConfigRow[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogRow[]>([]);

  const [userSearch, setUserSearch] = useState("");
  const [configSearch, setConfigSearch] = useState("");

  // Modals
  const [banTarget, setBanTarget] = useState<{
    id: string;
    email: string;
    activeConfigs: number;
  } | null>(null);
  const [banReason, setBanReason] = useState("");
  const [banSubmitting, setBanSubmitting] = useState(false);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteCodeInput, setInviteCodeInput] = useState("");
  const [inviteMaxUses, setInviteMaxUses] = useState("1");
  const [inviteNote, setInviteNote] = useState("");
  const [inviteSubmitting, setInviteSubmitting] = useState(false);

  const [configModalOpen, setConfigModalOpen] = useState(false);
  const [configTargetUserId, setConfigTargetUserId] = useState(user.id);
  const [configLabel, setConfigLabel] = useState("");
  const [configSubmitting, setConfigSubmitting] = useState(false);

  const [revokeConfigTarget, setRevokeConfigTarget] = useState<{
    id: string;
    label: string;
    commonName: string;
    ownerEmail: string;
  } | null>(null);
  const [revokingConfig, setRevokingConfig] = useState(false);

  const [detailUserId, setDetailUserId] = useState<string | null>(null);
  const [detailRefreshSignal, setDetailRefreshSignal] = useState(0);

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);

    try {
      const [ovRes, uRes, iRes, cRes, aRes] = await Promise.all([
        fetch("/api/admin/overview", { cache: "no-store" }),
        fetch("/api/admin/users", { cache: "no-store" }),
        fetch("/api/admin/invites", { cache: "no-store" }),
        fetch("/api/admin/configs", { cache: "no-store" }),
        fetch("/api/admin/audit", { cache: "no-store" }),
      ]);

      if (ovRes.ok) setOverview((await ovRes.json()) as OverviewData);
      if (uRes.ok) setUsers(((await uRes.json()) as { users: AdminUserRow[] }).users || []);
      if (iRes.ok) setInvites(((await iRes.json()) as { invites: AdminInviteRow[] }).invites || []);
      if (cRes.ok) setConfigs(((await cRes.json()) as { configs: AdminConfigRow[] }).configs || []);
      if (aRes.ok) setAuditLogs(((await aRes.json()) as { logs: AuditLogRow[] }).logs || []);
      if (silent) {
        setDetailRefreshSignal((n) => n + 1);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (tab === "cctv") return;
    const timer = setInterval(() => loadAll(true), 15_000);
    return () => clearInterval(timer);
  }, [loadAll, tab]);

  const chartSeries = useMemo(() => {
    const samples = overview?.samples || [];
    if (samples.length === 0) return [];
    const divisor = chartMetric === "delta" ? 1024 : 1024 * 1024;
    return [
      {
        name: chartMetric === "delta" ? "Download RX (KB)" : "Total RX (MB)",
        color: "#086FFF",
        data: samples.map((s) => [
          s.timestamp,
          Number(((chartMetric === "delta" ? s.deltaRx : s.totalRx) / divisor).toFixed(2)),
        ] as [number, number]),
      },
      {
        name: chartMetric === "delta" ? "Upload TX (KB)" : "Total TX (MB)",
        color: "#F6821F",
        data: samples.map((s) => [
          s.timestamp,
          Number(((chartMetric === "delta" ? s.deltaTx : s.totalTx) / divisor).toFixed(2)),
        ] as [number, number]),
      },
    ];
  }, [overview?.samples, chartMetric]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.fullName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.status.toLowerCase().includes(q)
    );
  }, [users, userSearch]);

  const filteredConfigs = useMemo(() => {
    const q = configSearch.trim().toLowerCase();
    if (!q) return configs;
    return configs.filter(
      (c) =>
        c.label.toLowerCase().includes(q) ||
        c.commonName.toLowerCase().includes(q) ||
        c.ownerName.toLowerCase().includes(q) ||
        c.ownerEmail.toLowerCase().includes(q) ||
        c.status.toLowerCase().includes(q)
    );
  }, [configs, configSearch]);

  const userSelectItems = useMemo(() => {
    const map: Record<string, string> = {};
    for (const u of users) {
      if (u.status !== "banned") {
        map[u.id] = `${u.fullName} (${u.email})`;
      }
    }
    if (!map[user.id]) {
      map[user.id] = `${user.fullName} (${user.email})`;
    }
    return map;
  }, [users, user]);

  const handleBanUser = async () => {
    if (!banTarget) return;
    setBanSubmitting(true);
    try {
      const res = await fetch(`/api/admin/users/${banTarget.id}/ban`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: banReason.trim() || undefined }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        revokedConfigs?: number;
      };
      if (!res.ok) {
        toast.add({
          title: "Ban Failed",
          description: data.error || "Unable to ban user.",
          variant: "error",
        });
        return;
      }
      toast.add({
        title: "User Banned",
        description: `${banTarget.email} suspended (${data.revokedConfigs ?? 0} VPN config(s) revoked).`,
        variant: "warning",
      });
      setBanTarget(null);
      setBanReason("");
      await loadAll(true);
    } finally {
      setBanSubmitting(false);
    }
  };

  const handleUnbanUser = async (target: { id: string; email: string }) => {
    const res = await fetch(`/api/admin/users/${target.id}/unban`, { method: "POST" });
    if (!res.ok) {
      toast.add({ title: "Unban failed", variant: "error" });
      return;
    }
    toast.add({
      title: "User Unbanned",
      description: `${target.email} access restored.`,
      variant: "success",
    });
    await loadAll(true);
  };

  const handleAuthorizeUser = async (target: { id: string; email: string }) => {
    const res = await fetch(`/api/admin/users/${target.id}/authorize`, { method: "POST" });
    if (!res.ok) {
      toast.add({ title: "Authorization failed", variant: "error" });
      return;
    }
    toast.add({
      title: "User Authorized",
      description: `${target.email} can now provision VPN configs.`,
      variant: "success",
    });
    await loadAll(true);
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteSubmitting(true);
    try {
      const res = await fetch("/api/admin/invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: inviteCodeInput.trim() || undefined,
          maxUses: Number(inviteMaxUses) || 1,
          note: inviteNote.trim() || undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        invite?: AdminInviteRow;
        error?: string;
      };
      if (!res.ok || !data.invite) {
        toast.add({
          title: "Invite Creation Failed",
          description: data.error || "Unable to create invite code.",
          variant: "error",
        });
        return;
      }
      toast.add({
        title: "Invite Code Created",
        description: `Code ${data.invite.code} is ready to share.`,
        variant: "success",
      });
      setInviteOpen(false);
      setInviteCodeInput("");
      setInviteMaxUses("1");
      setInviteNote("");
      await loadAll(true);
    } finally {
      setInviteSubmitting(false);
    }
  };

  const handleRevokeInvite = async (inv: AdminInviteRow) => {
    const res = await fetch(`/api/admin/invites/${inv.id}/revoke`, { method: "POST" });
    if (!res.ok) {
      toast.add({ title: "Revoke invite failed", variant: "error" });
      return;
    }
    toast.add({
      title: "Invite Code Revoked",
      description: `${inv.code} can no longer be redeemed.`,
      variant: "info",
    });
    await loadAll(true);
  };

  const handleAdminCreateConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!configLabel.trim()) return;
    setConfigSubmitting(true);
    try {
      const res = await fetch("/api/admin/configs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: configLabel.trim(),
          targetUserId: configTargetUserId,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        config?: { id: string; label: string; commonName: string };
        error?: string;
      };
      if (!res.ok || !data.config) {
        toast.add({
          title: "Creation Failed",
          description: data.error || "Unable to create VPN configuration.",
          variant: "error",
        });
        return;
      }
      toast.add({
        title: "VPN Configuration Created",
        description: `${data.config.label} (${data.config.commonName}) provisioned.`,
        variant: "success",
      });
      setConfigModalOpen(false);
      setConfigLabel("");
      await loadAll(true);
      window.location.href = `/api/vpn/${data.config.id}/download`;
    } finally {
      setConfigSubmitting(false);
    }
  };

  const handleKickConfig = async (configId: string, cn: string) => {
    const res = await fetch(`/api/admin/configs/${configId}/kick`, { method: "POST" });
    if (!res.ok) {
      toast.add({ title: "Disconnect failed", variant: "error" });
      return;
    }
    toast.add({
      title: "Tunnel Disconnected",
      description: `Sent kill signal to ${cn}.`,
      variant: "info",
    });
    await loadAll(true);
  };

  const handleAdminRevokeConfig = async () => {
    if (!revokeConfigTarget) return;
    setRevokingConfig(true);
    try {
      const res = await fetch(`/api/vpn/${revokeConfigTarget.id}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "revoked_by_admin" }),
      });
      if (!res.ok) {
        toast.add({ title: "Revocation failed", variant: "error" });
        return;
      }
      toast.add({
        title: "Configuration Revoked",
        description: `${revokeConfigTarget.commonName} revoked and CRL updated.`,
        variant: "info",
      });
      setRevokeConfigTarget(null);
      await loadAll(true);
    } finally {
      setRevokingConfig(false);
    }
  };

  const ztNet = overview?.services.zerotierNetworks[0];

  return (
    <PortalShell user={user}>
      <div className="space-y-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">
                Administrator Control Plane
              </h1>
              <Badge variant="info">Superadmin</Badge>
            </div>
            <p className="mt-1 text-sm text-kumo-subtle">
              Manage institutional members, invite codes, OpenVPN certificates, and live traffic.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              onClick={() => loadAll(true)}
              icon={<ArrowClockwiseIcon size={15} />}
            >
              Sync Telemetry
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<TicketIcon size={15} />}
              onClick={() => setInviteOpen(true)}
            >
              New Invite Code
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<PlusIcon size={15} weight="bold" />}
              onClick={() => {
                setConfigTargetUserId(user.id);
                setConfigLabel("");
                setConfigModalOpen(true);
              }}
            >
              Create VPN Config
            </Button>
          </div>
        </div>

        {/* Service health strip */}
        {overview && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-kumo-hairline bg-kumo-base px-4 py-2.5 text-xs">
              <span className="font-medium text-kumo-subtle">Gateway Health:</span>
              <Badge variant={overview.services.openvpnService === "active" ? "success" : "error"}>
                OpenVPN: {overview.services.openvpnService}
              </Badge>
              <Badge variant={overview.services.zerotierService === "active" ? "success" : "error"}>
                ZeroTier: {overview.services.zerotierService}
              </Badge>
              <Badge variant={overview.connectivity.exitNodeReachable ? "success" : "error"}>
                Exit Node:{" "}
                {overview.connectivity.exitGatewayIp
                  ? overview.connectivity.exitNodeReachable
                    ? `Reachable${
                        overview.connectivity.exitNodeLatencyMs !== null
                          ? ` (${overview.connectivity.exitNodeLatencyMs} ms)`
                          : ""
                      }`
                    : `Unreachable (${overview.connectivity.exitGatewayIp})`
                  : "Not Configured"}
              </Badge>
              <Badge variant={overview.connectivity.vpnInternetAvailable ? "success" : "error"}>
                VPN Internet:{" "}
                {overview.connectivity.vpnInternetAvailable
                  ? `Available${
                      overview.connectivity.exitPublicIp
                        ? ` · ${overview.connectivity.exitPublicIp}`
                        : ""
                    }`
                  : "Unavailable"}
              </Badge>
              <Badge variant={overview.connectivity.upstreamDnsReachable ? "success" : "error"}>
                Upstream DNS: {overview.connectivity.upstreamDnsReachable ? "Reachable" : "Unreachable"}
              </Badge>
              {overview.connectivity.dnsmasqService !== "active" && (
                <Badge variant="error">
                  VPN DNS (dnsmasq): {overview.connectivity.dnsmasqService}
                </Badge>
              )}
              {overview.connectivity.cloudflaredService !== "active" && (
                <Badge variant="error">
                  Portal Tunnel (cloudflared): {overview.connectivity.cloudflaredService}
                </Badge>
              )}
              {ztNet && (
                <Badge variant="outline">
                  Exit Network: {ztNet.id} ({ztNet.status} · {ztNet.assignedAddresses[0] || "no ip"})
                </Badge>
              )}
            </div>

            {!overview.connectivity.exitNodeReachable ? (
              <Banner
                variant="error"
                icon={<WarningCircleIcon weight="fill" />}
                title="ZeroTier Exit Node Unreachable — VPN Internet Offline"
                description={
                  overview.connectivity.exitGatewayIp
                    ? `Default exit gateway ${overview.connectivity.exitGatewayIp}${
                        overview.connectivity.exitInterface ? ` (${overview.connectivity.exitInterface})` : ""
                      } is not responding to ICMP probes. Connected VPN clients cannot reach the internet, while this portal remains online via Cloudflare Tunnel.`
                    : "No ZeroTier default exit gateway (0.0.0.0/0) is configured. Connected VPN clients have no outbound internet route."
                }
              />
            ) : !overview.connectivity.vpnInternetAvailable ? (
              <Banner
                variant="error"
                icon={<WarningCircleIcon weight="fill" />}
                title="VPN Tunnel Internet Unavailable"
                description={`ZeroTier exit node (${overview.connectivity.exitGatewayIp ?? "gateway"}) responded to ping, but outbound HTTPS egress through the exit node failed. Connected VPN clients cannot reach the internet.`}
              />
            ) : !overview.connectivity.upstreamDnsReachable ? (
              <Banner
                variant="alert"
                icon={<WarningCircleIcon weight="fill" />}
                title="Upstream DNS Reachability Degraded"
                description="Exit node HTTPS is online, but TCP reachability to upstream DNS (8.8.8.8:53) failed. VPN client DNS lookups may time out."
              />
            ) : null}
          </div>
        )}

        <Tabs
          variant="underline"
          value={tab}
          onValueChange={(v) => setTab(v)}
          tabs={[
            { value: "overview", label: "Overview & Traffic" },
            { value: "users", label: `Users (${users.length})` },
            { value: "invites", label: `Invite Codes (${invites.length})` },
            { value: "configs", label: `VPN Configs (${configs.length})` },
            { value: "audit", label: "Audit Log" },
            ...(isSuperAdmin ? [{ value: "cctv", label: "CCTV & Servo" }] : []),
          ]}
        />

        {loading && !overview && tab !== "cctv" ? (
          <div className="py-12 text-center text-sm text-kumo-subtle">
            Loading telemetry and database state...
          </div>
        ) : (
          <>
            {tab === "cctv" && isSuperAdmin && <CctvPanel />}

            {tab === "overview" && overview && (
              <div className="space-y-6">
                <Grid variant="4up" gap="base">
                  <LayerCard>
                    <LayerCard.Primary className="p-5 space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-kumo-subtle">
                        <span>Active Tunnels</span>
                        <PlugsIcon size={15} className="text-kumo-brand" />
                      </div>
                      <div className="text-2xl font-semibold text-kumo-strong">
                        {overview.metrics.activeTunnels}
                      </div>
                      <div className="text-xs text-kumo-subtle">
                        {overview.metrics.totalSessions} total recorded sessions
                      </div>
                    </LayerCard.Primary>
                  </LayerCard>

                  <LayerCard>
                    <LayerCard.Primary className="p-5 space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-kumo-subtle">
                        <span>Cumulative Traffic</span>
                        <ChartLineUpIcon size={15} className="text-kumo-brand" />
                      </div>
                      <div className="text-2xl font-semibold text-kumo-strong">
                        {formatBytes(overview.metrics.totalRx + overview.metrics.totalTx)}
                      </div>
                      <div className="text-xs font-mono text-kumo-subtle">
                        ↓ {formatBytes(overview.metrics.totalRx)} · ↑ {formatBytes(overview.metrics.totalTx)}
                      </div>
                    </LayerCard.Primary>
                  </LayerCard>

                  <LayerCard>
                    <LayerCard.Primary className="p-5 space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-kumo-subtle">
                        <span>Members</span>
                        <UsersIcon size={15} className="text-kumo-brand" />
                      </div>
                      <div className="text-2xl font-semibold text-kumo-strong">
                        {overview.metrics.authorizedUsers}{" "}
                        <span className="text-sm font-normal text-kumo-subtle">
                          / {overview.metrics.totalUsers}
                        </span>
                      </div>
                      <div className="text-xs text-kumo-subtle">
                        {overview.metrics.pendingUsers} pending · {overview.metrics.bannedUsers} banned
                      </div>
                    </LayerCard.Primary>
                  </LayerCard>

                  <LayerCard>
                    <LayerCard.Primary className="p-5 space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-kumo-subtle">
                        <span>Certificates &amp; Invites</span>
                        <KeyIcon size={15} className="text-kumo-brand" />
                      </div>
                      <div className="text-2xl font-semibold text-kumo-strong">
                        {overview.metrics.activeConfigs}
                      </div>
                      <div className="text-xs text-kumo-subtle">
                        {overview.metrics.revokedConfigs} revoked · {overview.metrics.activeInvites} active invites
                      </div>
                    </LayerCard.Primary>
                  </LayerCard>
                </Grid>

                <LayerCard>
                  <LayerCard.Secondary className="flex flex-col gap-2 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-center gap-2">
                      <PlugsIcon size={17} className="text-kumo-brand" />
                      <span className="text-sm font-semibold text-kumo-strong">
                        Exit Node &amp; Internet Connectivity
                      </span>
                      <Badge
                        variant={
                          overview.connectivity.exitNodeReachable &&
                          overview.connectivity.vpnInternetAvailable &&
                          overview.connectivity.upstreamDnsReachable &&
                          overview.connectivity.dnsmasqService === "active" &&
                          overview.connectivity.cloudflaredService === "active"
                            ? "success"
                            : !overview.connectivity.exitNodeReachable ||
                                !overview.connectivity.vpnInternetAvailable
                              ? "error"
                              : "warning"
                        }
                      >
                        {overview.connectivity.exitNodeReachable &&
                        overview.connectivity.vpnInternetAvailable &&
                        overview.connectivity.upstreamDnsReachable &&
                        overview.connectivity.dnsmasqService === "active" &&
                        overview.connectivity.cloudflaredService === "active"
                          ? "Operational"
                          : !overview.connectivity.exitNodeReachable ||
                              !overview.connectivity.vpnInternetAvailable
                            ? "Offline"
                            : "Degraded"}
                      </Badge>
                    </div>
                    <span className="text-xs text-kumo-subtle">
                      Last probed {formatDateTimeWithSeconds(overview.connectivity.checkedAt)}
                    </span>
                  </LayerCard.Secondary>
                  <LayerCard.Primary className="p-5">
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                      <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-4 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-kumo-subtle">
                            ZeroTier Exit Node
                          </span>
                          <Badge variant={overview.connectivity.exitNodeReachable ? "success" : "error"}>
                            {overview.connectivity.exitNodeReachable ? (
                              <span className="inline-flex items-center gap-1">
                                <CheckCircleIcon size={12} weight="fill" />
                                Reachable
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1">
                                <WarningCircleIcon size={12} weight="fill" />
                                Unreachable
                              </span>
                            )}
                          </Badge>
                        </div>
                        <div className="space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">Gateway IP</span>
                            <span className="font-mono text-kumo-strong">
                              {overview.connectivity.exitGatewayIp || "Not configured"}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">Interface</span>
                            <span className="font-mono text-kumo-strong">
                              {overview.connectivity.exitInterface || "—"}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">ICMP Latency</span>
                            <span className="font-mono text-kumo-strong">
                              {overview.connectivity.exitNodeLatencyMs !== null
                                ? `${overview.connectivity.exitNodeLatencyMs} ms`
                                : "Timeout / N/A"}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-4 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-kumo-subtle">
                            VPN Internet Egress
                          </span>
                          <Badge variant={overview.connectivity.vpnInternetAvailable ? "success" : "error"}>
                            {overview.connectivity.vpnInternetAvailable ? (
                              <span className="inline-flex items-center gap-1">
                                <CheckCircleIcon size={12} weight="fill" />
                                Available
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1">
                                <WarningCircleIcon size={12} weight="fill" />
                                Unavailable
                              </span>
                            )}
                          </Badge>
                        </div>
                        <div className="space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">Exit Public IP</span>
                            <span className="font-mono text-kumo-strong">
                              {overview.connectivity.exitPublicIp || "Unavailable"}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">Edge POP / Colo</span>
                            <span className="font-mono text-kumo-strong">
                              {overview.connectivity.exitColo || "—"}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">HTTPS Probe RTT</span>
                            <span className="font-mono text-kumo-strong">
                              {overview.connectivity.internetLatencyMs !== null
                                ? `${overview.connectivity.internetLatencyMs} ms`
                                : "Timeout / N/A"}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="rounded-lg border border-kumo-hairline bg-kumo-base p-4 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-kumo-subtle">
                            DNS &amp; Portal Services
                          </span>
                          <Badge
                            variant={
                              overview.connectivity.upstreamDnsReachable &&
                              overview.connectivity.dnsmasqService === "active" &&
                              overview.connectivity.cloudflaredService === "active"
                                ? "success"
                                : "warning"
                            }
                          >
                            {overview.connectivity.upstreamDnsReachable &&
                            overview.connectivity.dnsmasqService === "active" &&
                            overview.connectivity.cloudflaredService === "active"
                              ? "Healthy"
                              : "Attention"}
                          </Badge>
                        </div>
                        <div className="space-y-1.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">Upstream DNS (8.8.8.8:53)</span>
                            <Badge variant={overview.connectivity.upstreamDnsReachable ? "success" : "error"}>
                              {overview.connectivity.upstreamDnsReachable ? "Reachable" : "Unreachable"}
                            </Badge>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">VPN DNS (dnsmasq)</span>
                            <Badge variant={overview.connectivity.dnsmasqService === "active" ? "success" : "error"}>
                              {overview.connectivity.dnsmasqService}
                            </Badge>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-kumo-subtle">Portal Tunnel (cloudflared)</span>
                            <Badge variant={overview.connectivity.cloudflaredService === "active" ? "success" : "error"}>
                              {overview.connectivity.cloudflaredService}
                            </Badge>
                          </div>
                        </div>
                      </div>
                    </div>
                  </LayerCard.Primary>
                </LayerCard>

                <LayerCard>
                  <LayerCard.Secondary className="flex flex-col gap-2 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-center gap-2">
                      <GlobeHemisphereWestIcon size={17} className="text-kumo-brand" />
                      <span className="text-sm font-semibold text-kumo-strong">
                        VPN Bandwidth &amp; Traffic Telemetry
                      </span>
                    </div>
                    <Tabs
                      variant="segmented"
                      size="sm"
                      value={chartMetric}
                      onValueChange={(v) => setChartMetric(v as "delta" | "cumulative")}
                      tabs={[
                        { value: "delta", label: "Interval (KB)" },
                        { value: "cumulative", label: "Cumulative (MB)" },
                      ]}
                    />
                  </LayerCard.Secondary>
                  <LayerCard.Primary className="p-5">
                    {chartSeries.length > 0 ? (
                      <TimeseriesChart
                        echarts={echarts}
                        isDarkMode={mode === "dark"}
                        data={chartSeries}
                        gradient
                        height={300}
                        xAxisName="Time"
                        yAxisName={chartMetric === "delta" ? "KB / interval" : "Total MB"}
                      />
                    ) : (
                      <div className="py-12 text-center text-sm text-kumo-subtle">
                        Collecting initial telemetry samples... Traffic graph populates within 15 seconds.
                      </div>
                    )}
                  </LayerCard.Primary>
                </LayerCard>

                <LayerCard className="overflow-hidden">
                  <LayerCard.Secondary className="flex items-center justify-between px-6 py-4">
                    <div className="flex items-center gap-2">
                      <PlugsIcon size={17} className="text-kumo-brand" />
                      <span className="text-sm font-semibold text-kumo-strong">
                        Live Connected Peers
                      </span>
                    </div>
                    <Badge variant={overview.liveClients.length > 0 ? "success" : "secondary"}>
                      {overview.liveClients.length} online
                    </Badge>
                  </LayerCard.Secondary>

                  {overview.liveClients.length === 0 ? (
                    <Empty
                      icon={<PlugsIcon size={40} />}
                      title="No active OpenVPN peers right now"
                      description="Connected client tunnels appear here in real time with virtual IPs and byte counters."
                    />
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <Table.Header>
                          <Table.Row>
                            <Table.Head>Certificate / Device</Table.Head>
                            <Table.Head>Owner</Table.Head>
                            <Table.Head>Virtual IP</Table.Head>
                            <Table.Head>Remote Endpoint</Table.Head>
                            <Table.Head>Session Traffic</Table.Head>
                            <Table.Head>Connected</Table.Head>
                            <Table.Head className="text-right">Action</Table.Head>
                          </Table.Row>
                        </Table.Header>
                        <Table.Body>
                          {overview.liveClients.map((peer) => (
                            <Table.Row key={`${peer.commonName}-${peer.connectedSinceTs}`}>
                              <Table.Cell>
                                <div className="font-medium text-kumo-strong">{peer.label}</div>
                                <div className="text-xs font-mono text-kumo-subtle">
                                  {peer.commonName}
                                </div>
                              </Table.Cell>
                              <Table.Cell>
                                {peer.ownerUserId ? (
                                  <button
                                    type="button"
                                    onClick={() => setDetailUserId(peer.ownerUserId)}
                                    className="text-left hover:underline cursor-pointer"
                                  >
                                    <div className="text-sm font-medium text-kumo-strong">
                                      {peer.ownerName}
                                    </div>
                                    {peer.ownerEmail && (
                                      <div className="text-xs font-mono text-kumo-subtle">
                                        {peer.ownerEmail}
                                      </div>
                                    )}
                                  </button>
                                ) : (
                                  <div>
                                    <div className="text-sm text-kumo-strong">{peer.ownerName}</div>
                                    {peer.ownerEmail && (
                                      <div className="text-xs font-mono text-kumo-subtle">
                                        {peer.ownerEmail}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs">
                                {peer.virtualAddress || "—"}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs text-kumo-subtle">
                                {peer.realAddress}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs">
                                <div>↓ {formatBytes(peer.bytesReceived)}</div>
                                <div className="text-kumo-subtle">
                                  ↑ {formatBytes(peer.bytesSent)}
                                </div>
                              </Table.Cell>
                              <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                                {peer.connectedSince}
                              </Table.Cell>
                              <Table.Cell className="text-right">
                                {peer.configId && (
                                  <Button
                                    size="sm"
                                    variant="secondary-destructive"
                                    onClick={() =>
                                      handleKickConfig(peer.configId!, peer.commonName)
                                    }
                                  >
                                    Kick
                                  </Button>
                                )}
                              </Table.Cell>
                            </Table.Row>
                          ))}
                        </Table.Body>
                      </Table>
                    </div>
                  )}
                </LayerCard>
              </div>
            )}

            {tab === "users" && (
              <div className="space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <Input
                    placeholder="Search users by name, email, or status..."
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    className="sm:w-80"
                  />
                  <span className="text-xs text-kumo-subtle">
                    Showing {filteredUsers.length} of {users.length} users
                  </span>
                </div>

                <LayerCard className="overflow-hidden">
                  <div className="overflow-x-auto">
                    <Table>
                      <Table.Header>
                        <Table.Row>
                          <Table.Head>User</Table.Head>
                          <Table.Head>Status</Table.Head>
                          <Table.Head>Invite Code</Table.Head>
                          <Table.Head>VPN Configs</Table.Head>
                          <Table.Head>Total Traffic</Table.Head>
                          <Table.Head>Last Login</Table.Head>
                          <Table.Head className="text-right">Actions</Table.Head>
                        </Table.Row>
                      </Table.Header>
                      <Table.Body>
                        {filteredUsers.map((u) => (
                          <Table.Row key={u.id}>
                            <Table.Cell>
                              <button
                                type="button"
                                onClick={() => setDetailUserId(u.id)}
                                className="text-left group cursor-pointer"
                              >
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-kumo-strong group-hover:underline">
                                    {u.fullName}
                                  </span>
                                  {u.role === "admin" && <Badge variant="info">Admin</Badge>}
                                </div>
                                <div className="text-xs font-mono text-kumo-subtle">{u.email}</div>
                              </button>
                              {u.status === "banned" && u.banReason && (
                                <div className="mt-1 text-xs text-kumo-danger">
                                  Reason: {u.banReason}
                                </div>
                              )}
                            </Table.Cell>
                            <Table.Cell>
                              {u.status === "authorized" ? (
                                <Badge variant="success">Authorized</Badge>
                              ) : u.status === "pending_invite" ? (
                                <Badge variant="warning">Pending Invite</Badge>
                              ) : (
                                <Badge variant="error">Banned</Badge>
                              )}
                            </Table.Cell>
                            <Table.Cell className="font-mono text-xs text-kumo-subtle">
                              {u.inviteCode || (u.role === "admin" ? "Root Admin" : "—")}
                            </Table.Cell>
                            <Table.Cell className="text-xs">
                              <span className="font-medium text-kumo-strong">
                                {u.activeConfigs}
                              </span>{" "}
                              active / {u.totalConfigs} total
                              {u.onlineTunnels > 0 && (
                                <div className="text-kumo-success">
                                  {u.onlineTunnels} online now
                                </div>
                              )}
                            </Table.Cell>
                            <Table.Cell className="font-mono text-xs">
                              <div>↓ {formatBytes(u.totalRx)}</div>
                              <div className="text-kumo-subtle">↑ {formatBytes(u.totalTx)}</div>
                            </Table.Cell>
                            <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                              {formatDateTime(u.lastLoginAt)}
                            </Table.Cell>
                            <Table.Cell className="text-right">
                              <div className="inline-flex items-center justify-end gap-2">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  icon={<EyeIcon size={14} />}
                                  onClick={() => setDetailUserId(u.id)}
                                >
                                  Details
                                </Button>
                                {u.status === "pending_invite" && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    icon={<UserCheckIcon size={14} />}
                                    onClick={() => handleAuthorizeUser(u)}
                                  >
                                    Authorize
                                  </Button>
                                )}
                                {u.role !== "admin" && u.status !== "banned" && (
                                  <Button
                                    size="sm"
                                    variant="secondary-destructive"
                                    icon={<ProhibitIcon size={14} />}
                                    onClick={() => {
                                      setBanReason("");
                                      setBanTarget(u);
                                    }}
                                  >
                                    Ban
                                  </Button>
                                )}
                                {u.status === "banned" && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => handleUnbanUser(u)}
                                  >
                                    Unban
                                  </Button>
                                )}
                              </div>
                            </Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table>
                  </div>
                </LayerCard>
              </div>
            )}

            {tab === "invites" && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <p className="text-sm text-kumo-subtle">
                    Create single-use or multi-use invite codes to authorize students for life.
                  </p>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<PlusIcon size={15} weight="bold" />}
                    onClick={() => setInviteOpen(true)}
                  >
                    Create Invite Code
                  </Button>
                </div>

                <LayerCard className="overflow-hidden">
                  {invites.length === 0 ? (
                    <Empty
                      icon={<TicketIcon size={40} />}
                      title="No invite codes generated yet"
                      description="Create an invite code so verified students can activate their VPN portal access."
                      contents={
                        <Button
                          variant="primary"
                          icon={<PlusIcon size={15} />}
                          onClick={() => setInviteOpen(true)}
                        >
                          Create First Invite Code
                        </Button>
                      }
                    />
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <Table.Header>
                          <Table.Row>
                            <Table.Head>Invite Code</Table.Head>
                            <Table.Head>Status</Table.Head>
                            <Table.Head>Redemptions</Table.Head>
                            <Table.Head>Note</Table.Head>
                            <Table.Head>Redeemed By</Table.Head>
                            <Table.Head>Created</Table.Head>
                            <Table.Head className="text-right">Action</Table.Head>
                          </Table.Row>
                        </Table.Header>
                        <Table.Body>
                          {invites.map((inv) => {
                            const exhausted = inv.usedCount >= inv.maxUses;
                            return (
                              <Table.Row key={inv.id}>
                                <Table.Cell>
                                  <ClipboardText text={inv.code} />
                                </Table.Cell>
                                <Table.Cell>
                                  {inv.isRevoked ? (
                                    <Badge variant="error">Revoked</Badge>
                                  ) : exhausted ? (
                                    <Badge variant="secondary">Exhausted</Badge>
                                  ) : (
                                    <Badge variant="success">Active</Badge>
                                  )}
                                </Table.Cell>
                                <Table.Cell className="font-mono text-xs">
                                  {inv.usedCount} / {inv.maxUses}
                                </Table.Cell>
                                <Table.Cell className="text-xs text-kumo-subtle">
                                  {inv.note || "—"}
                                </Table.Cell>
                                <Table.Cell className="text-xs">
                                  {inv.redemptions.length === 0 ? (
                                    <span className="text-kumo-subtle">Unused</span>
                                  ) : (
                                    <div className="space-y-0.5">
                                      {inv.redemptions.map((r) => (
                                        <div key={r.userId} className="font-mono text-[11px]">
                                          {r.email}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </Table.Cell>
                                <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                                  {formatDateTime(inv.createdAt)}
                                </Table.Cell>
                                <Table.Cell className="text-right">
                                  {!inv.isRevoked && (
                                    <Button
                                      size="sm"
                                      variant="secondary-destructive"
                                      onClick={() => handleRevokeInvite(inv)}
                                    >
                                      Revoke
                                    </Button>
                                  )}
                                </Table.Cell>
                              </Table.Row>
                            );
                          })}
                        </Table.Body>
                      </Table>
                    </div>
                  )}
                </LayerCard>
              </div>
            )}

            {tab === "configs" && (
              <div className="space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <Input
                    placeholder="Filter by owner, device label, or common name..."
                    value={configSearch}
                    onChange={(e) => setConfigSearch(e.target.value)}
                    className="sm:w-80"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<PlusIcon size={15} weight="bold" />}
                    onClick={() => {
                      setConfigTargetUserId(user.id);
                      setConfigLabel("");
                      setConfigModalOpen(true);
                    }}
                  >
                    Create Unlimited Config
                  </Button>
                </div>

                <LayerCard className="overflow-hidden">
                  {filteredConfigs.length === 0 ? (
                    <Empty
                      icon={<ShieldCheckIcon size={40} />}
                      title="No VPN configurations found"
                      description="Create a configuration for yourself or any authorized member."
                    />
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <Table.Header>
                          <Table.Row>
                            <Table.Head>Device / CN</Table.Head>
                            <Table.Head>Owner</Table.Head>
                            <Table.Head>Status</Table.Head>
                            <Table.Head>Tunnel</Table.Head>
                            <Table.Head>Total Traffic</Table.Head>
                            <Table.Head>Created</Table.Head>
                            <Table.Head className="text-right">Actions</Table.Head>
                          </Table.Row>
                        </Table.Header>
                        <Table.Body>
                          {filteredConfigs.map((cfg) => (
                            <Table.Row key={cfg.id}>
                              <Table.Cell>
                                <div className="font-medium text-kumo-strong">{cfg.label}</div>
                                <div className="mt-0.5">
                                  <ClipboardText text={cfg.commonName} size="sm" />
                                </div>
                              </Table.Cell>
                              <Table.Cell>
                                <button
                                  type="button"
                                  onClick={() => setDetailUserId(cfg.userId)}
                                  className="text-left hover:underline cursor-pointer"
                                >
                                  <div className="text-sm font-medium text-kumo-strong">
                                    {cfg.ownerName}
                                  </div>
                                  <div className="text-xs font-mono text-kumo-subtle">
                                    {cfg.ownerEmail}
                                  </div>
                                </button>
                              </Table.Cell>
                              <Table.Cell>
                                {cfg.status === "active" ? (
                                  <Badge variant="success">Active</Badge>
                                ) : (
                                  <div className="space-y-0.5">
                                    <Badge variant="secondary">Revoked</Badge>
                                    {cfg.revokedReason && (
                                      <div className="text-[11px] text-kumo-subtle">
                                        {cfg.revokedReason}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </Table.Cell>
                              <Table.Cell className="text-xs">
                                {cfg.isOnline ? (
                                  <div>
                                    <span className="inline-flex items-center gap-1.5 font-medium text-kumo-success">
                                      <span className="size-2 rounded-full bg-kumo-success" />
                                      Online
                                    </span>
                                    <div className="font-mono text-kumo-subtle">
                                      {cfg.virtualAddress}
                                    </div>
                                  </div>
                                ) : (
                                  <span className="text-kumo-subtle">Offline</span>
                                )}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs">
                                <div>↓ {formatBytes(cfg.totalRx)}</div>
                                <div className="text-kumo-subtle">↑ {formatBytes(cfg.totalTx)}</div>
                              </Table.Cell>
                              <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                                {formatDateTime(cfg.createdAt)}
                              </Table.Cell>
                              <Table.Cell className="text-right">
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  {cfg.status === "active" && (
                                    <>
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        icon={<DownloadSimpleIcon size={14} />}
                                        onClick={() => {
                                          window.location.href = `/api/vpn/${cfg.id}/download`;
                                        }}
                                      >
                                        .ovpn
                                      </Button>
                                      {cfg.isOnline && (
                                        <Button
                                          size="sm"
                                          variant="secondary"
                                          onClick={() =>
                                            handleKickConfig(cfg.id, cfg.commonName)
                                          }
                                        >
                                          Kick
                                        </Button>
                                      )}
                                      <Button
                                        size="sm"
                                        variant="secondary-destructive"
                                        icon={<TrashIcon size={14} />}
                                        onClick={() => setRevokeConfigTarget(cfg)}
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
              </div>
            )}

            {tab === "audit" && (
              <LayerCard className="overflow-hidden">
                <div className="overflow-x-auto">
                  <Table>
                    <Table.Header>
                      <Table.Row>
                        <Table.Head>Timestamp</Table.Head>
                        <Table.Head>Action</Table.Head>
                        <Table.Head>Actor</Table.Head>
                        <Table.Head>Details</Table.Head>
                        <Table.Head>IP</Table.Head>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {auditLogs.map((log) => (
                        <Table.Row key={log.id}>
                          <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                            {formatDateTime(log.createdAt)}
                          </Table.Cell>
                          <Table.Cell>
                            <Badge variant="outline">{log.action}</Badge>
                          </Table.Cell>
                          <Table.Cell className="text-xs">
                            {log.actorEmail ? (
                              <div>
                                <div className="font-medium text-kumo-strong">
                                  {log.actorName}
                                </div>
                                <div className="font-mono text-kumo-subtle">
                                  {log.actorEmail}
                                </div>
                              </div>
                            ) : (
                              <span className="text-kumo-subtle">Anonymous / System</span>
                            )}
                          </Table.Cell>
                          <Table.Cell className="font-mono text-[11px] text-kumo-subtle max-w-sm truncate">
                            {JSON.stringify(log.metadata)}
                          </Table.Cell>
                          <Table.Cell className="font-mono text-xs text-kumo-subtle">
                            {log.ipAddress || "—"}
                          </Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table>
                </div>
              </LayerCard>
            )}
          </>
        )}
      </div>

      {/* Ban User Modal */}
      <Dialog.Root
        role="alertdialog"
        open={Boolean(banTarget)}
        onOpenChange={(open) => {
          if (!open && !banSubmitting) setBanTarget(null);
        }}
      >
        <Dialog size="base" className="p-6">
          <Dialog.Title className="text-lg font-semibold text-kumo-strong">
            Ban Member Account
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
            Banning <strong className="text-kumo-strong">{banTarget?.email}</strong>{" "}
            immediately revokes all of their active VPN certificates and terminates live
            tunnels.
          </Dialog.Description>
          <div className="mt-4 space-y-4">
            <Banner
              variant="error"
              title="Immediate Certificate Revocation"
              description={`${banTarget?.activeConfigs ?? 0} active VPN configuration(s) will be permanently revoked.`}
            />
            <Input
              label="Ban Reason (Optional)"
              placeholder="e.g. Acceptable use violation"
              value={banReason}
              onChange={(e) => setBanReason(e.target.value)}
            />
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                variant="secondary"
                disabled={banSubmitting}
                onClick={() => setBanTarget(null)}
              >
                Cancel
              </Button>
              <Button variant="destructive" loading={banSubmitting} onClick={handleBanUser}>
                Ban User &amp; Revoke VPNs
              </Button>
            </div>
          </div>
        </Dialog>
      </Dialog.Root>

      {/* Create Invite Code Modal */}
      <Dialog.Root open={inviteOpen} onOpenChange={setInviteOpen}>
        <Dialog size="base" className="p-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Dialog.Title className="text-lg font-semibold text-kumo-strong">
                Create Invite Code
              </Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                Generate a single-use or multi-use lifetime authorization code.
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

          <form onSubmit={handleCreateInvite} className="space-y-4">
            <Input
              label="Custom Code (Optional)"
              placeholder="Leave blank to auto-generate (e.g. VPN-XXXX-XXXX)"
              value={inviteCodeInput}
              onChange={(e) => setInviteCodeInput(e.target.value.toUpperCase())}
            />
            <Input
              label="Max Redemptions"
              type="number"
              min={1}
              max={1000}
              value={inviteMaxUses}
              onChange={(e) => setInviteMaxUses(e.target.value)}
              description="Number of unique users who can redeem this code."
            />
            <Input
              label="Note / Label (Optional)"
              placeholder="e.g. Batch 1, Research Group"
              value={inviteNote}
              onChange={(e) => setInviteNote(e.target.value)}
            />
            <div className="flex items-center justify-end gap-2 pt-2">
              <Dialog.Close
                render={(props) => (
                  <Button {...props} type="button" variant="secondary">
                    Cancel
                  </Button>
                )}
              />
              <Button type="submit" variant="primary" loading={inviteSubmitting}>
                Create Invite Code
              </Button>
            </div>
          </form>
        </Dialog>
      </Dialog.Root>

      {/* Admin Create Unlimited VPN Config Modal */}
      <Dialog.Root open={configModalOpen} onOpenChange={setConfigModalOpen}>
        <Dialog size="base" className="p-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Dialog.Title className="text-lg font-semibold text-kumo-strong">
                Provision VPN Configuration
              </Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">
                Create an unlimited VPN profile for your account or assign one to a member.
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

          <form onSubmit={handleAdminCreateConfig} className="space-y-4">
            <Select
              label="Target User"
              hideLabel={false}
              value={configTargetUserId}
              onValueChange={(v) => {
                if (v) setConfigTargetUserId(v);
              }}
              items={userSelectItems}
            />
            <Input
              label="Device / Config Label"
              placeholder="e.g. Lab Workstation, Server Tunnel"
              value={configLabel}
              onChange={(e) => setConfigLabel(e.target.value)}
              required
            />
            <div className="flex items-center justify-end gap-2 pt-2">
              <Dialog.Close
                render={(props) => (
                  <Button {...props} type="button" variant="secondary">
                    Cancel
                  </Button>
                )}
              />
              <Button type="submit" variant="primary" loading={configSubmitting}>
                Generate &amp; Download
              </Button>
            </div>
          </form>
        </Dialog>
      </Dialog.Root>

      {/* Revoke Config Confirmation Modal */}
      <Dialog.Root
        role="alertdialog"
        open={Boolean(revokeConfigTarget)}
        onOpenChange={(open) => {
          if (!open && !revokingConfig) setRevokeConfigTarget(null);
        }}
      >
        <Dialog size="base" className="p-6">
          <Dialog.Title className="text-lg font-semibold text-kumo-strong">
            Revoke User VPN Configuration?
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            Revoking{" "}
            <strong className="text-kumo-strong">{revokeConfigTarget?.label}</strong> (
            <span className="font-mono">{revokeConfigTarget?.commonName}</span>) owned by{" "}
            <span className="font-mono">{revokeConfigTarget?.ownerEmail}</span> will
            invalidate its certificate immediately and terminate any active tunnel.
          </Dialog.Description>
          <div className="mt-6 flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              disabled={revokingConfig}
              onClick={() => setRevokeConfigTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={revokingConfig}
              onClick={handleAdminRevokeConfig}
            >
              Revoke Configuration
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
      <UserDetailsDialog
        userId={detailUserId}
        open={Boolean(detailUserId)}
        onOpenChange={(open) => {
          if (!open) setDetailUserId(null);
        }}
        onAuthorizeUser={handleAuthorizeUser}
        onUnbanUser={handleUnbanUser}
        onRequestBanUser={(u) => {
          setBanReason("");
          setBanTarget(u);
        }}
        onRequestCreateConfig={(targetId) => {
          setConfigTargetUserId(targetId);
          setConfigLabel("");
          setConfigModalOpen(true);
        }}
        onKickConfig={handleKickConfig}
        onRequestRevokeConfig={(cfg) => setRevokeConfigTarget(cfg)}
        refreshSignal={detailRefreshSignal}
      />
    </PortalShell>
  );
}
