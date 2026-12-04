"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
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
  Surface,
  Table,
  Tabs,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  DownloadSimpleIcon,
  GlobeHemisphereWestIcon,
  KeyIcon,
  PlugsIcon,
  PlusIcon,
  ProhibitIcon,
  ShieldCheckIcon,
  TrashIcon,
  UserCheckIcon,
  XIcon,
} from "@phosphor-icons/react";
import {
  formatBytes,
  formatDateTime,
  formatDateTimeWithSeconds,
  formatDuration,
} from "@/lib/format";

export interface UserDetailPayload {
  user: {
    id: string;
    firebaseUid: string;
    email: string;
    domain: string;
    fullName: string;
    photoUrl: string | null;
    role: "admin" | "user";
    status: "pending_invite" | "authorized" | "banned";
    banReason: string | null;
    bannedAt: string | null;
    authorizedAt: string | null;
    createdAt: string;
    lastLoginAt: string;
    inviteCode: string | null;
    inviteNote: string | null;
    inviteRedeemedAt: string | null;
  };
  stats: {
    totalRx: number;
    totalTx: number;
    activeConfigs: number;
    revokedConfigs: number;
    totalConfigs: number;
    onlineTunnels: number;
    totalSessions: number;
    totalConnectedSeconds: number;
    totalDnsQueries: number;
    uniqueDomains: number;
    lastDnsAt: string | null;
  };
  configs: Array<{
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
  }>;
  sessions: Array<{
    id: string;
    vpnConfigId: string;
    configLabel: string;
    commonName: string;
    realAddress: string | null;
    virtualAddress: string | null;
    cipher: string | null;
    connectedSince: string;
    lastSeenAt: string;
    disconnectedAt: string | null;
    isActive: boolean;
    bytesRx: number;
    bytesTx: number;
  }>;
  observedIps: Array<{
    ip: string;
    sessionCount: number;
    lastSeenAt: string;
  }>;
  availableDnsTypes: string[];
  topDomains: Array<{
    domain: string;
    hitCount: number;
    lastQueriedAt: string;
    queryTypes: string[];
    devices: string[];
  }>;
  dnsQueries: Array<{
    id: string;
    domain: string;
    queryType: string;
    clientIp: string;
    commonName: string | null;
    configLabel: string | null;
    queriedAt: string;
  }>;
  auditLogs: Array<{
    id: string;
    action: string;
    targetType: string | null;
    targetId: string | null;
    metadata: Record<string, unknown>;
    ipAddress: string | null;
    createdAt: string;
    actorName: string | null;
    actorEmail: string | null;
  }>;
}

interface UserDetailsDialogProps {
  userId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAuthorizeUser: (user: { id: string; email: string }) => Promise<void>;
  onUnbanUser: (user: { id: string; email: string }) => Promise<void>;
  onRequestBanUser: (user: { id: string; email: string; activeConfigs: number }) => void;
  onRequestCreateConfig: (userId: string) => void;
  onKickConfig: (configId: string, commonName: string) => Promise<void>;
  onRequestRevokeConfig: (config: {
    id: string;
    label: string;
    commonName: string;
    ownerEmail: string;
  }) => void;
  refreshSignal: number;
}

