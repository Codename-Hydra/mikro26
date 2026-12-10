"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  Empty,
  Input,
  LayerCard,
  Table,
  Tabs,
  useKumoToastManager,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ShieldCheckIcon,
  TrashIcon,
  UserPlusIcon,
} from "@phosphor-icons/react";
import { formatDateTime, formatDateTimeWithSeconds } from "@/lib/format";

interface WhitelistEntry {
  id: string;
  email: string;
  role: "admin" | "user";
  note: string | null;
  addedByEmail: string | null;
  createdAt: string;
  userId: string | null;
  fullName: string | null;
  photoUrl: string | null;
  lastLoginAt: string | null;
  isPrimaryAdmin: boolean;
}

interface AuditLogEntry {
  id: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  createdAt: string;
  actorEmail: string | null;
  actorName: string | null;
}

export function WhitelistPanel({ currentUserEmail }: { currentUserEmail: string }) {
  const toast = useKumoToastManager();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [entries, setEntries] = useState<WhitelistEntry[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [allowedDomain, setAllowedDomain] = useState("student.ub.ac.id");

  const [emailInput, setEmailInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [roleInput, setRoleInput] = useState<"user" | "admin">("user");
  const [submitting, setSubmitting] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const loadWhitelist = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);

    try {
      const res = await fetch("/api/admin/whitelist", { cache: "no-store" });
      const data = (await res.json()) as {
        allowedDomain?: string;
        entries?: WhitelistEntry[];
        auditLogs?: AuditLogEntry[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to load whitelist.");
      }
      if (data.allowedDomain) setAllowedDomain(data.allowedDomain);
      setEntries(data.entries ?? []);
      setAuditLogs(data.auditLogs ?? []);
    } catch (err) {
      toastRef.current.add({
        title: "Whitelist load failed",
        description: err instanceof Error ? err.message : "Could not load whitelist.",
        variant: "error",
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadWhitelist(false);
  }, [loadWhitelist]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = emailInput.trim().toLowerCase();
    if (!email) return;

    setSubmitting(true);
    try {
      const res = await fetch("/api/admin/whitelist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          note: noteInput.trim() || undefined,
          role: roleInput,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Could not add email to whitelist.");
      }

      toastRef.current.add({
        title: "Email Whitelisted",
        description: `${email} is now authorized to sign in.`,
        variant: "success",
      });
      setEmailInput("");
      setNoteInput("");
      setRoleInput("user");
      await loadWhitelist(true);
    } catch (err) {
      toastRef.current.add({
        title: "Add failed",
        description: err instanceof Error ? err.message : "Could not add email.",
        variant: "error",
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async (entry: WhitelistEntry) => {
    setRemovingId(entry.id);
    try {
      const res = await fetch(`/api/admin/whitelist/${entry.id}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Could not remove email from whitelist.");
      }
      toastRef.current.add({
        title: "Access Removed",
        description: `${entry.email} can no longer access the portal.`,
        variant: "info",
      });
      await loadWhitelist(true);
    } catch (err) {
      toastRef.current.add({
        title: "Remove failed",
        description: err instanceof Error ? err.message : "Could not remove email.",
        variant: "error",
      });
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <LayerCard>
        <LayerCard.Secondary className="flex items-center justify-between px-6 py-4">
          <div className="flex items-center gap-2">
            <UserPlusIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Add Whitelisted Account
            </span>
          </div>
          <Badge variant="outline">@{allowedDomain} only</Badge>
        </LayerCard.Secondary>

        <LayerCard.Primary className="p-6">
          <form onSubmit={handleAdd} className="grid grid-cols-1 gap-4 md:grid-cols-12 md:items-end">
            <div className="md:col-span-5">
              <Input
                label="Institutional Email"
                type="email"
                placeholder={`name@${allowedDomain}`}
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                required
                disabled={submitting}
              />
            </div>

            <div className="md:col-span-3">
              <Input
                label="Note / Group (Optional)"
                placeholder="e.g. Lab Member"
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                disabled={submitting}
              />
            </div>

            <div className="md:col-span-2 space-y-1.5">
              <span className="block text-xs font-medium text-kumo-subtle">Role</span>
              <Tabs
                variant="segmented"
                size="sm"
                value={roleInput}
                onValueChange={(v) => setRoleInput(v as "user" | "admin")}
                tabs={[
                  { value: "user", label: "User" },
                  { value: "admin", label: "Admin" },
                ]}
              />
            </div>

            <div className="md:col-span-2">
              <Button
                type="submit"
                variant="primary"
                className="w-full justify-center"
                loading={submitting}
                icon={<UserPlusIcon size={15} weight="bold" />}
              >
                Add User
              </Button>
            </div>
          </form>
        </LayerCard.Primary>
      </LayerCard>

      <LayerCard className="overflow-hidden">
        <LayerCard.Secondary className="flex items-center justify-between px-6 py-4">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon size={17} className="text-kumo-brand" />
            <span className="text-sm font-semibold text-kumo-strong">
              Authorized Whitelist ({entries.length})
            </span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            loading={refreshing}
            icon={<ArrowClockwiseIcon size={14} />}
            onClick={() => void loadWhitelist(true)}
          >
            Refresh
          </Button>
        </LayerCard.Secondary>

        {loading ? (
          <div className="py-10 text-center text-sm text-kumo-subtle">
            Loading whitelisted institutional users...
          </div>
        ) : entries.length === 0 ? (
          <Empty
            icon={<ShieldCheckIcon size={36} />}
            title="No whitelisted users yet"
            description={`Add @${allowedDomain} accounts above to grant access without invite codes.`}
          />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Email</Table.Head>
                  <Table.Head>Role</Table.Head>
                  <Table.Head>Account Status</Table.Head>
                  <Table.Head>Note</Table.Head>
                  <Table.Head>Added</Table.Head>
                  <Table.Head className="text-right">Action</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {entries.map((entry) => {
                  const isSelf = entry.email.toLowerCase() === currentUserEmail.toLowerCase();
                  return (
                    <Table.Row key={entry.id}>
                      <Table.Cell>
                        <div className="font-mono text-xs font-medium text-kumo-strong">
                          {entry.email}
                        </div>
                        {entry.addedByEmail && (
                          <div className="text-[11px] text-kumo-subtle">
                            Added by {entry.addedByEmail}
                          </div>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        <Badge variant={entry.role === "admin" ? "info" : "secondary"}>
                          {entry.role === "admin" ? "Admin" : "User"}
                        </Badge>
                      </Table.Cell>
                      <Table.Cell className="text-xs">
                        {entry.userId ? (
                          <div>
                            <div className="font-medium text-kumo-strong">{entry.fullName}</div>
                            <div className="text-[11px] text-kumo-subtle">
                              Last login {formatDateTime(entry.lastLoginAt)}
                            </div>
                          </div>
                        ) : (
                          <Badge variant="outline">Pending First Login</Badge>
                        )}
                      </Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle">
                        {entry.note || "—"}
                      </Table.Cell>
                      <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                        {formatDateTime(entry.createdAt)}
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        <Button
                          size="sm"
                          variant="secondary-destructive"
                          disabled={entry.isPrimaryAdmin || isSelf || removingId === entry.id}
                          loading={removingId === entry.id}
                          icon={<TrashIcon size={14} />}
                          onClick={() => void handleRemove(entry)}
                        >
                          {entry.isPrimaryAdmin ? "Protected" : "Remove"}
                        </Button>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>

      <LayerCard className="overflow-hidden">
        <LayerCard.Secondary className="flex items-center justify-between px-6 py-4">
          <span className="text-sm font-semibold text-kumo-strong">
            Recent Access &amp; Control Audit Log
          </span>
          <Badge variant="outline">Latest {auditLogs.length}</Badge>
        </LayerCard.Secondary>
        <div className="max-h-[340px] overflow-y-auto overflow-x-auto">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Timestamp</Table.Head>
                <Table.Head>Action</Table.Head>
                <Table.Head>Actor</Table.Head>
                <Table.Head>Target / Details</Table.Head>
                <Table.Head>IP</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {auditLogs.map((log) => (
                <Table.Row key={log.id}>
                  <Table.Cell className="text-xs text-kumo-subtle whitespace-nowrap">
                    {formatDateTimeWithSeconds(log.createdAt)}
                  </Table.Cell>
                  <Table.Cell>
                    <Badge variant="outline">{log.action}</Badge>
                  </Table.Cell>
                  <Table.Cell className="text-xs">
                    {log.actorEmail ? (
                      <span className="font-mono text-kumo-strong">{log.actorEmail}</span>
                    ) : (
                      <span className="text-kumo-subtle">System</span>
                    )}
                  </Table.Cell>
                  <Table.Cell className="font-mono text-[11px] text-kumo-subtle max-w-sm truncate">
                    {log.targetId || JSON.stringify(log.metadata)}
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
    </div>
  );
}
