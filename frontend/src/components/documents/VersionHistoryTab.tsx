// ---------------------------------------------------------------------------
// VersionHistoryTab - regulated major.minor version history for a single
// document (document_versions rows). Read-only: view any version's data
// snapshot, or compare two versions field-by-field. No delete.
// (Distinct from the Step-17 "Versions" family tab, which lists sibling
// documents created by workflow restarts.)
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import { Eye, GitCompareArrows } from "lucide-react";

interface RevisionRow {
  id: number;
  version_number: number;
  version_label: string;
  version_status: "draft" | "steady_state";
  change_reason: string | null;
  created_by: number;
  created_by_name: string | null;
  created_at: string;
  is_current: boolean;
}

interface RevisionDetail {
  id: number;
  version_label: string;
  version_status: "draft" | "steady_state";
  change_reason: string | null;
  created_at: string;
  data: Record<string, unknown>;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "-";
  if (Array.isArray(v)) return v.map((x) => String(x)).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export function StatusBadge({ status }: { status: "draft" | "steady_state" }) {
  return status === "steady_state" ? (
    <Badge className="bg-emerald-600 hover:bg-emerald-600 text-[10px]">Steady-State</Badge>
  ) : (
    <Badge variant="secondary" className="text-[10px]">Draft</Badge>
  );
}

export function VersionHistoryTab({ documentId, isWithdrawn = false }: { documentId: number; isWithdrawn?: boolean }) {
  const [viewId, setViewId] = useState<number | null>(null);
  const [compareSel, setCompareSel] = useState<number[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);

  const listQ = useQuery({
    queryKey: ["doc-revisions", documentId],
    queryFn: () => apiFetch<RevisionRow[]>(`/api/documents/${documentId}/revisions`),
  });

  if (listQ.isLoading) {
    return <div className="py-8 text-center text-sm text-muted-foreground">Loading version history…</div>;
  }
  if (listQ.isError) {
    return (
      <div className="rounded-md border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
        Failed to load version history.
      </div>
    );
  }
  const rows = listQ.data ?? [];

  const toggleCompare = (id: number) => {
    setCompareSel((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= 2 ? [prev[1], id] : [...prev, id],
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground">
          Every content edit creates a minor draft (e.g. 1.1); each approval promotes to the next
          steady-state (e.g. 2.0). Versions are permanent and cannot be deleted.
        </p>
        {!isWithdrawn && (
          <Button
            size="sm"
            variant="outline"
            disabled={compareSel.length !== 2}
            onClick={() => setCompareOpen(true)}
            data-testid="button-compare-versions"
            style={{ display:'none' }}
          >
            <GitCompareArrows className="h-3.5 w-3.5 mr-1" />
            Compare {compareSel.length === 2 ? "selected" : `(${compareSel.length}/2)`}
          </Button>
        )}
      </div>

      <div className="rounded-md border overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr>
              <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider w-8"></th>
              <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Version</th>
              <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Status</th>
              <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Author</th>
              <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Date</th>
              <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Reason for change</th>
              <th className="px-3 py-2.5 w-16"></th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr key={r.id} className="hover:bg-muted/30" data-testid={`row-revision-${r.version_label}`}>
                <td className="px-3 py-2">
                  <input
                    type="checkbox"
                    checked={compareSel.includes(r.id)}
                    onChange={() => toggleCompare(r.id)}
                    aria-label={`Select version ${r.version_label} for compare`}
                  />
                </td>
                <td className="px-3 py-2 font-mono font-medium">
                  {r.version_label}
                  {r.is_current && (
                    <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">Current</span>
                  )}
                </td>
                <td className="px-3 py-2"><StatusBadge status={r.version_status} /></td>
                <td className="px-3 py-2">{r.created_by_name ?? "-"}</td>
                <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">{fmtDate(r.created_at)}</td>
                <td className="px-3 py-2 text-muted-foreground max-w-[280px] truncate" title={r.change_reason ?? undefined}>
                  {r.change_reason ?? "-"}
                </td>
                <td className="px-3 py-2 text-right">
                  <Button size="sm" variant="ghost" onClick={() => setViewId(r.id)} title="View this version (read-only)">
                    <Eye className="h-3.5 w-3.5" />
                  </Button>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-8 text-center text-sm text-muted-foreground">No versions recorded.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <RevisionViewDialog documentId={documentId} revisionId={viewId} onClose={() => setViewId(null)} />
      {compareOpen && compareSel.length === 2 && (
        <RevisionCompareDialog
          documentId={documentId}
          leftId={Math.min(compareSel[0], compareSel[1])}
          rightId={Math.max(compareSel[0], compareSel[1])}
          onClose={() => setCompareOpen(false)}
        />
      )}
    </div>
  );
}

function useRevision(documentId: number, revisionId: number | null) {
  return useQuery({
    queryKey: ["doc-revision", documentId, revisionId],
    queryFn: () => apiFetch<RevisionDetail>(`/api/documents/${documentId}/revisions/${revisionId}`),
    enabled: revisionId !== null,
  });
}

function RevisionViewDialog({ documentId, revisionId, onClose }: {
  documentId: number; revisionId: number | null; onClose: () => void;
}) {
  const q = useRevision(documentId, revisionId);
  return (
    <Dialog open={revisionId !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            Version {q.data?.version_label ?? "…"}
            {q.data && <StatusBadge status={q.data.version_status} />}
          </DialogTitle>
          <DialogDescription>
            Read-only snapshot{q.data?.change_reason ? ` - ${q.data.change_reason}` : ""}
          </DialogDescription>
        </DialogHeader>
        {q.isLoading && <p className="text-sm text-muted-foreground py-4">Loading…</p>}
        {q.isError && <p className="text-sm text-destructive py-4">Failed to load version.</p>}
        {q.data && (
          <dl className="divide-y text-sm">
            {Object.entries(q.data.data).map(([k, v]) => (
              <div key={k} className="grid grid-cols-[160px_1fr] gap-3 py-2">
                <dt className="text-muted-foreground break-words">{k}</dt>
                <dd className="break-words">{fmtValue(v)}</dd>
              </div>
            ))}
            {Object.keys(q.data.data).length === 0 && (
              <p className="text-muted-foreground py-4">No field data in this version.</p>
            )}
          </dl>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RevisionCompareDialog({ documentId, leftId, rightId, onClose }: {
  documentId: number; leftId: number; rightId: number; onClose: () => void;
}) {
  const leftQ = useRevision(documentId, leftId);
  const rightQ = useRevision(documentId, rightId);
  const loading = leftQ.isLoading || rightQ.isLoading;
  const error = leftQ.isError || rightQ.isError;

  let body: React.ReactNode = null;
  if (leftQ.data && rightQ.data) {
    const keys = Array.from(new Set([...Object.keys(leftQ.data.data), ...Object.keys(rightQ.data.data)])).sort();
    body = (
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b">
            <th className="px-2 py-2 text-left text-xs font-medium text-muted-foreground uppercase">Field</th>
            <th className="px-2 py-2 text-left text-xs font-medium text-muted-foreground uppercase">v{leftQ.data.version_label}</th>
            <th className="px-2 py-2 text-left text-xs font-medium text-muted-foreground uppercase">v{rightQ.data.version_label}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {keys.map((k) => {
            const lv = fmtValue(leftQ.data!.data[k]);
            const rv = fmtValue(rightQ.data!.data[k]);
            const changed = lv !== rv;
            return (
              <tr key={k} className={changed ? "bg-amber-50" : undefined}>
                <td className="px-2 py-2 text-muted-foreground break-words">{k}</td>
                <td className="px-2 py-2 break-words">{lv}</td>
                <td className={"px-2 py-2 break-words" + (changed ? " font-medium" : "")}>{rv}</td>
              </tr>
            );
          })}
          {keys.length === 0 && (
            <tr><td colSpan={3} className="px-2 py-6 text-center text-muted-foreground">No field data to compare.</td></tr>
          )}
        </tbody>
      </table>
    );
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            Compare {leftQ.data && rightQ.data ? `v${leftQ.data.version_label} → v${rightQ.data.version_label}` : "versions"}
          </DialogTitle>
          <DialogDescription>Changed fields are highlighted.</DialogDescription>
        </DialogHeader>
        {loading && <p className="text-sm text-muted-foreground py-4">Loading…</p>}
        {error && <p className="text-sm text-destructive py-4">Failed to load one of the versions.</p>}
        {body}
      </DialogContent>
    </Dialog>
  );
}
