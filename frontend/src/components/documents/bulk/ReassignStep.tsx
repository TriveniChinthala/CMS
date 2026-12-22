import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Loader2 } from "lucide-react";
import { apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface ReassignOptions {
  groups: Array<{ stage_id: number; stage_name: string | null; lifecycle_name: string | null; document_ids: number[] }>;
  shared: boolean;
  unreadable_ids: number[];
  candidates: Array<{ id: number; name: string; email: string }>;
  can_reassign: boolean;
}

export interface ReassignValue { toUserId: number | null; reason: string }

/**
 * Bulk Reassign: every selected document must be at the same current stage;
 * the new assignee is chosen from the people eligible at that stage for every
 * one of them (the single-document reassign-candidates list, intersected).
 * Only the task assignee is reassigned — there is no other owner concept.
 */
export function ReassignStep({
  ids, setIds, value, onChange, onValidChange,
}: {
  ids: number[];
  setIds: (ids: number[]) => void;
  value: ReassignValue;
  onChange: (v: ReassignValue) => void;
  onValidChange: (valid: boolean) => void;
}) {
  const q = useQuery({
    queryKey: ["bulk-reassign-options", ids.join(",")],
    queryFn: () => apiPost<ReassignOptions>("/api/documents/bulk/reassign-options", { document_ids: ids }),
    enabled: ids.length > 0,
  });
  const r = q.data;
  const valid = !!r && r.shared && r.can_reassign && value.toUserId != null && r.candidates.some((c) => c.id === value.toUserId);
  useEffect(() => { onValidChange(valid); }, [valid, onValidChange]);

  if (q.isLoading) return <p className="text-sm text-muted-foreground flex items-center gap-1.5"><Loader2 className="h-4 w-4 animate-spin" /> Checking stages and eligible assignees…</p>;
  if (q.isError) return <p className="text-sm text-red-700">{(q.error as Error).message}</p>;
  if (!r) return null;
  if (!r.can_reassign) {
    return <p className="text-sm text-amber-800">Only a reviewer-team manager, tenant admin or compliance officer can reassign tasks.</p>;
  }
  if (!r.shared) {
    return (
      <div className="rounded border border-amber-200 bg-amber-50 p-3 space-y-2">
        <p className="text-sm text-amber-900 flex items-center gap-1.5">
          <AlertTriangle className="h-4 w-4" /> Only documents at the same stage can be reassigned together. Keep one group:
        </p>
        {r.groups.map((g) => (
          <div key={g.stage_id} className="flex items-center justify-between text-sm">
            <span><b>{g.document_ids.length}</b> at <b>{g.stage_name}</b> ({g.lifecycle_name})</span>
            <Button size="sm" variant="outline" onClick={() => setIds(g.document_ids)}>Keep only these</Button>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-sm">All documents are at <b>{r.groups[0]?.stage_name}</b>.</p>
      <div className="space-y-1.5">
        <Label htmlFor="bulk-reassign-to">New assignee <span className="text-red-600">*</span></Label>
        {r.candidates.length === 0 ? (
          <p className="text-sm text-amber-800">No one is eligible at this stage for every selected document — narrow the selection.</p>
        ) : (
          <select
            id="bulk-reassign-to"
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={value.toUserId ?? ""}
            onChange={(e) => onChange({ ...value, toUserId: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Choose a person…</option>
            {r.candidates.map((c) => <option key={c.id} value={c.id}>{c.name}{c.email ? ` (${c.email})` : ""}</option>)}
          </select>
        )}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="bulk-reassign-reason">Reason</Label>
        <Input id="bulk-reassign-reason" value={value.reason} onChange={(e) => onChange({ ...value, reason: e.target.value })} placeholder="Recorded on every reassignment" />
      </div>
    </div>
  );
}
