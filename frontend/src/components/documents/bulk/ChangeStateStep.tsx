import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Loader2, Lock } from "lucide-react";
import { apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export interface TransitionTargetOption {
  to_stage_id: number;
  to_stage_name: string;
  action_types: string[];
  comment_required: boolean;
  esignature_required: boolean;
  issues_approval_code: boolean;
  needs_assignee: boolean;
  candidates: Array<{ id: number; name: string; email: string }>;
  disabled_reason: string | null;
}

export interface TransitionOptionsReport {
  groups: Array<{
    lifecycle_id: number; lifecycle_name: string | null;
    stage_id: number; stage_name: string | null; document_ids: number[];
  }>;
  shared: boolean;
  unreadable_ids: number[];
  targets: TransitionTargetOption[];
}

export interface ChangeStateValue {
  targetStageId: number | null;
  comment: string;
  assigneeId: number | null;
}

/**
 * Configure step of bulk Change State (Veeva: only documents in the same
 * lifecycle AND state can change state together). The selection's groups come
 * from POST /bulk/transition-options; when they differ the user keeps one
 * group (the rest are deselected, never moved). Target stages are the
 * intersection of what every selected document may transition to; stages that
 * need an e-signature or issue an approval code are shown disabled with the
 * reason, and an assignee is required when the target stage needs one.
 */
export function ChangeStateStep({
  ids,
  setIds,
  value,
  onChange,
  onValidChange,
}: {
  ids: number[];
  setIds: (ids: number[]) => void;
  value: ChangeStateValue;
  onChange: (v: ChangeStateValue) => void;
  onValidChange: (valid: boolean) => void;
}) {
  const q = useQuery({
    queryKey: ["bulk-transition-options", ids.join(",")],
    queryFn: () => apiPost<TransitionOptionsReport>("/api/documents/bulk/transition-options", { document_ids: ids }),
    enabled: ids.length > 0,
  });
  const report = q.data;
  const selectedTarget = report?.targets.find((t) => t.to_stage_id === value.targetStageId) ?? null;

  useEffect(() => { onValidChange(changeStateValid(value, report)); }, [value, report, onValidChange]);

  // Drop a target that is no longer offered after the selection changed.
  useEffect(() => {
    if (report && value.targetStageId != null && !selectedTarget) {
      onChange({ ...value, targetStageId: null, assigneeId: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report]);

  if (q.isLoading) {
    return <p className="text-sm text-muted-foreground flex items-center gap-1.5"><Loader2 className="h-4 w-4 animate-spin" /> Checking lifecycles, stages and available transitions…</p>;
  }
  if (q.isError) return <p className="text-sm text-red-700">{(q.error as Error).message}</p>;
  if (!report) return null;

  return (
    <div className="space-y-4">
      {report.unreadable_ids.length > 0 && (
        <p className="text-xs text-amber-800">
          {report.unreadable_ids.length} selected document{report.unreadable_ids.length === 1 ? " is" : "s are"} not
          readable by you and will be left unchanged.{" "}
          <button className="underline" onClick={() => setIds(ids.filter((i) => !report.unreadable_ids.includes(i)))}>Deselect</button>
        </p>
      )}
      {!report.shared ? (
        <div className="rounded border border-amber-200 bg-amber-50 p-3 space-y-2" data-testid="bulk-state-mismatch">
          <p className="text-sm text-amber-900 flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4" />
            Only documents in the same lifecycle and the same stage can change state together. Your
            selection spans {report.groups.length} groups — keep one:
          </p>
          <ul className="space-y-1">
            {report.groups.map((g) => (
              <li key={`${g.lifecycle_id}:${g.stage_id}`} className="flex items-center justify-between gap-2 text-sm">
                <span>
                  <b>{g.document_ids.length}</b> in {g.lifecycle_name ?? "lifecycle"} · <b>{g.stage_name ?? "stage"}</b>
                </span>
                <Button size="sm" variant="outline" onClick={() => setIds(g.document_ids)}>Keep only these</Button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <>
          <p className="text-sm">
            All {report.groups[0]?.document_ids.length ?? 0} documents are in{" "}
            <b>{report.groups[0]?.lifecycle_name}</b> · <b>{report.groups[0]?.stage_name}</b>.
          </p>
          {report.targets.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No transition is available to you for every one of these documents.
            </p>
          ) : (
            <div className="space-y-1.5" role="radiogroup" aria-label="Target stage">
              <Label>Move to</Label>
              {report.targets.map((t) => {
                const disabled = !!t.disabled_reason;
                const checked = value.targetStageId === t.to_stage_id;
                return (
                  <label
                    key={t.to_stage_id}
                    className={cn(
                      "flex items-start gap-2 rounded border px-3 py-2 text-sm",
                      disabled ? "opacity-60 cursor-not-allowed" : "cursor-pointer hover:border-primary",
                      checked && "border-primary bg-primary/5",
                    )}
                    data-testid={`bulk-target-${t.to_stage_id}`}
                  >
                    <input
                      type="radio"
                      name="bulk-target"
                      disabled={disabled}
                      checked={checked}
                      onChange={() => onChange({ ...value, targetStageId: t.to_stage_id, assigneeId: null })}
                      className="mt-1"
                    />
                    <span className="flex-1">
                      <span className="font-medium">{t.to_stage_name}</span>
                      {t.comment_required && <span className="text-xs text-muted-foreground"> · comment required</span>}
                      {t.needs_assignee && !disabled && <span className="text-xs text-muted-foreground"> · assignee required</span>}
                      {disabled && (
                        <span className="block text-xs text-amber-800 flex items-center gap-1 mt-0.5">
                          <Lock className="h-3 w-3" /> {t.disabled_reason}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          {selectedTarget?.needs_assignee && (
            <div className="space-y-1.5">
              <Label htmlFor="bulk-assignee">Assign to <span className="text-red-600">*</span></Label>
              <select
                id="bulk-assignee"
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value={value.assigneeId ?? ""}
                onChange={(e) => onChange({ ...value, assigneeId: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="">Select a person eligible for every document…</option>
                {selectedTarget.candidates.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}{c.email ? ` (${c.email})` : ""}</option>
                ))}
              </select>
            </div>
          )}
          {selectedTarget && (
            <div className="space-y-1.5">
              <Label htmlFor="bulk-comment">
                Comment {selectedTarget.comment_required && <span className="text-red-600">*</span>}
              </Label>
              <Input
                id="bulk-comment"
                value={value.comment}
                onChange={(e) => onChange({ ...value, comment: e.target.value })}
                placeholder="Recorded on every document's transition"
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function changeStateValid(v: ChangeStateValue, report: TransitionOptionsReport | undefined): boolean {
  if (!report?.shared || v.targetStageId == null) return false;
  const t = report.targets.find((x) => x.to_stage_id === v.targetStageId);
  if (!t || t.disabled_reason) return false;
  if (t.needs_assignee && v.assigneeId == null) return false;
  if (t.comment_required && !v.comment.trim()) return false;
  return true;
}
