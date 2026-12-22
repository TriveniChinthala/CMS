import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Tag, Loader2, Building2, History as HistoryIcon } from "lucide-react";
import {
  fetchPlatformAppVersion,
  setPlatformAppVersion,
  fetchTenantAppVersions,
  fetchPlatformTenantVersionHistory,
  assignTenantAppVersion,
  clearTenantAppVersion,
  type AppVersionSource,
  type TenantVersionRow,
  type AppVersionHistoryItem,
  type CombinedVersionHistoryItem,
} from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useToast } from "@/hooks/use-toast";

const VERSION_RE = /^\d{2}R[1-4]\.\d+$/;

function SourceBadge({ source }: { source: string }) {
  let tone = "border-slate-200 bg-slate-50 text-slate-600";
  if (source === "manual") tone = "border-sky-200 bg-sky-50 text-sky-700";
  else if (source === "auto" || source === "system") tone = "border-violet-200 bg-violet-50 text-violet-700";
  return (
    <Badge variant="outline" className={tone}>
      {source}
    </Badge>
  );
}

function TenantBadge({ name }: { name: string }) {
  return (
    <Badge variant="outline" className="border-amber-200 bg-amber-50 text-amber-800 font-normal">
      <Building2 className="h-3 w-3 mr-1" />
      {name}
    </Badge>
  );
}

