import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, ChevronLeft, ChevronRight, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import { CrmConnectionStateSummary, formatUtc, type CrmConnectionState } from "@/pages/admin/crm-connection-status";
import { CopyField, type CrmConnectionInfo } from "./crm-email-setup-panel";

export interface SendKey {
  id: number;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface PlatformCrmEmailConnection extends CrmConnectionState {
  baseUrl: string;
  logPath: string;
  publishing: {
    configured: boolean;
    enabled: boolean;
    publishedTemplates: number;
    lastPublishedAt: string | null;
  };
  sendKeys: SendKey[];
  connection: CrmConnectionInfo;
}

const Stat = ({ label, value, tone }: { label: string; value: string | number; tone?: "bad" | "good" }) => (
  <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 min-w-0">
    <div className="text-[11px] text-muted-foreground truncate">{label}</div>
    <div
      className={`text-xl font-semibold leading-tight ${tone === "bad" ? "text-rose-600" : tone === "good" ? "text-emerald-600" : ""}`}
    >
      {value}
    </div>
  </div>
);

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------
export function OverviewPanel({ data }: { data: PlatformCrmEmailConnection }) {
  const activeKeys = data.sendKeys.filter((k) => !k.revokedAt).length;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-3">
        <Stat label="Requests" value={data.totals.requests} />
        <Stat label="Emails reported sent" value={data.totals.sent} tone={data.totals.sent > 0 ? "good" : undefined} />
        <Stat label="Reported failed" value={data.totals.failed} tone={data.totals.failed > 0 ? "bad" : undefined} />
        <Stat label="CMS-side errors in a row" value={data.consecutiveFailures} tone={data.consecutiveFailures > 0 ? "bad" : undefined} />
      </div>

      <CrmConnectionStateSummary state={data} />

      {activeKeys === 0 && (
        <div className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/20 p-2.5 text-xs text-amber-800 dark:text-amber-300">
          <KeyRound className="h-4 w-4 shrink-0 mt-0.5" />
          <span>No active send key. Create one on the <strong>API keys</strong> tab so Salesforce can connect.</span>
        </div>
      )}
      {!data.connection.baseUrlReachableFromSalesforce && (
        <div className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/20 p-2.5 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>
            The endpoint below is not reachable from Salesforce (local, private or not HTTPS). See the{" "}
            <strong>Setup</strong> tab.
          </span>
        </div>
      )}

      <CopyField label="Endpoint Salesforce reports sent emails to" value={data.connection.logUrl} />

      <div className="text-xs text-muted-foreground">
        Publishing (CMS → Salesforce):{" "}
        {data.publishing.configured ? (data.publishing.enabled ? "configured and enabled" : "configured, disabled") : "not configured"}
        {" · "}
        {data.publishing.publishedTemplates} published template(s)
        {data.publishing.lastPublishedAt ? `, last ${formatUtc(data.publishing.lastPublishedAt)}` : ""}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------
export function KeysPanel({ tenantId, keys, refresh }: { tenantId: number; keys: SendKey[]; refresh: () => void }) {
  const { toast } = useToast();
  const { confirm, dialog } = useConfirm();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ name: string; rawKey: string } | null>(null);
  const [showRevoked, setShowRevoked] = useState(true);

  const create = useMutation({
    mutationFn: (n: string) =>
      apiFetch<{ id: number; name: string; keyPrefix: string; rawKey: string }>(
        `/api/platform/tenants/${tenantId}/crm-email-connection/keys`,
        { method: "POST", body: JSON.stringify({ name: n }) },
      ),
    onSuccess: (r) => {
      setCreated({ name: r.name, rawKey: r.rawKey });
      setName("");
      refresh();
    },
    onError: (e: Error) => toast({ title: "Could not create the key", description: e.message, variant: "destructive" }),
  });

  const revoke = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/platform/tenants/${tenantId}/crm-email-connection/keys/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast({ title: "Key revoked" });
      refresh();
    },
    onError: (e: Error) => toast({ title: "Could not revoke", description: e.message, variant: "destructive" }),
  });

  const askRevoke = async (k: SendKey) => {
    const ok = await confirm({
      title: "Revoke send key",
      description: `"${k.name}" (${k.keyPrefix}…) stops working immediately. Salesforce requests using it will get 401 until a new key is configured there.`,
      confirmLabel: "Revoke",
    });
    if (ok) revoke.mutate(k.id);
  };

  const active = keys.filter((k) => !k.revokedAt);
  const visible = showRevoked ? keys : active;

  const StatusBadge = ({ k }: { k: SendKey }) =>
    k.revokedAt ? <Badge variant="secondary">Revoked</Badge> : <Badge className="bg-emerald-500/15 text-emerald-700 border-emerald-300">Active</Badge>;

  return (
    <div className="space-y-4">
      {dialog}
      <form
        className="flex flex-col sm:flex-row gap-2 sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate(name.trim());
        }}
      >
        <div className="flex-1 min-w-0 space-y-1">
          <Label htmlFor={`send-key-name-${tenantId}`} className="text-xs">New send key name</Label>
          <Input
            id={`send-key-name-${tenantId}`}
            value={name}
            maxLength={120}
            placeholder="e.g. Salesforce production"
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={!name.trim() || create.isPending} className="w-full sm:w-auto">
          <Plus className="h-4 w-4 mr-1" /> Create key
        </Button>
      </form>

      {created && (
        <div className="rounded-md border border-amber-400 bg-amber-50 dark:bg-amber-950/30 p-3 space-y-2" role="status">
          <p className="text-sm font-medium">
            Copy the key for “{created.name}” now — it is shown only once and cannot be recovered.
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <Input readOnly value={created.rawKey} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
            <Button
              type="button"
              variant="outline"
              className="shrink-0"
              onClick={() => {
                void navigator.clipboard.writeText(created.rawKey);
                toast({ title: "Key copied" });
              }}
            >
              <Copy className="h-4 w-4 mr-1" /> Copy
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Put it in the Salesforce External Credential as the header <span className="font-mono">Authorization: Bearer &lt;key&gt;</span>.
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={() => setCreated(null)}>
            I have copied it
          </Button>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {active.length} active · {keys.length - active.length} revoked
        </span>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={showRevoked} onChange={(e) => setShowRevoked(e.target.checked)} />
          Show revoked
        </label>
      </div>

      {visible.length === 0 ? (
        <p className="text-sm text-muted-foreground py-6 text-center border border-dashed rounded-md">
          No send keys yet.
        </p>
      ) : (
        <>
          {/* Phones / small tablets: cards */}
          <ul className="md:hidden space-y-2">
            {visible.map((k) => (
              <li key={k.id} className={`rounded-lg border border-border p-3 space-y-1.5 ${k.revokedAt ? "opacity-60" : ""}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium text-sm break-words">{k.name}</div>
                    <div className="font-mono text-xs text-muted-foreground">{k.keyPrefix}…</div>
                  </div>
                  <StatusBadge k={k} />
                </div>
                <dl className="grid grid-cols-2 gap-2 text-[11px]">
                  <div><dt className="text-muted-foreground">Created</dt><dd>{formatUtc(k.createdAt)}</dd></div>
                  <div><dt className="text-muted-foreground">Last used</dt><dd>{k.lastUsedAt ? formatUtc(k.lastUsedAt) : "Never"}</dd></div>
                </dl>
                {!k.revokedAt && (
                  <Button size="sm" variant="outline" className="w-full text-rose-600" onClick={() => askRevoke(k)} disabled={revoke.isPending}>
                    <Trash2 className="h-3.5 w-3.5 mr-1" /> Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>

          {/* Tablet and up: table */}
          <div className="hidden md:block rounded-lg border border-border overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/30">
                  <TableHead>Name</TableHead>
                  <TableHead>Key</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead className="w-24 text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((k) => (
                  <TableRow key={k.id} className={k.revokedAt ? "opacity-60" : ""}>
                    <TableCell className="font-medium">{k.name}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{k.keyPrefix}…</TableCell>
                    <TableCell><StatusBadge k={k} /></TableCell>
                    <TableCell className="text-xs">{formatUtc(k.createdAt)}</TableCell>
                    <TableCell className="text-xs">{k.lastUsedAt ? formatUtc(k.lastUsedAt) : "Never"}</TableCell>
                    <TableCell className="text-right">
                      {!k.revokedAt && (
                        <Button size="sm" variant="ghost" className="text-rose-600" onClick={() => askRevoke(k)} disabled={revoke.isPending} aria-label={`Revoke ${k.name}`}>
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------
interface EventRow {
  id: number;
  occurredAt: string;
  kind: "ping" | "send" | "log";
  outcome: "success" | "client_error" | "server_error" | "refused";
  code: string | null;
  message: string | null;
  keyId: number | null;
  keyName: string | null;
  ip: string | null;
  requestId: string | null;
}

const PAGE_SIZE = 15;

const OUTCOME_META: Record<EventRow["outcome"], { label: string; cls: string }> = {
  success: { label: "Success", cls: "bg-emerald-500/15 text-emerald-700 border-emerald-300" },
  client_error: { label: "Bad request", cls: "bg-amber-500/15 text-amber-700 border-amber-300" },
  server_error: { label: "Failed", cls: "bg-rose-500/15 text-rose-700 border-rose-300" },
  refused: { label: "Refused", cls: "bg-slate-500/15 text-slate-700 border-slate-300" },
};

function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-md border border-border p-0.5 bg-muted/40">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          aria-pressed={value === o.value}
          className={`px-2.5 py-1 text-xs rounded ${value === o.value ? "bg-background shadow-sm font-medium" : "text-muted-foreground"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function HistoryPanel({ tenantId }: { tenantId: number }) {
  const [outcome, setOutcome] = useState<"all" | "success" | "errors">("all");
  const [kind, setKind] = useState<"all" | "log" | "ping">("all");
  const [page, setPage] = useState(0);

  const q = useQuery({
    queryKey: ["platform", "tenant", tenantId, "crm-email-events", outcome, kind, page],
    queryFn: () =>
      apiFetch<{ total: number; rows: EventRow[] }>(
        `/api/platform/tenants/${tenantId}/crm-email-connection/events?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}&outcome=${outcome}&kind=${kind}`,
      ),
    refetchInterval: 30_000,
  });
  const total = q.data?.total ?? 0;
  const rows = q.data?.rows ?? [];
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const detail = (r: EventRow) =>
    [r.code, r.message].filter(Boolean).join(" — ") || (r.outcome === "success" ? "OK" : "—");

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          label="Outcome"
          value={outcome}
          onChange={(v) => { setOutcome(v); setPage(0); }}
          options={[{ value: "all", label: "All" }, { value: "success", label: "Successful" }, { value: "errors", label: "Errors" }]}
        />
        <Segmented
          label="Type"
          value={kind}
          onChange={(v) => { setKind(v); setPage(0); }}
          options={[{ value: "all", label: "All" }, { value: "log", label: "Email logs" }, { value: "ping", label: "Pings" }]}
        />
        <span className="text-xs text-muted-foreground ml-auto">{total} event(s)</span>
      </div>

      {q.isLoading ? (
        <Skeleton className="h-32 w-full" />
      ) : q.isError ? (
        <p className="text-xs text-destructive">Could not load the history.</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground py-6 text-center border border-dashed rounded-md">
          No connection events yet. They appear here when Salesforce reports an email (or a test ping calls the CMS).
        </p>
      ) : (
        <>
          <ul className="md:hidden space-y-2">
            {rows.map((r) => (
              <li key={r.id} className="rounded-lg border border-border p-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">{formatUtc(r.occurredAt)}</span>
                  <Badge className={OUTCOME_META[r.outcome].cls}>{OUTCOME_META[r.outcome].label}</Badge>
                </div>
                <div className="text-sm font-medium">{r.kind === "ping" ? "Test ping" : r.kind === "log" ? "Email log" : "Send (legacy)"}</div>
                <div className="text-xs break-words text-muted-foreground">{detail(r)}</div>
                <div className="text-[11px] text-muted-foreground break-all">
                  {r.keyName ?? "—"} · <span className="font-mono">{r.ip ?? "—"}</span>
                  {r.requestId ? <> · <span className="font-mono">{r.requestId}</span></> : null}
                </div>
              </li>
            ))}
          </ul>

          <div className="hidden md:block rounded-lg border border-border overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/30">
                  <TableHead className="w-44">When</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead>Detail</TableHead>
                  <TableHead>Key</TableHead>
                  <TableHead>Caller IP</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-xs whitespace-nowrap">{formatUtc(r.occurredAt)}</TableCell>
                    <TableCell className="text-xs">{r.kind === "ping" ? "Ping" : r.kind === "log" ? "Email log" : "Send (legacy)"}</TableCell>
                    <TableCell><Badge className={OUTCOME_META[r.outcome].cls}>{OUTCOME_META[r.outcome].label}</Badge></TableCell>
                    <TableCell className="text-xs max-w-xs">
                      <div className="break-words">{detail(r)}</div>
                      {r.requestId && <div className="font-mono text-[10px] text-muted-foreground break-all">{r.requestId}</div>}
                    </TableCell>
                    <TableCell className="text-xs">{r.keyName ?? "—"}</TableCell>
                    <TableCell className="font-mono text-xs">{r.ip ?? "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="flex items-center justify-between gap-2">
            <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
              <ChevronLeft className="h-4 w-4" /> Newer
            </Button>
            <span className="text-xs text-muted-foreground">Page {page + 1} of {pages}</span>
            <Button size="sm" variant="outline" disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)}>
              Older <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

