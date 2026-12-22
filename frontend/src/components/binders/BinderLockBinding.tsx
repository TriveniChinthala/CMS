import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { History, Loader2, Lock, ShieldCheck } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";

type Scope = "tree" | "section" | "document";
type Mode = "unbind" | "latest_steady_state" | "specific";

interface VersionOption {
  id: number;
  label: string;
  version_status: "draft" | "steady_state";
  bindable: boolean;
  created_at: string;
}

interface BindingResult {
  changed: Array<{ document_number: string; to_label: string | null }>;
  kept_existing: number;
  no_steady_state: Array<{ document_id: number; document_number: string; title: string }>;
  unchanged: number;
}

/**
 * Set version binding (Veeva "Setting Version Binding"), approved-only.
 *
 * Offered: Unbind (show latest) · Bind to the latest steady-state (approved)
 * version · Bind to a specific approved version (one document). NOT offered:
 * "bind to the latest version regardless of state" — a binder distributes
 * approved content only, so drafts are never bound; the dialog says so.
 */
export function BindingDialog({
  open, onOpenChange, binderId, sectionName, documentId, documentNumber, onDone,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  binderId: number;
  sectionName: string;
  /** Set for the one-document scope. */
  documentId?: number | null;
  documentNumber?: string | null;
  onDone: () => void;
}) {
  const docScope = documentId != null;
  const [scope, setScope] = useState<Scope>(docScope ? "document" : "section");
  const [mode, setMode] = useState<Mode>("latest_steady_state");
  const [versionId, setVersionId] = useState<string>("");
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BindingResult | null>(null);
  useEffect(() => {
    if (open) { setScope(docScope ? "document" : "section"); setMode("latest_steady_state"); setVersionId(""); setOverwrite(false); setResult(null); }
  }, [open, docScope]);

  const versionsQ = useQuery({
    queryKey: ["binder-binding-versions", binderId, documentId],
    queryFn: () => apiFetch<{ bound_version_id: number | null; versions: VersionOption[] }>(`/api/document-binders/${binderId}/documents/${documentId}/versions`),
    enabled: open && docScope,
  });

  async function apply() {
    setBusy(true);
    try {
      const res = await apiPost<BindingResult>(`/api/document-binders/${binderId}/binding`, {
        scope, mode, overwrite,
        ...(docScope ? { document_id: documentId } : {}),
        ...(mode === "specific" ? { version_id: Number(versionId) } : {}),
      });
      setResult(res);
      onDone();
    } catch (e) {
      toast({ title: "Binding not changed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  const radio = (value: Mode, label: string, hint: string, disabled = false) => (
    <label className={`flex items-start gap-2 text-sm ${disabled ? "opacity-50" : "cursor-pointer"}`}>
      <input type="radio" name="binding-mode" className="mt-1" checked={mode === value} disabled={disabled} onChange={() => setMode(value)} />
      <span>{label}<span className="block text-xs text-muted-foreground">{hint}</span></span>
    </label>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="binding-dialog">
        <DialogHeader>
          <DialogTitle>Set version binding</DialogTitle>
          <DialogDescription>
            {docScope ? <>For <b>{documentNumber}</b> in “{sectionName}”.</> : <>For documents in “{sectionName}”.</>}
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="space-y-2 text-sm" data-testid="binding-result">
            <p><b>{result.changed.length}</b> changed · {result.unchanged} already so · {result.kept_existing} kept (existing binding)</p>
            {result.no_steady_state.length > 0 && (
              <div className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                No approved version — left unbound:
                <ul className="list-disc pl-4">
                  {result.no_steady_state.map((d) => <li key={d.document_id}>{d.document_number} — {d.title}</li>)}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {!docScope && (
              <div className="space-y-1">
                <Label htmlFor="binding-scope">Apply to</Label>
                <select id="binding-scope" className="w-full rounded-md border bg-background px-2.5 py-2 text-sm" value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
                  <option value="section">This section and its subsections</option>
                  <option value="tree">The whole binder</option>
                </select>
              </div>
            )}
            <div className="space-y-2">
              {radio("unbind", "Always show the latest version (unbind)", "The member follows the document as it changes.")}
              {radio("latest_steady_state", "Bind to the latest approved (steady-state) version", "Documents with no approved version stay unbound and are listed.")}
              {radio("specific", "Bind to a specific approved version", docScope ? "Pick the version below." : "Available for a single document only.", !docScope)}
            </div>
            {mode === "specific" && docScope && (
              <select className="w-full rounded-md border bg-background px-2.5 py-2 text-sm" value={versionId} onChange={(e) => setVersionId(e.target.value)} aria-label="Version" data-testid="binding-version">
                <option value="">Choose a version…</option>
                {(versionsQ.data?.versions ?? []).map((v) => (
                  <option key={v.id} value={String(v.id)} disabled={!v.bindable}>
                    v{v.label} — {v.bindable ? "approved" : "draft (cannot be bound)"}{versionsQ.data?.bound_version_id === v.id ? " · current binding" : ""}
                  </option>
                ))}
              </select>
            )}
            {mode !== "unbind" && (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={overwrite} onCheckedChange={(c) => setOverwrite(!!c)} />
                Overwrite existing bindings
              </label>
            )}
            <p className="text-xs text-muted-foreground flex gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              “Bind to the latest version regardless of state” is deliberately not offered: a binder distributes
              approved content only, so a draft is never bound. A binding pins the version, its field data and the
              files uploaded under it; it cannot bring back a file that has since been deleted.
            </p>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{result ? "Close" : "Cancel"}</Button>
          {!result && (
            <Button disabled={busy || (mode === "specific" && !versionId)} onClick={() => void apply()} data-testid="binding-apply">
              {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Apply
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface UnboundDetails { documents: Array<{ document_id: number; document_number: string; title: string }>; hidden_unbound: number }

/** Lock (approve) or Create Draft (unlock): password re-authentication + reason. */
export function LockDialog({
  open, onOpenChange, binderId, action, onDone,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  binderId: number;
  action: "lock" | "unlock";
  onDone: () => void;
}) {
  const [password, setPassword] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState<UnboundDetails | null>(null);
  useEffect(() => { if (open) { setPassword(""); setReason(""); setError(null); setUnbound(null); } }, [open]);

  async function autoBindAll() {
    setBindingBusy(true);
    try {
      const res = await apiPost<BindingResult>(`/api/document-binders/${binderId}/binding`, {
        scope: "tree",
        mode: "latest_steady_state",
        overwrite: false,
      });
      if (res.no_steady_state && res.no_steady_state.length > 0) {
        setUnbound({
          documents: res.no_steady_state.map((d) => ({
            document_id: d.document_id,
            document_number: d.document_number,
            title: d.title,
          })),
          hidden_unbound: 0,
        });
        toast({
          title: "Some documents have no approved version",
          description: "Documents still in draft cannot be bound. Approve them or remove them from the binder to lock.",
          variant: "destructive",
        });
      } else {
        setUnbound(null);
        setError(null);
        toast({
          title: "Documents bound to approved versions",
          description: "Enter your password and reason to complete locking.",
        });
      }
      onDone();
    } catch (e) {
      toast({ title: "Auto-binding failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBindingBusy(false);
    }
  }

  async function submit() {
    setBusy(true);
    setError(null);
    setUnbound(null);
    try {
      await apiPost(`/api/document-binders/${binderId}/${action}`, { password, reason });
      toast({ title: action === "lock" ? "Binder locked — a version snapshot was recorded" : "Draft created — the binder can be edited again" });
      onDone();
      onOpenChange(false);
    } catch (e) {
      const err = e as Error & { code?: string; payload?: { details?: UnboundDetails } };
      if (err.code === "unbound_members" && err.payload?.details) setUnbound(err.payload.details);
      setError(err.code === "invalid_credentials" ? "Password verification failed." : err.message);
      setPassword("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid={`binder-${action}-dialog`}>
        <DialogHeader>
          <DialogTitle>{action === "lock" ? "Lock binder" : "Create draft (unlock)"}</DialogTitle>
          <DialogDescription>
            {action === "lock"
              ? "Locking records an immutable snapshot of the binder (sections, documents and their bound versions) and freezes it: nothing can be added, removed, moved, re-bound or renamed until a draft is created. Every document must be bound to an approved version."
              : "Unlocking lets the binder be edited again and starts the next working version. Recorded snapshots are never changed."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="lock-reason">Reason</Label>
            <Textarea id="lock-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder={action === "lock" ? "e.g. Final package for submission" : "e.g. Addressing reviewer comments"} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="lock-password">Your password</Label>
            <Input id="lock-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <p className="text-xs text-muted-foreground">Re-enter your password to confirm this action.</p>
          </div>
          {error && <p className="text-sm text-red-700" role="alert" data-testid="lock-error">{error}</p>}
          {unbound && (
            <div className="rounded border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900 space-y-2 max-h-52 overflow-y-auto" data-testid="lock-unbound-list">
              <div>
                <p className="font-semibold">Bind these documents to an approved version first:</p>
                <ul className="list-disc pl-4 mt-1 space-y-0.5">
                  {unbound.documents.map((d) => <li key={d.document_id}>{d.document_number} — {d.title}</li>)}
                </ul>
                {unbound.hidden_unbound > 0 && <p className="mt-1">…and {unbound.hidden_unbound} unbound document(s) you cannot view.</p>}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="w-full bg-white hover:bg-amber-100 text-amber-950 border-amber-300 h-7 text-xs font-medium"
                disabled={bindingBusy}
                onClick={() => void autoBindAll()}
              >
                {bindingBusy && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
                Bind all to latest approved version
              </Button>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={busy || !reason.trim() || !password} onClick={() => void submit()} data-testid={`binder-${action}-submit`}>
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
            {action === "lock" ? <><Lock className="h-4 w-4 mr-1" /> Lock</> : "Create draft"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface VersionRow { id: number; version_number: number; locked_by_name: string | null; locked_at: string; reason: string; member_count: number }
interface SnapshotResp {
  version: VersionRow;
  snapshot: {
    sections: Array<{ id: number; name: string; section_number: string | null; depth: number }>;
    members: Array<{ binder_id: number; document_id: number; document_number: string; title: string; version_label: string | null }>;
  };
  hidden_members: number;
}

/** Version history: every locked snapshot, who/when/why, viewable read-only. */
export function BinderVersionHistory({ binderId }: { binderId: number }) {
  const [viewing, setViewing] = useState<number | null>(null);
  const list = useQuery({
    queryKey: ["document-binders", "versions", binderId],
    queryFn: () => apiFetch<{ versions: VersionRow[] }>(`/api/document-binders/${binderId}/versions`),
  });
  const snap = useQuery({
    queryKey: ["document-binders", "version", binderId, viewing],
    queryFn: () => apiFetch<SnapshotResp>(`/api/document-binders/${binderId}/versions/${viewing}`),
    enabled: viewing !== null,
  });
  const rows = list.data?.versions ?? [];
  return (
    <div className="rounded-md border bg-card p-3 space-y-2" data-testid="binder-version-history">
      <h2 className="text-sm font-semibold flex items-center gap-1.5"><History className="h-4 w-4" /> Version history</h2>
      {rows.length === 0 && <p className="text-xs text-muted-foreground">No locked versions yet. Each lock records a read-only snapshot here.</p>}
      <ul className="space-y-1">
        {rows.map((v) => (
          <li key={v.id} className="flex items-center gap-2 text-sm">
            <span className="font-medium">Version {v.version_number}</span>
            <span className="text-xs text-muted-foreground flex-1 truncate">
              locked by {v.locked_by_name ?? "—"} · {new Date(v.locked_at).toLocaleString()} · {v.member_count} document(s) · “{v.reason}”
            </span>
            <Button size="sm" variant="ghost" onClick={() => setViewing(v.id)}>View</Button>
          </li>
        ))}
      </ul>
      <Dialog open={viewing !== null} onOpenChange={(o) => { if (!o) setViewing(null); }}>
        <DialogContent className="sm:max-w-2xl" data-testid="binder-snapshot-dialog">
          <DialogHeader>
            <DialogTitle>Version {snap.data?.version.version_number ?? ""} snapshot</DialogTitle>
            <DialogDescription>
              {snap.data ? `Locked by ${snap.data.version.locked_by_name ?? "—"} on ${new Date(snap.data.version.locked_at).toLocaleString()} — “${snap.data.version.reason}”. Read-only.` : "Loading…"}
            </DialogDescription>
          </DialogHeader>
          {snap.data && (
            <div className="space-y-1 text-sm max-h-[60vh] overflow-y-auto">
              {snap.data.snapshot.sections.map((s) => (
                <div key={s.id}>
                  <div className="font-medium" style={{ paddingLeft: s.depth * 16 }}>{s.section_number ? `${s.section_number} ` : ""}{s.name}</div>
                  {snap.data!.snapshot.members.filter((m) => m.binder_id === s.id).map((m) => (
                    <div key={`${s.id}-${m.document_id}`} className="flex gap-2 text-xs" style={{ paddingLeft: s.depth * 16 + 16 }}>
                      <span className="font-mono">{m.document_number}</span>
                      <span className="flex-1 truncate">{m.title}</span>
                      <span className="text-muted-foreground">v{m.version_label}</span>
                    </div>
                  ))}
                </div>
              ))}
              {snap.data.hidden_members > 0 && (
                <p className="text-xs text-muted-foreground pt-2">{snap.data.hidden_members} document(s) in this snapshot are not shown because you cannot view them.</p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