export function UserDetailsDialog({
  userId,
  open,
  onOpenChange,
  onAuthorizeUser,
  onUnbanUser,
  onRequestBanUser,
  onRequestCreateConfig,
  onKickConfig,
  onRequestRevokeConfig,
  refreshSignal,
}: UserDetailsDialogProps) {
  const [detailTab, setDetailTab] = useState("dns");
  const [data, setData] = useState<UserDetailPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [dnsSearchInput, setDnsSearchInput] = useState("");
  const [debouncedDnsSearch, setDebouncedDnsSearch] = useState("");
  const [dnsType, setDnsType] = useState("ALL");
  const [dnsConfigId, setDnsConfigId] = useState("ALL");
  const [dnsLimit, setDnsLimit] = useState("150");

  // Reset filters when switching target user
  useEffect(() => {
    if (!open) return;
    setDetailTab("dns");
    setDnsSearchInput("");
    setDebouncedDnsSearch("");
    setDnsType("ALL");
    setDnsConfigId("ALL");
    setDnsLimit("150");
    setData(null);
    setError(null);
  }, [userId, open]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedDnsSearch(dnsSearchInput.trim());
    }, 220);
    return () => clearTimeout(timer);
  }, [dnsSearchInput]);

  const fetchDetails = useCallback(
    async (silent = false, signal?: AbortSignal) => {
      if (!userId || !open) return;
      if (!silent) setLoading(true);
      else setRefreshing(true);
      setError(null);

      try {
        const params = new URLSearchParams();
        if (debouncedDnsSearch) params.set("dnsSearch", debouncedDnsSearch);
        if (dnsType !== "ALL") params.set("dnsType", dnsType);
        if (dnsConfigId !== "ALL") params.set("dnsConfigId", dnsConfigId);
        params.set("dnsLimit", dnsLimit);

        const res = await fetch(`/api/admin/users/${userId}?${params.toString()}`, {
          cache: "no-store",
          signal,
        });
        const json = (await res.json().catch(() => ({}))) as UserDetailPayload & {
          error?: string;
        };
        if (!res.ok || !json.user) {
          setError(json.error || "Unable to load user details.");
          return;
        }
        setData(json);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError("Network error while loading user details.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [userId, open, debouncedDnsSearch, dnsType, dnsConfigId, dnsLimit]
  );

  useEffect(() => {
    if (!open || !userId) return;
    const controller = new AbortController();
    fetchDetails(Boolean(data), controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, userId, debouncedDnsSearch, dnsType, dnsConfigId, dnsLimit, refreshSignal]);

  const dnsTypeItems = useMemo(() => {
    const map: Record<string, string> = { ALL: "All Query Types" };
    for (const t of data?.availableDnsTypes || []) {
      map[t] = t;
    }
    return map;
  }, [data?.availableDnsTypes]);

  const dnsConfigItems = useMemo(() => {
    const map: Record<string, string> = { ALL: "All Devices" };
    for (const cfg of data?.configs || []) {
      map[cfg.id] = `${cfg.label} (${cfg.commonName})`;
    }
    return map;
  }, [data?.configs]);

  const dnsLimitItems = useMemo(
    () => ({
      "150": "Latest 150",
      "300": "Latest 300",
      "500": "Latest 500",
    }),
    []
  );

  const initials = useMemo(() => {
    if (!data?.user.fullName) return "?";
    return data.user.fullName
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || "")
      .join("");
  }, [data?.user.fullName]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog
        size="xl"
        className="w-[95vw] sm:w-[92vw] max-w-5xl max-h-[90vh] overflow-y-auto p-5 sm:p-6"
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            {data?.user.photoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={data.user.photoUrl}
                alt={data.user.fullName}
                className="size-11 rounded-full border border-kumo-hairline object-cover shrink-0"
                referrerPolicy="no-referrer"
              />
            ) : (
              <div className="flex size-11 shrink-0 items-center justify-center rounded-full border border-kumo-hairline bg-kumo-elevated text-sm font-semibold text-kumo-strong">
                {initials}
              </div>
            )}
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="text-lg font-semibold text-kumo-strong truncate">
                  {data?.user.fullName || "Member Details"}
                </Dialog.Title>
                {data?.user.role === "admin" && <Badge variant="info">Admin</Badge>}
                {data?.user.status === "authorized" ? (
                  <Badge variant="success">Authorized</Badge>
                ) : data?.user.status === "pending_invite" ? (
                  <Badge variant="warning">Pending Invite</Badge>
                ) : data?.user.status === "banned" ? (
                  <Badge variant="error">Banned</Badge>
                ) : null}
              </div>
              <Dialog.Description className="text-xs font-mono text-kumo-subtle truncate">
                {data?.user.email || "Loading user profile, traffic, sessions, and DNS history..."}
              </Dialog.Description>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              onClick={() => fetchDetails(true)}
              icon={<ArrowClockwiseIcon size={14} />}
            >
              Refresh
            </Button>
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
        </div>

        {error && (
          <Banner variant="error" title="Error loading details" description={error} className="mb-4" />
        )}

        {loading && !data ? (
          <div className="py-16 text-center text-sm text-kumo-subtle">
            Loading user profile, VPN sessions, and DNS query history...
          </div>
        ) : data ? (
          <div className="space-y-5">
            {data.user.status === "banned" && (
              <Banner
                variant="error"
                title={`Account Banned${data.user.bannedAt ? ` (${formatDateTime(data.user.bannedAt)})` : ""}`}
                description={data.user.banReason || "Suspended by an administrator."}
              />
            )}

            {/* Quick admin actions + Profile Metadata */}
            <Surface className="rounded-lg border border-kumo-hairline bg-kumo-elevated p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-hairline pb-3">
                <span className="text-xs font-medium uppercase tracking-wider text-kumo-subtle">
                  Account Profile &amp; Controls
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {data.user.status !== "banned" && (
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<PlusIcon size={14} />}
                      onClick={() => onRequestCreateConfig(data.user.id)}
                    >
                      Provision Config
                    </Button>
                  )}
                  {data.user.status === "pending_invite" && (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<UserCheckIcon size={14} />}
                      onClick={() => onAuthorizeUser({ id: data.user.id, email: data.user.email })}
                    >
                      Authorize
                    </Button>
                  )}
                  {data.user.role !== "admin" && data.user.status !== "banned" && (
                    <Button
                      size="sm"
                      variant="secondary-destructive"
                      icon={<ProhibitIcon size={14} />}
                      onClick={() =>
                        onRequestBanUser({
                          id: data.user.id,
                          email: data.user.email,
                          activeConfigs: data.stats.activeConfigs,
                        })
                      }
                    >
                      Ban User
                    </Button>
                  )}
                  {data.user.status === "banned" && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onUnbanUser({ id: data.user.id, email: data.user.email })}
                    >
                      Unban User
                    </Button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <div className="text-kumo-subtle">Joined</div>
                  <div className="mt-0.5 font-medium text-kumo-strong">
                    {formatDateTime(data.user.createdAt)}
                  </div>
                </div>
                <div>
                  <div className="text-kumo-subtle">Authorized</div>
                  <div className="mt-0.5 font-medium text-kumo-strong">
                    {formatDateTime(data.user.authorizedAt)}
                  </div>
                </div>
                <div>
                  <div className="text-kumo-subtle">Last Portal Login</div>
                  <div className="mt-0.5 font-medium text-kumo-strong">
                    {formatDateTime(data.user.lastLoginAt)}
                  </div>
                </div>
                <div>
                  <div className="text-kumo-subtle">Invite Code</div>
                  <div className="mt-0.5 font-mono text-kumo-strong">
                    {data.user.inviteCode || (data.user.role === "admin" ? "Root Admin" : "—")}
                    {data.user.inviteNote && (
                      <span className="ml-1 font-sans text-kumo-subtle">
                        ({data.user.inviteNote})
                      </span>
                    )}
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <div className="text-kumo-subtle">Portal User ID / Firebase UID</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-kumo-default">
                    <span>{data.user.id}</span>
                    <span className="text-kumo-subtle">·</span>
                    <span>{data.user.firebaseUid}</span>
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <div className="text-kumo-subtle">
                    Observed Client Public IPs ({data.observedIps.length})
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {data.observedIps.length === 0 ? (
                      <span className="text-kumo-subtle">No VPN connections recorded yet</span>
                    ) : (
                      data.observedIps.map((item) => (
                        <Badge key={item.ip} variant="outline">
                          <span className="font-mono">{item.ip}</span>
                          <span className="ml-1 text-kumo-subtle">×{item.sessionCount}</span>
                        </Badge>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </Surface>

            {/* 4 KPI Summary Cards */}
            <Grid variant="4up" gap="base">
              <LayerCard>
                <LayerCard.Primary className="p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-kumo-subtle">
                    <span>Online Tunnels</span>
                    <PlugsIcon size={14} className="text-kumo-brand" />
                  </div>
                  <div className="text-xl font-semibold text-kumo-strong">
                    {data.stats.onlineTunnels}
                  </div>
                  <div className="text-xs text-kumo-subtle">
                    {data.stats.totalSessions} total sessions
                  </div>
                </LayerCard.Primary>
              </LayerCard>

              <LayerCard>
                <LayerCard.Primary className="p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-kumo-subtle">
                    <span>VPN Configs</span>
                    <KeyIcon size={14} className="text-kumo-brand" />
                  </div>
                  <div className="text-xl font-semibold text-kumo-strong">
                    {data.stats.activeConfigs}{" "}
                    <span className="text-xs font-normal text-kumo-subtle">
                      / {data.stats.totalConfigs} total
                    </span>
                  </div>
                  <div className="text-xs text-kumo-subtle">
                    {data.stats.revokedConfigs} revoked
                  </div>
                </LayerCard.Primary>
              </LayerCard>

              <LayerCard>
                <LayerCard.Primary className="p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-kumo-subtle">
                    <span>Traffic &amp; Time</span>
                    <ShieldCheckIcon size={14} className="text-kumo-brand" />
                  </div>
                  <div className="text-xl font-semibold text-kumo-strong">
                    {formatBytes(data.stats.totalRx + data.stats.totalTx)}
                  </div>
                  <div className="text-xs font-mono text-kumo-subtle">
                    ↓ {formatBytes(data.stats.totalRx)} · ↑ {formatBytes(data.stats.totalTx)} ·{" "}
                    {formatDuration(data.stats.totalConnectedSeconds)}
                  </div>
                </LayerCard.Primary>
              </LayerCard>

              <LayerCard>
                <LayerCard.Primary className="p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-kumo-subtle">
                    <span>DNS Queries</span>
                    <GlobeHemisphereWestIcon size={14} className="text-kumo-brand" />
                  </div>
                  <div className="text-xl font-semibold text-kumo-strong">
                    {data.stats.totalDnsQueries.toLocaleString()}
                  </div>
                  <div className="text-xs text-kumo-subtle">
                    {data.stats.uniqueDomains.toLocaleString()} unique domains
                  </div>
                </LayerCard.Primary>
              </LayerCard>
            </Grid>

            {/* Sub-tabs */}
            <Tabs
              variant="underline"
              value={detailTab}
              onValueChange={setDetailTab}
              tabs={[
                { value: "dns", label: `DNS Query History (${data.stats.totalDnsQueries})` },
                { value: "configs", label: `VPN Configs (${data.configs.length})` },
                { value: "sessions", label: `Session & IP History (${data.stats.totalSessions})` },
                { value: "audit", label: `Audit & Logins (${data.auditLogs.length})` },
              ]}
            />

            {detailTab === "dns" && (
              <div className="space-y-4">
                {/* Top Queried Domains */}
                {data.topDomains.length > 0 && (
                  <Surface className="rounded-lg border border-kumo-hairline bg-kumo-base p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wider text-kumo-subtle">
                        Top Queried Domains (Click to Filter)
                      </span>
                      {dnsSearchInput && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setDnsSearchInput("")}
                        >
                          Clear Filter
                        </Button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {data.topDomains.map((td) => {
                        const isSelected =
                          dnsSearchInput.trim().toLowerCase() === td.domain.toLowerCase();
                        return (
                          <button
                            key={td.domain}
                            type="button"
                            onClick={() =>
                              setDnsSearchInput(isSelected ? "" : td.domain)
                            }
                            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors cursor-pointer ${
                              isSelected
                                ? "border-kumo-brand bg-kumo-brand/10 text-kumo-strong font-medium"
                                : "border-kumo-hairline bg-kumo-elevated text-kumo-default hover:bg-kumo-tint"
                            }`}
                            title={`Types: ${td.queryTypes.join(", ")} · Last: ${formatDateTimeWithSeconds(td.lastQueriedAt)}`}
                          >
                            <span className="font-mono">{td.domain}</span>
                            <span className="rounded bg-kumo-recessed px-1.5 py-0.5 font-mono text-[10px] text-kumo-subtle">
                              {td.hitCount}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </Surface>
                )}

                {/* Search & Filters */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
                  <div className="sm:col-span-5">
                    <Input
                      aria-label="Filter domain"
                      placeholder="Filter domain (e.g. youtube.com, ub.ac.id)..."
                      value={dnsSearchInput}
                      onChange={(e) => setDnsSearchInput(e.target.value)}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <Select
                      aria-label="DNS Query Type"
                      value={dnsType}
                      onValueChange={(v) => setDnsType(v || "ALL")}
                      items={dnsTypeItems}
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <Select
                      aria-label="VPN Device"
                      value={dnsConfigId}
                      onValueChange={(v) => setDnsConfigId(v || "ALL")}
                      items={dnsConfigItems}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <Select
                      aria-label="DNS Limit"
                      value={dnsLimit}
                      onValueChange={(v) => setDnsLimit(v || "150")}
                      items={dnsLimitItems}
                    />
                  </div>
                </div>

                <LayerCard className="overflow-hidden">
                  {data.dnsQueries.length === 0 ? (
                    <Empty
                      icon={<GlobeHemisphereWestIcon size={38} />}
                      title="No DNS queries match this view"
                      description="DNS queries made through the OpenVPN gateway DNS resolver (10.8.0.1) are recorded per tunnel session and appear here."
                    />
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <Table.Header>
                          <Table.Row>
                            <Table.Head>Timestamp</Table.Head>
                            <Table.Head>Queried Domain</Table.Head>
                            <Table.Head>Type</Table.Head>
                            <Table.Head>Device / CN</Table.Head>
                            <Table.Head>Tunnel IP</Table.Head>
                          </Table.Row>
                        </Table.Header>
                        <Table.Body>
                          {data.dnsQueries.map((q) => (
                            <Table.Row key={q.id}>
                              <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                                {formatDateTimeWithSeconds(q.queriedAt)}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs text-kumo-strong max-w-md break-all">
                                {q.domain}
                              </Table.Cell>
                              <Table.Cell>
                                <Badge variant="outline">{q.queryType}</Badge>
                              </Table.Cell>
                              <Table.Cell className="text-xs">
                                <div className="font-medium text-kumo-strong">
                                  {q.configLabel || q.commonName || "—"}
                                </div>
                                {q.commonName && q.configLabel && (
                                  <div className="font-mono text-[11px] text-kumo-subtle">
                                    {q.commonName}
                                  </div>
                                )}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs text-kumo-subtle">
                                {q.clientIp}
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

            {detailTab === "configs" && (
              <LayerCard className="overflow-hidden">
                {data.configs.length === 0 ? (
                  <Empty
                    icon={<KeyIcon size={38} />}
                    title="No VPN configurations"
                    description="This user has not created or been assigned any OpenVPN configurations yet."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <Table.Header>
                        <Table.Row>
                          <Table.Head>Device / Common Name</Table.Head>
                          <Table.Head>Status</Table.Head>
                          <Table.Head>Tunnel</Table.Head>
                          <Table.Head>Traffic</Table.Head>
                          <Table.Head>Created / Revoked</Table.Head>
                          <Table.Head className="text-right">Actions</Table.Head>
                        </Table.Row>
                      </Table.Header>
                      <Table.Body>
                        {data.configs.map((cfg) => (
                          <Table.Row key={cfg.id}>
                            <Table.Cell>
                              <div className="font-medium text-kumo-strong">{cfg.label}</div>
                              <div className="mt-0.5">
                                <ClipboardText text={cfg.commonName} size="sm" />
                              </div>
                              {cfg.certSerial && (
                                <div className="mt-0.5 font-mono text-[10px] text-kumo-subtle">
                                  SN: {cfg.certSerial}
                                </div>
                              )}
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
                                <div className="space-y-0.5">
                                  <span className="inline-flex items-center gap-1.5 font-medium text-kumo-success">
                                    <span className="size-2 rounded-full bg-kumo-success" />
                                    Online
                                  </span>
                                  <div className="font-mono text-kumo-subtle">
                                    {cfg.virtualAddress}
                                  </div>
                                  {cfg.realAddress && (
                                    <div className="font-mono text-[11px] text-kumo-subtle">
                                      {cfg.realAddress}
                                    </div>
                                  )}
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
                              <div>{formatDateTime(cfg.createdAt)}</div>
                              {cfg.revokedAt && (
                                <div className="text-[11px]">
                                  Revoked: {formatDateTime(cfg.revokedAt)}
                                </div>
                              )}
                            </Table.Cell>
                            <Table.Cell className="text-right">
                              {cfg.status === "active" && (
                                <div className="inline-flex items-center justify-end gap-1.5">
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
                                      onClick={() => onKickConfig(cfg.id, cfg.commonName)}
                                    >
                                      Kick
                                    </Button>
                                  )}
                                  <Button
                                    size="sm"
                                    variant="secondary-destructive"
                                    icon={<TrashIcon size={14} />}
                                    onClick={() =>
                                      onRequestRevokeConfig({
                                        id: cfg.id,
                                        label: cfg.label,
                                        commonName: cfg.commonName,
                                        ownerEmail: data.user.email,
                                      })
                                    }
                                  >
                                    Revoke
                                  </Button>
                                </div>
                              )}
                            </Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table>
                  </div>
                )}
              </LayerCard>
            )}

            {detailTab === "sessions" && (
              <LayerCard className="overflow-hidden">
                {data.sessions.length === 0 ? (
                  <Empty
                    icon={<PlugsIcon size={38} />}
                    title="No VPN sessions recorded"
                    description="Historical and active OpenVPN connections for this user appear here."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <Table.Header>
                        <Table.Row>
                          <Table.Head>Device / CN</Table.Head>
                          <Table.Head>State</Table.Head>
                          <Table.Head>Tunnel IP</Table.Head>
                          <Table.Head>Client Public IP</Table.Head>
                          <Table.Head>Connected</Table.Head>
                          <Table.Head>Duration</Table.Head>
                          <Table.Head>Traffic</Table.Head>
                        </Table.Row>
                      </Table.Header>
                      <Table.Body>
                        {data.sessions.map((s) => {
                          const endMs = s.disconnectedAt
                            ? Date.parse(s.disconnectedAt)
                            : Date.now();
                          const durSec = Math.max(
                            0,
                            Math.floor((endMs - Date.parse(s.connectedSince)) / 1000)
                          );
                          return (
                            <Table.Row key={s.id}>
                              <Table.Cell className="text-xs">
                                <div className="font-medium text-kumo-strong">
                                  {s.configLabel}
                                </div>
                                <div className="font-mono text-[11px] text-kumo-subtle">
                                  {s.commonName}
                                </div>
                              </Table.Cell>
                              <Table.Cell>
                                {s.isActive ? (
                                  <Badge variant="success">Active</Badge>
                                ) : (
                                  <Badge variant="secondary">Ended</Badge>
                                )}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs">
                                {s.virtualAddress || "—"}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs text-kumo-subtle">
                                {s.realAddress || "—"}
                              </Table.Cell>
                              <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                                <div>{formatDateTimeWithSeconds(s.connectedSince)}</div>
                                {s.disconnectedAt && (
                                  <div className="text-[11px]">
                                    Ended: {formatDateTimeWithSeconds(s.disconnectedAt)}
                                  </div>
                                )}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs text-kumo-subtle">
                                {formatDuration(durSec)}
                              </Table.Cell>
                              <Table.Cell className="font-mono text-xs">
                                <div>↓ {formatBytes(s.bytesRx)}</div>
                                <div className="text-kumo-subtle">↑ {formatBytes(s.bytesTx)}</div>
                              </Table.Cell>
                            </Table.Row>
                          );
                        })}
                      </Table.Body>
                    </Table>
                  </div>
                )}
              </LayerCard>
            )}

            {detailTab === "audit" && (
              <LayerCard className="overflow-hidden">
                {data.auditLogs.length === 0 ? (
                  <Empty
                    icon={<ShieldCheckIcon size={38} />}
                    title="No audit events found"
                    description="Logins, VPN auto-logins, invite redemptions, and certificate actions appear here."
                  />
                ) : (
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
                        {data.auditLogs.map((log) => (
                          <Table.Row key={log.id}>
                            <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                              {formatDateTimeWithSeconds(log.createdAt)}
                            </Table.Cell>
                            <Table.Cell>
                              <Badge variant="outline">{log.action}</Badge>
                            </Table.Cell>
                            <Table.Cell className="text-xs font-mono text-kumo-subtle">
                              {log.actorEmail || "System"}
                            </Table.Cell>
                            <Table.Cell className="font-mono text-[11px] text-kumo-subtle max-w-sm break-all">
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
                )}
              </LayerCard>
            )}
          </div>
        ) : null}
      </Dialog>
    </Dialog.Root>
  );
}