function formatWhen(iso: string) {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function AssignTenantVersionDialog({
  open,
  onOpenChange,
  tenant,
  systemHistory,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tenant: TenantVersionRow | null;
  systemHistory: AppVersionHistoryItem[];
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [mode, setMode] = useState<"manual" | "system">("system");
  const [version, setVersion] = useState("");
  const [systemHistoryId, setSystemHistoryId] = useState<string>("");
  const [notes, setNotes] = useState("");

  const reset = () => {
    setMode("system");
    setVersion("");
    setSystemHistoryId("");
    setNotes("");
  };

  const assignMut = useMutation({
    mutationFn: () => {
      if (!tenant) throw new Error("no_tenant");
      if (mode === "manual") {
        return assignTenantAppVersion(tenant.tenant_id, {
          mode: "manual",
          version: version.trim().replace(/^v/i, ""),
          notes: notes.trim() || undefined,
        });
      }
      return assignTenantAppVersion(tenant.tenant_id, {
        mode: "system",
        system_history_id: Number(systemHistoryId),
        notes: notes.trim() || undefined,
      });
    },
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["platform", "app-version"] });
      qc.invalidateQueries({ queryKey: ["platform", "app-version", "tenants"] });
      qc.invalidateQueries({ queryKey: ["app-version"] });
      toast({
        title: "Tenant version assigned",
        description: `${tenant?.tenant_name} → ${res.assignment.display_label}`,
      });
      onOpenChange(false);
      reset();
    },
    onError: (err: Error) => {
      toast({
        title: "Could not assign version",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  const canSave =
    mode === "manual"
      ? VERSION_RE.test(version.trim().replace(/^v/i, ""))
      : Boolean(systemHistoryId);

  // Unique system versions (keep newest history id per version string).
  const systemOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: AppVersionHistoryItem[] = [];
    for (const row of systemHistory) {
      if (seen.has(row.version)) continue;
      seen.add(row.version);
      out.push(row);
    }
    return out;
  }, [systemHistory]);

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) reset();
        onOpenChange(v);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Assign tenant version</DialogTitle>
          <DialogDescription>
            {tenant
              ? `Set the application version shown to users of ${tenant.tenant_name}.`
              : "Select a tenant."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <RadioGroup
            value={mode}
            onValueChange={(v) => setMode(v as "manual" | "system")}
            className="space-y-2"
          >
            <label className="flex items-start gap-3 rounded-md border border-border p-3 cursor-pointer hover:bg-muted/40">
              <RadioGroupItem value="system" id="mode-system" className="mt-0.5" />
              <div>
                <div className="text-sm font-medium">Fetch system version</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Pick from platform versions created manually or via auto-sync / env.
                </p>
              </div>
            </label>
            <label className="flex items-start gap-3 rounded-md border border-border p-3 cursor-pointer hover:bg-muted/40">
              <RadioGroupItem value="manual" id="mode-manual" className="mt-0.5" />
              <div>
                <div className="text-sm font-medium">Create new version for tenant</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Enter a custom <code className="text-[10px]">YYRQ.N</code> only for this tenant.
                  Stored in that tenant&apos;s isolated history and shown on the platform timeline
                  with a tenant marker.
                </p>
              </div>
            </label>
          </RadioGroup>

          {mode === "system" ? (
            <div className="space-y-2">
              <Label>System version</Label>
              <Select value={systemHistoryId} onValueChange={setSystemHistoryId}>
                <SelectTrigger data-testid="select-system-version">
                  <SelectValue placeholder="Select a system version" />
                </SelectTrigger>
                <SelectContent>
                  {systemOptions.length === 0 ? (
                    <SelectItem value="__none" disabled>
                      No system versions yet
                    </SelectItem>
                  ) : (
                    systemOptions.map((row) => (
                      <SelectItem key={row.id} value={String(row.id)}>
                        {row.display_label} ({row.source})
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <div className="space-y-2">
              <Label htmlFor="tenant-manual-version">Version</Label>
              <Input
                id="tenant-manual-version"
                data-testid="input-tenant-manual-version"
                placeholder="26R3.2"
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                autoComplete="off"
              />
            </div>
          )}

          <div className="space-y-2">
            <Label htmlFor="tenant-version-notes">Notes (optional)</Label>
            <Textarea
              id="tenant-version-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              placeholder="Assigned for Wockhardt Q3 rollout"
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            data-testid="button-assign-tenant-version"
            disabled={!canSave || assignMut.isPending || !tenant}
            onClick={() => assignMut.mutate()}
          >
            {assignMut.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Assign version
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TenantHistoryDialog({
  open,
  onOpenChange,
  tenant,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tenant: TenantVersionRow | null;
}) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["platform", "app-version", "tenants", tenant?.tenant_id, "history"],
    queryFn: () => fetchPlatformTenantVersionHistory(tenant!.tenant_id),
    enabled: open && Boolean(tenant),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Tenant version history</DialogTitle>
          <DialogDescription>
            {tenant
              ? `Isolated history for ${tenant.tenant_name} only — other tenants are not included.`
              : "Select a tenant."}
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <Skeleton className="h-32 w-full" />
        ) : isError ? (
          <p className="text-sm text-destructive">Failed to load history.</p>
        ) : (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              Current:{" "}
              <span className="font-medium tabular-nums text-foreground">
                {data?.assignment?.display_label ??
                  `Platform default (${data?.platform_version?.display_label ?? "—"})`}
              </span>
              {data?.assignment?.assignment_mode && (
                <span className="ml-2">
                  <SourceBadge source={data.assignment.assignment_mode} />
                </span>
              )}
            </p>
            {!data?.history?.length ? (
              <p className="text-sm text-muted-foreground">No version assignments yet for this tenant.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Version</TableHead>
                    <TableHead>Mode</TableHead>
                    <TableHead>Notes</TableHead>
                    <TableHead>When</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.history.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="font-medium tabular-nums">
                        {row.display_label}
                      </TableCell>
                      <TableCell>
                        <SourceBadge source={row.assignment_mode} />
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm max-w-[10rem] truncate">
                        {row.notes ?? "—"}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm whitespace-nowrap">
                        {formatWhen(row.changed_at)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CombinedHistoryTable({ rows }: { rows: CombinedVersionHistoryItem[] }) {
  return (
    <div className="max-h-[26rem] overflow-auto rounded-md border">
      <Table>
      <TableHeader className="sticky top-0 bg-card z-10">
        <TableRow>
          <TableHead>Version</TableHead>
          <TableHead>Source</TableHead>
          <TableHead>Tenant</TableHead>
          <TableHead>Notes</TableHead>
          <TableHead>When</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.key}>
            <TableCell className="font-medium tabular-nums">{row.display_label}</TableCell>
            <TableCell>
              <SourceBadge source={row.source} />
              {row.scope === "tenant" && row.source === "manual" && (
                <span className="ml-1 text-[10px] text-muted-foreground">tenant-created</span>
              )}
              {row.scope === "tenant" && row.source === "system" && (
                <span className="ml-1 text-[10px] text-muted-foreground">fetched</span>
              )}
            </TableCell>
            <TableCell>
              {row.scope === "tenant" && row.tenant_name ? (
                <Link
                  to={`/platform-admin/tenants/${row.tenant_id}`}
                  className="inline-flex"
                >
                  <TenantBadge name={row.tenant_name} />
                </Link>
              ) : row.assigned_tenants.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {row.assigned_tenants.map((t) => (
                    <Link key={t.tenant_id} to={`/platform-admin/tenants/${t.tenant_id}`}>
                      <TenantBadge name={t.tenant_name} />
                    </Link>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">Platform</span>
              )}
            </TableCell>
            <TableCell className="text-muted-foreground text-sm max-w-xs truncate">
              {row.notes ?? "—"}
            </TableCell>
            <TableCell className="text-muted-foreground text-sm whitespace-nowrap">
              {formatWhen(row.changed_at)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
      </Table>
    </div>
  );
}

export default function PlatformAppVersionPage() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [version, setVersion] = useState("");
  const [notes, setNotes] = useState("");
  const [assignTenant, setAssignTenant] = useState<TenantVersionRow | null>(null);
  const [historyTenant, setHistoryTenant] = useState<TenantVersionRow | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ["platform", "app-version"],
    queryFn: fetchPlatformAppVersion,
  });

  const tenantsQ = useQuery({
    queryKey: ["platform", "app-version", "tenants"],
    queryFn: fetchTenantAppVersions,
  });

  const mutation = useMutation({
    mutationFn: setPlatformAppVersion,
    onSuccess: (res) => {
      qc.setQueryData(["platform", "app-version"], res);
      qc.invalidateQueries({ queryKey: ["app-version"] });
      qc.invalidateQueries({ queryKey: ["platform", "app-version", "tenants"] });
      setVersion("");
      setNotes("");
      toast({
        title: "System version updated",
        description: `Platform version is now ${res.current.display_label}.`,
      });
    },
    onError: (err: Error) => {
      toast({
        title: "Could not update version",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  const clearMut = useMutation({
    mutationFn: (tenantId: number) => clearTenantAppVersion(tenantId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["platform", "app-version"] });
      qc.invalidateQueries({ queryKey: ["platform", "app-version", "tenants"] });
      qc.invalidateQueries({ queryKey: ["app-version"] });
      toast({ title: "Cleared", description: "Tenant now uses the platform system version." });
    },
    onError: (err: Error) => {
      toast({ title: "Could not clear assignment", description: err.message, variant: "destructive" });
    },
  });

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = version.trim().replace(/^v/i, "");
    if (!VERSION_RE.test(cleaned)) {
      toast({
        title: "Invalid format",
        description: "Use YYRQ.N — e.g. 26R3.1 (year + R + quarter 1–4 + patch).",
        variant: "destructive",
      });
      return;
    }
    mutation.mutate({ version: cleaned, notes: notes.trim() || undefined });
  };

  const timeline = data?.combined_history?.length
    ? data.combined_history
    : (data?.history ?? []).map(
        (row): CombinedVersionHistoryItem => ({
          key: `platform:${row.id}`,
          scope: "platform",
          version: row.version,
          display_label: row.display_label,
          source: row.source,
          notes: row.notes,
          changed_at: row.changed_at,
          tenant_id: null,
          tenant_name: null,
          tenant_slug: null,
          assigned_tenants: [],
        }),
      );

  return (
    <div className="max-w-5xl mx-auto px-8 py-8">
      <header className="mb-8">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">App Version</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Super Admin maintains the <strong>platform system version</strong> and can assign a
          separate version to each tenant. Platform history shows all events with tenant markers;
          each tenant only sees their own isolated history.
        </p>
      </header>

      {isError && (
        <Card className="p-6 border-destructive/40 bg-destructive/5 mb-6">
          <p className="text-sm text-destructive">Failed to load application version.</p>
        </Card>
      )}

      <div className="grid gap-6">
        <Card className="p-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Platform system version
              </div>
              {isLoading ? (
                <Skeleton className="h-10 w-32 mt-2" />
              ) : (
                <div className="mt-2 flex items-center gap-3">
                  <span className="text-3xl font-bold tabular-nums tracking-tight">
                    {data?.current.display_label ?? "—"}
                  </span>
                  {data?.current && <SourceBadge source={data.current.source as AppVersionSource} />}
                </div>
              )}
              {!isLoading && data?.current && (
                <p className="text-xs text-muted-foreground mt-2">
                  Updated {formatWhen(data.current.updated_at)}
                  {data.current.notes ? ` · ${data.current.notes}` : ""}
                </p>
              )}
            </div>
            <span className="h-10 w-10 rounded-lg flex items-center justify-center bg-primary/10 text-primary">
              <Tag className="h-5 w-5" />
            </span>
          </div>
        </Card>

        <Card className="p-6">
          <h2 className="text-sm font-semibold text-foreground mb-4">Set system version manually</h2>
          <form onSubmit={onSubmit} className="space-y-4 max-w-md">
            <div className="space-y-2">
              <Label htmlFor="app-version-input">Version</Label>
              <Input
                id="app-version-input"
                data-testid="input-app-version"
                placeholder="26R3.2"
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                autoComplete="off"
              />
              <p className="text-[11px] text-muted-foreground">
                Format: year (2 digits) + R + quarter (1–4) + .patch — e.g. <strong>26R3.1</strong>.
                Deploys can also auto-sync via <code className="text-[10px]">APP_VERSION</code>.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="app-version-notes">Notes (optional)</Label>
              <Textarea
                id="app-version-notes"
                data-testid="input-app-version-notes"
                placeholder="Q3 hotfix: approval code export"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
              />
            </div>
            <Button
              type="submit"
              data-testid="button-save-app-version"
              disabled={mutation.isPending || !version.trim()}
            >
              {mutation.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save system version
            </Button>
          </form>
        </Card>

        <Card className="p-6">
          <div className="mb-4">
            <h2 className="text-sm font-semibold text-foreground">Version history</h2>
            <p className="text-xs text-muted-foreground mt-1">
              Platform system changes plus every tenant assignment. Tenant-created versions and
              current assignees are marked with a tenant badge.
            </p>
          </div>
          {isLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : !timeline.length ? (
            <p className="text-sm text-muted-foreground">No history yet.</p>
          ) : (
            <CombinedHistoryTable rows={timeline} />
          )}
        </Card>

        <Card className="p-6">
          <div className="flex items-start justify-between gap-4 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
                <Building2 className="h-4 w-4" />
                Tenant versions
              </h2>
              <p className="text-xs text-muted-foreground mt-1">
                Assign a version per tenant. Choose <strong>Fetch system version</strong> (from
                platform history) or <strong>Create new</strong> for that tenant only. Clear returns
                the tenant to the platform system version. Use <strong>History</strong> to view that
                tenant&apos;s isolated trail.
              </p>
            </div>
          </div>

          {tenantsQ.isLoading ? (
            <Skeleton className="h-32 w-full" />
          ) : tenantsQ.isError ? (
            <p className="text-sm text-destructive">Failed to load tenant versions.</p>
          ) : !(tenantsQ.data?.tenants?.length) ? (
            <p className="text-sm text-muted-foreground">No tenants yet.</p>
          ) : (
            <div className="max-h-[28rem] overflow-auto rounded-md border">
            <Table>
              <TableHeader className="sticky top-0 bg-card z-10">
                <TableRow>
                  <TableHead>Tenant</TableHead>
                  <TableHead>Assigned version</TableHead>
                  <TableHead>Mode</TableHead>
                  <TableHead>Updated</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tenantsQ.data.tenants.map((t) => (
                  <TableRow key={t.tenant_id}>
                    <TableCell>
                      <Link
                        to={`/platform-admin/tenants/${t.tenant_id}`}
                        className="text-sm font-medium text-foreground hover:underline"
                      >
                        {t.tenant_name}
                      </Link>
                      <div className="text-[11px] text-muted-foreground">{t.tenant_slug}</div>
                    </TableCell>
                    <TableCell className="font-medium tabular-nums">
                      {t.display_label ?? (
                        <span className="text-muted-foreground font-normal">
                           Platform default ({t.effective_display_label})
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <SourceBadge source={t.effective_assignment_mode} />
                    </TableCell>
                    <TableCell className="text-muted-foreground text-sm whitespace-nowrap">
                      {formatWhen(t.effective_updated_at)}
                    </TableCell>
                    <TableCell className="text-right space-x-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid={`button-history-version-${t.tenant_id}`}
                        onClick={() => setHistoryTenant(t)}
                      >
                        <HistoryIcon className="h-3.5 w-3.5 mr-1" />
                        History
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`button-assign-version-${t.tenant_id}`}
                        onClick={() => setAssignTenant(t)}
                      >
                        Assign
                      </Button>
                      {t.version && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={clearMut.isPending}
                          onClick={() => clearMut.mutate(t.tenant_id)}
                        >
                          Clear
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            </div>
          )}
        </Card>
      </div>

      <AssignTenantVersionDialog
        open={Boolean(assignTenant)}
        onOpenChange={(open) => {
          if (!open) setAssignTenant(null);
        }}
        tenant={assignTenant}
        systemHistory={data?.history ?? []}
      />

      <TenantHistoryDialog
        open={Boolean(historyTenant)}
        onOpenChange={(open) => {
          if (!open) setHistoryTenant(null);
        }}
        tenant={historyTenant}
      />
    </div>
  );
}
