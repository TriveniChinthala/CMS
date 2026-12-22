import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, Loader2, XCircle } from "lucide-react";
import { apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { BulkJobProgress } from "./BulkJobProgress";
import {
  BULK_CONFIRM_THRESHOLD, DESTRUCTIVE_PERMISSION_ACTIONS, reasonLabel,
  type BulkJob, type PermissionAction, type PermissionReport,
} from "./bulk-types";

/**
 * Veeva-style bulk action flow, shared by every action in the documents bulk
 * toolbar and the cart:
 *
 *   Refine     — the selected documents, each with the server's permission
 *                verdict for THIS action (POST /bulk/calculate-permissions),
 *                deselectable one by one or "deselect all that can't be
 *                processed".
 *   Configure  — the action's own options (target stage, fields, binder …).
 *   Confirm    — a summary of exactly what will happen, before Finish. A
 *                destructive action (M5) on more than the confirmation
 *                threshold, or on the whole library ("select all matching"
 *                with no filter), also needs the number of documents it will
 *                change typed in before Finish enables.
 *   Result     — the queued job's live progress and per-document outcome.
 *
 * The permission verdicts are a preview computed with the executors' own gate
 * functions; the gates run again, per document, when the job executes.
 */

export type WizardStepKey = "refine" | "configure" | "confirm";

export type SubmitOutcome =
  | { kind: "job"; jobId: number }
  | { kind: "custom"; node: ReactNode };

const STEP_LABEL: Record<WizardStepKey | "result", string> = {
  refine: "Refine selection",
  configure: "Choose options",
  confirm: "Confirm",
  result: "Result",
};

export function BulkActionWizard({
  open,
  onOpenChange,
  title,
  description,
  initialIds,
  steps,
  permissionAction,
  renderConfigure,
  configureValid = true,
  renderSummary,
  renderConfirmExtra,
  finishValid = true,
  submit,
  finishLabel = "Finish",
  onFinished,
  wide = false,
  wholeLibrary = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  initialIds: number[];
  steps: WizardStepKey[];
  permissionAction: PermissionAction;
  renderConfigure?: (ctx: { ids: number[]; setIds: (ids: number[]) => void }) => ReactNode;
  configureValid?: boolean;
  renderSummary: (ctx: { ids: number[]; report: PermissionReport | undefined }) => ReactNode;
  /** Extra inputs on the Confirm step, below the typed confirmation (e.g. a
   *  password re-authentication, M6). */
  renderConfirmExtra?: () => ReactNode;
  /** False keeps Finish disabled (e.g. until renderConfirmExtra's inputs are filled). */
  finishValid?: boolean;
  /** `confirmCount` (M5) is set when the typed confirmation was required and
   *  given — send it as the request's `confirm_count`. It is the number of
   *  documents in the request, which is what the server checks. */
  submit: (ids: number[], confirmCount?: number) => Promise<SubmitOutcome>;
  finishLabel?: string;
  /** Called when a queued job reaches a terminal state (or a custom submit returns). */
  onFinished?: (job: BulkJob | null, ids: number[]) => void;
  wide?: boolean;
  /** The selection is "select all matching" with no filter or search — every
   *  document in the library the user can see. */
  wholeLibrary?: boolean;
}) {
  const [stepIdx, setStepIdx] = useState(0);
  const [ids, setIds] = useState<number[]>(initialIds);
  const [outcome, setOutcome] = useState<SubmitOutcome | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [typedCount, setTypedCount] = useState("");

  // A fresh open starts from the toolbar's current selection.
  useEffect(() => {
    if (open) { setStepIdx(0); setIds(initialIds); setOutcome(null); setSubmitting(false); setTypedCount(""); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const current: WizardStepKey | "result" = outcome ? "result" : steps[stepIdx] ?? "confirm";
  const needsReport = steps.includes("refine") || steps.includes("confirm");
  // Permissions are calculated ONCE per open (per action) for the whole
  // initial selection; deselecting in Refine only narrows what is shown and
  // counted, it never re-queries.
  const baseKey = initialIds.join(",");
  const reportQ = useQuery({
    queryKey: ["bulk-permissions", permissionAction, baseKey],
    queryFn: () => apiPost<PermissionReport>("/api/documents/bulk/calculate-permissions", {
      action: permissionAction, document_ids: initialIds,
    }),
    enabled: open && needsReport && initialIds.length > 0 && !outcome && (current === "refine" || current === "confirm"),
    staleTime: 30_000,
  });
  const report = useMemo<PermissionReport | undefined>(() => {
    const full = reportQ.data;
    if (!full) return undefined;
    const keep = new Set(ids);
    const documents = full.documents.filter((d) => keep.has(d.document_id));
    const denied: Record<string, number> = {};
    for (const d of documents) if (!d.allowed) denied[d.reason ?? "forbidden"] = (denied[d.reason ?? "forbidden"] ?? 0) + 1;
    const allowedIds = documents.filter((d) => d.allowed).map((d) => d.document_id);
    return { ...full, total: documents.length, allowed: allowedIds.length, allowed_ids: allowedIds, denied, documents };
  }, [reportQ.data, ids]);
  const deniedIds = useMemo(
    () => (report?.documents ?? []).filter((d) => !d.allowed).map((d) => d.document_id),
    [report],
  );

  // M5: typed confirmation for destructive actions. The server's threshold
  // (calculate-permissions) wins; the mirrored constant covers a failed report.
  const confirmThreshold = report && report.confirm_threshold !== undefined
    ? report.confirm_threshold
    : DESTRUCTIVE_PERMISSION_ACTIONS.includes(permissionAction) ? BULK_CONFIRM_THRESHOLD : null;
  const needsConfirm = confirmThreshold !== null && (ids.length > confirmThreshold || wholeLibrary);
  // The user types the number of documents that will actually change (M3's
  // actionable count) — reading it is the point.
  const expectedTyped = report ? report.allowed : ids.length;
  const confirmOk = !needsConfirm || typedCount.trim() === String(expectedTyped);

  async function finish() {
    if (!confirmOk) return;
    setSubmitting(true);
    try {
      const out = await submit(ids, needsConfirm ? ids.length : undefined);
      setOutcome(out);
      if (out.kind === "custom") onFinished?.(null, ids);
    } catch (e) {
      toast({ title: "Could not start the bulk action", description: (e as Error).message, variant: "destructive" });
    } finally {
      setSubmitting(false);
    }
  }

  const atLast = stepIdx === steps.length - 1;
  // M3: once the permission report is in, a selection in which no document
  // can act blocks both Next (out of Refine) and Finish — there is nothing to
  // do, and a job would only fail on every row.
  const noneActionable = !!report && report.allowed === 0;
  const canNext = (() => {
    if (ids.length === 0) return false;
    if (current === "configure") return configureValid;
    if (current === "refine") return !reportQ.isLoading && !noneActionable;
    return true;
  })();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn("max-h-[90vh] overflow-y-auto", wide ? "sm:max-w-3xl" : "sm:max-w-2xl")}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>

        {/* Step indicator */}
        <div className="flex items-center gap-1.5 text-[11px] flex-wrap" aria-label="Steps">
          {[...steps, "result" as const].map((s, i) => {
            const active = s === current;
            const done = outcome ? s !== "result" : i < stepIdx;
            return (
              <span key={s} className="flex items-center gap-1.5">
                <span className={cn(
                  "px-2 py-0.5 rounded-full border",
                  active && "bg-primary text-primary-foreground border-primary",
                  done && !active && "bg-emerald-50 text-emerald-700 border-emerald-200",
                )}>{STEP_LABEL[s]}</span>
                {i < steps.length && <span className="text-muted-foreground">→</span>}
              </span>
            );
          })}
        </div>

        {current === "refine" && (
          <RefineStep
            ids={ids}
            setIds={setIds}
            report={report}
            allRows={reportQ.data?.documents ?? []}
            loading={reportQ.isLoading || reportQ.isFetching}
            error={reportQ.error as Error | null}
            deniedIds={deniedIds}
          />
        )}
        {current === "configure" && renderConfigure?.({ ids, setIds })}
        {current === "confirm" && (
          <div className="space-y-3">
            <PermissionSummary report={report} loading={reportQ.isLoading} count={ids.length} />
            {renderSummary({ ids, report })}
            {needsConfirm && (
              <TypedConfirmation
                expected={expectedTyped}
                selected={ids.length}
                wholeLibrary={wholeLibrary}
                value={typedCount}
                onChange={setTypedCount}
                disabled={!report || noneActionable}
              />
            )}
            {renderConfirmExtra?.()}
          </div>
        )}
        {current === "result" && outcome?.kind === "job" && (
          <BulkJobProgress jobId={outcome.jobId} onFinished={(job) => onFinished?.(job, ids)} />
        )}
        {current === "result" && outcome?.kind === "custom" && outcome.node}

        {noneActionable && (current === "refine" || current === "confirm") && (
          <p className="text-sm text-amber-900 flex items-center gap-1.5" data-testid="bulk-none-actionable">
            <XCircle className="h-4 w-4" />
            None of the selected documents can be processed for this action, so there is nothing to do.
            Close this dialog and choose documents you can act on.
          </p>
        )}

        <DialogFooter className="gap-2">
          {current === "result" ? (
            <Button onClick={() => onOpenChange(false)}>Close</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              {stepIdx > 0 && (
                <Button variant="outline" onClick={() => setStepIdx((i) => i - 1)} disabled={submitting}>
                  <ArrowLeft className="h-4 w-4 mr-1" /> Back
                </Button>
              )}
              {!atLast ? (
                <Button onClick={() => setStepIdx((i) => i + 1)} disabled={!canNext}>
                  Next <ArrowRight className="h-4 w-4 ml-1" />
                </Button>
              ) : (
                <Button
                  onClick={() => void finish()}
                  disabled={submitting || ids.length === 0 || reportQ.isLoading || noneActionable || !confirmOk || !finishValid}
                  data-testid="bulk-wizard-finish"
                >
                  {submitting && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                  {finishLabel} ({report ? report.allowed : ids.length})
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * M5: the typed confirmation shown in the Confirm step of a destructive action
 * above the threshold, or on the whole library.
 */
function TypedConfirmation({
  expected, selected, wholeLibrary, value, onChange, disabled,
}: {
  expected: number;
  selected: number;
  wholeLibrary: boolean;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  const doc = (k: number) => `${k.toLocaleString()} document${k === 1 ? "" : "s"}`;
  const matches = value.trim() === String(expected);
  return (
    <div className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm space-y-2 text-amber-950" data-testid="bulk-typed-confirmation">
      {wholeLibrary && (
        <p className="flex items-start gap-1.5 font-medium" data-testid="bulk-whole-library-warning">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          This selection is every document in the library (no filter or search is applied).
        </p>
      )}
      <p>
        This will change <b>{doc(expected)}</b>
        {selected !== expected ? <> ({doc(selected - expected)} of the {selected.toLocaleString()} selected will be skipped)</> : null}.
        To confirm, type the number of documents that will be changed.
      </p>
      <Input
        inputMode="numeric"
        autoComplete="off"
        aria-label="Number of documents that will be changed"
        placeholder="Type the number"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className="max-w-[12rem] bg-background"
        data-testid="bulk-confirm-count"
      />
      {value.trim() !== "" && !matches && (
        <p className="text-xs text-red-700">That is not the number of documents that will be changed.</p>
      )}
    </div>
  );
}

function PermissionSummary({ report, loading, count }: { report: PermissionReport | undefined; loading: boolean; count: number }) {
  if (loading || !report) {
    return (
      <p className="text-sm text-muted-foreground flex items-center gap-1.5">
        <Loader2 className="h-4 w-4 animate-spin" /> Calculating permissions for {count} document{count === 1 ? "" : "s"}…
      </p>
    );
  }
  const denied = Object.entries(report.denied);
  return (
    <div className="rounded border px-3 py-2 text-sm space-y-1" data-testid="bulk-permission-summary">
      <p className="flex items-center gap-1.5">
        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
        You can act on <b>{report.allowed}</b> of {report.total} selected document{report.total === 1 ? "" : "s"}.
      </p>
      {denied.length > 0 && (
        <ul className="text-xs text-amber-900 pl-6 list-disc">
          {denied.map(([reason, n]) => (
            <li key={reason}>{n} — {reasonLabel(reason)} (will be left unchanged)</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RefineStep({
  ids, setIds, report, allRows, loading, error, deniedIds,
}: {
  ids: number[];
  setIds: (ids: number[]) => void;
  report: PermissionReport | undefined;
  /** Every document of the initial selection — deselected ones stay listed
   *  (unchecked) so they can be re-added before moving on. */
  allRows: PermissionReport["documents"];
  loading: boolean;
  error: Error | null;
  deniedIds: number[];
}) {
  const rows = allRows;
  const kept = new Set(ids);

  if (error) return <p className="text-sm text-red-700">{error.message}</p>;
  return (
    <div className="space-y-2">
      <PermissionSummary report={report} loading={loading && !report} count={ids.length} />
      {deniedIds.length > 0 && (
        <Button size="sm" variant="outline" onClick={() => setIds(ids.filter((i) => !deniedIds.includes(i)))}>
          Deselect the {deniedIds.length} that can&apos;t be processed
        </Button>
      )}
      <div className="border rounded max-h-72 overflow-y-auto" data-testid="bulk-refine-list">
        <table className="w-full text-xs">
          <thead className="bg-muted/50 sticky top-0">
            <tr>
              <th className="w-8 p-1.5" />
              <th className="text-left p-1.5">Document</th>
              <th className="text-left p-1.5">Stage</th>
              <th className="text-left p-1.5">Can act?</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.document_id} className={cn("border-t", !kept.has(d.document_id) && "opacity-50")}>
                <td className="p-1.5">
                  <Checkbox
                    checked={kept.has(d.document_id)}
                    aria-label={`Keep ${d.document_number ?? d.document_id} in the selection`}
                    onCheckedChange={(c) => setIds(c ? [...ids, d.document_id] : ids.filter((i) => i !== d.document_id))}
                  />
                </td>
                <td className="p-1.5">
                  {d.document_number
                    ? <><span className="font-mono">{d.document_number}</span> <span className="text-muted-foreground">{d.title}</span></>
                    : <span className="font-mono text-muted-foreground">#{d.document_id}</span>}
                </td>
                <td className="p-1.5 text-muted-foreground">{d.current_stage_name ?? ""}</td>
                <td className="p-1.5">
                  {d.allowed
                    ? <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" /> Yes</span>
                    : <span className="inline-flex items-center gap-1 text-amber-800"><XCircle className="h-3.5 w-3.5" /> {reasonLabel(d.reason, d.message)}</span>}
                </td>
              </tr>
            ))}
            {rows.length === 0 && loading && (
              <tr><td colSpan={4} className="p-3 text-center text-muted-foreground">Loading…</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <IncludedCount ids={ids} report={report} />
    </div>
  );
}

/**
 * M3: "will be included" counts the documents the action can actually
 * process; the rest of the selection is named as skipped (the reasons are
 * listed in the summary above and per row).
 */
function IncludedCount({ ids, report }: { ids: number[]; report: PermissionReport | undefined }) {
  const doc = (k: number) => `${k} document${k === 1 ? "" : "s"}`;
  if (!report) return <p className="text-xs text-muted-foreground">{doc(ids.length)} selected.</p>;
  const skipped = report.total - report.allowed;
  return (
    <p className="text-xs text-muted-foreground" data-testid="bulk-included-count">
      {doc(report.allowed)} will be included.
      {skipped > 0 && <> {doc(skipped)} will be skipped and left unchanged.</>}
    </p>
  );
}
