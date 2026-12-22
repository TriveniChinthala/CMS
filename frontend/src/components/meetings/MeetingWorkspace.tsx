import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, CheckCheck, ExternalLink, FileText, Loader2, Sparkles, X,
} from "lucide-react";
import ReviewSummary from "@/components/ai/ReviewSummary";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { apiFetch, apiPatch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { MEETINGS_BASE, MeetingStatusChip, type ReviewMeeting } from "@/pages/review-meetings";

/**
 * MLR committee meeting mode.
 *
 * A focused, three-panel surface for working an agenda live: the list on the
 * left, the item under discussion in the middle, the decision being recorded on
 * the right. It is a separate mode rather than extra columns on the agenda table
 * because a committee works ONE item at a time and everything else on screen is
 * a distraction from the one they are on.
 *
 * WHAT IT DOES NOT DO: recording a decision here does not move the document.
 * Deciding and executing are deliberately separate steps — the committee works
 * the whole agenda, then the chair executes the approvals in one authenticated
 * action at the bottom. That is how the meeting actually runs, and it means a
 * decision can be revised during the meeting without a workflow transition
 * having already happened.
 */

export interface WorkspaceAgendaItem {
  id: number;
  document_id: number;
  document_number: string;
  title: string;
  current_stage_id: number;
  current_stage_name: string | null;
  added_by: number;
  added_at: string;
  decision: MeetingDecision | null;
  decision_by: number | null;
  decision_by_name: string | null;
  decision_at: string | null;
  decision_notes: string | null;
  conditions: string | null;
  discussion_summary: string | null;
  brand_name: string | null;
  compliance_risk_score: number | null;
}

export type MeetingDecision =
  | "approved"
  | "approved_with_conditions"
  | "rejected"
  | "deferred";

const DECISION_OPTIONS: { value: MeetingDecision; label: string; tone: string }[] = [
  { value: "approved", label: "Approved", tone: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  { value: "approved_with_conditions", label: "Approved with conditions", tone: "bg-sky-50 text-sky-700 border-sky-200" },
  { value: "rejected", label: "Rejected", tone: "bg-rose-50 text-rose-700 border-rose-200" },
  { value: "deferred", label: "Deferred", tone: "bg-amber-50 text-amber-700 border-amber-200" },
];

export function DecisionChip({ decision }: { decision: MeetingDecision | null }) {
  if (!decision) {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border bg-muted text-muted-foreground whitespace-nowrap">
        Pending
      </span>
    );
  }
  const opt = DECISION_OPTIONS.find((o) => o.value === decision);
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border whitespace-nowrap ${opt?.tone ?? ""}`}>
      {opt?.label ?? decision}
    </span>
  );
}

interface DocumentClaimRow {
  claim_id: number;
  claim_text: string;
  claim_type: string;
}

interface SignedBatchRow {
  document_id: number;
  esignature_id: number | null;
  approval_code: string | null;
  binding_hash: string | null;
}

export interface SignedBatchResult {
  meeting_id: number;
  requested_ids: number[];
  succeeded: number;
  failed: number;
  succeeded_rows: SignedBatchRow[];
  errors: { document_id: number; error: string; status: number; message?: string }[];
}

interface Stage { id: number; name: string }

export default function MeetingWorkspace({
  meeting, agenda, onExit,
}: {
  meeting: ReviewMeeting;
  agenda: WorkspaceAgendaItem[];
  onExit: () => void;
}) {
  const qc = useQueryClient();
  const meetingId = meeting.id;
  const [selectedId, setSelectedId] = useState<number | null>(
    agenda.find((a) => !a.decision)?.document_id ?? agenda[0]?.document_id ?? null,
  );
  const [executing, setExecuting] = useState(false);
  const [lastResult, setLastResult] = useState<SignedBatchResult | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["review-meetings", meetingId] });
    void qc.invalidateQueries({ queryKey: ["review-meetings"] });
  };

  const selected = agenda.find((a) => a.document_id === selectedId) ?? null;

  const tally = useMemo(() => {
    const t = { approved: 0, approved_with_conditions: 0, rejected: 0, deferred: 0, pending: 0 };
    for (const a of agenda) {
      if (a.decision) t[a.decision] += 1;
      else t.pending += 1;
    }
    return t;
  }, [agenda]);

  const approvedIds = agenda.filter((a) => a.decision === "approved").map((a) => a.document_id);

  const statusMut = useMutation({
    mutationFn: (action: "start" | "complete") =>
      apiPost<{ meeting: ReviewMeeting }>(`${MEETINGS_BASE}/${meetingId}/${action}`, {}),
    onSuccess: () => { refresh(); },
    onError: (e: Error) =>
      toast({ title: "Could not change meeting status", description: e.message, variant: "destructive" }),
  });

  const minutesMut = useMutation({
    mutationFn: () => apiPost<{ minutes: string }>(`${MEETINGS_BASE}/${meetingId}/generate-minutes`, {}),
    onSuccess: () => { toast({ title: "Meeting minutes generated" }); refresh(); },
    onError: (e: Error & { code?: string }) =>
      toast({
        title: "Could not generate minutes",
        description: e.code === "ai_unavailable"
          ? "AI is not configured on this server."
          : e.message,
        variant: "destructive",
      }),
  });

  const status = meeting.meeting_status ?? "scheduled";

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background">
      {/* ---------------- top bar ---------------- */}
      <header className="flex items-center gap-3 border-b px-4 py-2.5 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-base font-semibold">{meeting.title}</h1>
            <MeetingStatusChip status={status} />
          </div>
          <p className="text-xs text-muted-foreground">
            {agenda.length} item{agenda.length === 1 ? "" : "s"} · {tally.pending} awaiting a decision
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {status === "scheduled" && (
            <Button size="sm" onClick={() => statusMut.mutate("start")} disabled={statusMut.isPending}
              data-testid="button-start-meeting">
              Start Meeting
            </Button>
          )}
          {status === "in_progress" && (
            <Button size="sm" variant="outline" onClick={() => statusMut.mutate("complete")}
              disabled={statusMut.isPending} data-testid="button-end-meeting">
              End Meeting
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onExit} aria-label="Leave meeting mode">
            <X className="h-4 w-4" />
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* ---------------- left: agenda ---------------- */}
        <aside className="w-72 shrink-0 overflow-y-auto border-r">
          <ul className="divide-y">
            {agenda.map((a, i) => (
              <li key={a.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(a.document_id)}
                  className={`w-full px-3 py-2.5 text-left hover:bg-muted/60 ${
                    a.document_id === selectedId ? "bg-primary/5 border-l-2 border-l-primary" : "border-l-2 border-l-transparent"
                  }`}
                  data-testid={`agenda-item-${a.document_id}`}
                >
                  <div className="flex items-start gap-2">
                    <span className="mt-0.5 text-[10px] font-mono text-muted-foreground">{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{a.title}</div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {a.document_number}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {a.brand_name && (
                          <span className="inline-flex items-center rounded border border-indigo-200 bg-indigo-50 px-1 py-0.5 text-[10px] text-indigo-700">
                            {a.brand_name}
                          </span>
                        )}
                        <DecisionChip decision={a.decision} />
                      </div>
                    </div>
                  </div>
                </button>
              </li>
            ))}
            {agenda.length === 0 && (
              <li className="p-4 text-sm text-muted-foreground">Nothing on the agenda.</li>
            )}
          </ul>
        </aside>

        {/* ---------------- centre: the item under discussion ---------------- */}
        <main className="min-w-0 flex-1 overflow-y-auto p-4">
          {selected ? <DocumentReviewPane item={selected} /> : (
            <p className="text-sm text-muted-foreground">Select an item from the agenda.</p>
          )}
        </main>

        {/* ---------------- right: decision ---------------- */}
        <aside className="w-80 shrink-0 overflow-y-auto border-l p-4">
          {selected ? (
            <DecisionPanel
              key={selected.document_id}
              meetingId={meetingId}
              item={selected}
              onSaved={refresh}
            />
          ) : (
            <p className="text-sm text-muted-foreground">No item selected.</p>
          )}
        </aside>
      </div>

      {/* ---------------- bottom bar ---------------- */}
      <footer className="shrink-0 border-t px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">
            <span className="font-medium">
              {agenda.length - tally.pending} of {agenda.length} reviewed
            </span>
            {agenda.length - tally.pending > 0 && (
              <span className="text-muted-foreground">
                {" — "}
                {[
                  tally.approved ? `${tally.approved} Approved` : null,
                  tally.approved_with_conditions ? `${tally.approved_with_conditions} Approved with conditions` : null,
                  tally.rejected ? `${tally.rejected} Rejected` : null,
                  tally.deferred ? `${tally.deferred} Deferred` : null,
                ].filter(Boolean).join(", ")}
              </span>
            )}
          </p>
          <div className="ml-auto flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => minutesMut.mutate()}
              disabled={minutesMut.isPending || agenda.length === 0}
              data-testid="button-generate-minutes"
            >
              {minutesMut.isPending
                ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                : <Sparkles className="mr-1.5 h-3.5 w-3.5" />}
              Generate Meeting Minutes
            </Button>
            <a href={`${MEETINGS_BASE}/${meetingId}/minutes?format=pdf`}>
              <Button size="sm" variant="outline" disabled={!meeting.ai_meeting_summary}>
                <FileText className="mr-1.5 h-3.5 w-3.5" /> Minutes PDF
              </Button>
            </a>
            <Button
              size="sm"
              onClick={() => setExecuting(true)}
              disabled={approvedIds.length === 0}
              title={approvedIds.length === 0 ? "No items are marked Approved yet." : undefined}
              data-testid="button-execute-batch-approval"
            >
              <CheckCheck className="mr-1.5 h-3.5 w-3.5" />
              Execute Batch Approval ({approvedIds.length})
            </Button>
          </div>
        </div>
        {lastResult && <BatchOutcome result={lastResult} agenda={agenda} />}
      </footer>

      {executing && (
        <ExecuteApprovalDialog
          meetingId={meetingId}
          documentIds={approvedIds}
          onClose={() => setExecuting(false)}
          onDone={(r) => { setExecuting(false); setLastResult(r); refresh(); }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Centre pane
// ---------------------------------------------------------------------------

function DocumentReviewPane({ item }: { item: WorkspaceAgendaItem }) {
  const claimsQ = useQuery({
    queryKey: ["document-claims", item.document_id],
    queryFn: () => apiFetch<DocumentClaimRow[]>(`/api/documents/${item.document_id}/claims`),
  });

  const claims = claimsQ.data ?? [];
  const risk = item.compliance_risk_score;

  return (
    <div className="space-y-4">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold">{item.title}</h2>
          <Link
            to={`/app/documents/${item.document_id}`}
            target="_blank"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            Open full document <ExternalLink className="h-3 w-3" />
          </Link>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{item.document_number}</span>
          {item.brand_name && <span>· {item.brand_name}</span>}
          {item.current_stage_name && <span>· {item.current_stage_name}</span>}
          {risk != null && (
            <span
              className={`inline-flex items-center rounded border px-1.5 py-0.5 ${
                risk >= 70
                  ? "border-rose-200 bg-rose-50 text-rose-700"
                  : risk >= 40
                    ? "border-amber-200 bg-amber-50 text-amber-700"
                    : "border-emerald-200 bg-emerald-50 text-emerald-700"
              }`}
            >
              Compliance risk {risk}
            </span>
          )}
        </div>
      </div>

      {/* The same AI Review Summary card the document detail page shows, reused
          rather than reimplemented so the committee reads exactly what the
          reviewer read. */}
      <ReviewSummary documentId={item.document_id} />

      <Card className="p-3">
        <h3 className="mb-2 text-sm font-medium">Claims ({claims.length})</h3>
        {claimsQ.isLoading && <p className="text-xs text-muted-foreground">Loading…</p>}
        {!claimsQ.isLoading && claims.length === 0 && (
          <p className="text-xs text-muted-foreground">No claims are linked to this document.</p>
        )}
        {claims.length > 0 && (
          <ul className="space-y-1.5">
            {claims.map((c) => (
              <li key={c.claim_id} className="text-sm">
                <span className="mr-1.5 inline-flex items-center rounded border bg-muted px-1 py-0.5 text-[10px]">
                  {c.claim_type}
                </span>
                {c.claim_text}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {item.decision && (
        <Alert>
          <AlertDescription className="text-xs">
            Current decision: <strong>{item.decision.replace(/_/g, " ")}</strong>
            {item.decision_by_name ? ` — recorded by ${item.decision_by_name}` : ""}
            {item.decision_at ? ` on ${new Date(item.decision_at).toLocaleString()}` : ""}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Right panel
// ---------------------------------------------------------------------------

function DecisionPanel({
  meetingId, item, onSaved,
}: {
  meetingId: number; item: WorkspaceAgendaItem; onSaved: () => void;
}) {
  const [decision, setDecision] = useState<MeetingDecision | "">(item.decision ?? "");
  const [conditions, setConditions] = useState(item.conditions ?? "");
  const [notes, setNotes] = useState(item.decision_notes ?? "");
  const [discussion, setDiscussion] = useState(item.discussion_summary ?? "");
  const [error, setError] = useState<string | null>(null);

  const mut = useMutation({
    mutationFn: () =>
      apiPatch(`${MEETINGS_BASE}/${meetingId}/documents/${item.document_id}/decision`, {
        decision,
        conditions,
        decision_notes: notes,
        discussion_summary: discussion,
      }),
    onSuccess: () => { toast({ title: "Decision recorded" }); setError(null); onSaved(); },
    onError: (e: Error) => setError(e.message),
  });

  const needsConditions = decision === "approved_with_conditions";
  const needsNotes = decision === "rejected" || decision === "deferred";
  const canSave =
    decision !== "" &&
    (!needsConditions || conditions.trim().length > 0) &&
    (!needsNotes || notes.trim().length > 0);

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold">Record Decision</h3>

      <div className="space-y-1.5">
        {DECISION_OPTIONS.map((o) => (
          <label
            key={o.value}
            className={`flex cursor-pointer items-center gap-2 rounded-md border p-2 text-sm ${
              decision === o.value ? "border-primary bg-primary/5" : ""
            }`}
          >
            <input
              type="radio"
              name="decision"
              value={o.value}
              checked={decision === o.value}
              onChange={() => { setDecision(o.value); setError(null); }}
              data-testid={`radio-decision-${o.value}`}
            />
            {o.label}
          </label>
        ))}
      </div>

      {needsConditions && (
        <div className="space-y-1.5">
          <Label htmlFor="decision-conditions">
            Conditions <span className="text-destructive">*</span>
          </Label>
          <Textarea
            id="decision-conditions"
            rows={3}
            value={conditions}
            onChange={(e) => setConditions(e.target.value)}
            placeholder="What must happen before this may be used?"
            data-testid="textarea-conditions"
          />
        </div>
      )}

      {needsNotes && (
        <div className="space-y-1.5">
          <Label htmlFor="decision-notes">
            Reason <span className="text-destructive">*</span>
          </Label>
          <Textarea
            id="decision-notes"
            rows={3}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="What has to change, or what is this waiting on?"
            data-testid="textarea-decision-notes"
          />
        </div>
      )}

      <div className="space-y-1.5">
        <Label htmlFor="decision-discussion">Discussion notes</Label>
        <Textarea
          id="decision-discussion"
          rows={4}
          value={discussion}
          onChange={(e) => setDiscussion(e.target.value)}
          placeholder="What the committee discussed on this item."
          data-testid="textarea-discussion"
        />
      </div>

      {error && <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}

      <Button
        className="w-full"
        size="sm"
        disabled={!canSave || mut.isPending}
        onClick={() => mut.mutate()}
        data-testid="button-record-decision"
      >
        {mut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Record Decision"}
      </Button>

      <p className="text-[11px] text-muted-foreground">
        Recording a decision does not move the document. Approvals are executed together at the end
        of the meeting, where you sign once and each document receives its own signature.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

function ExecuteApprovalDialog({
  meetingId, documentIds, onClose, onDone,
}: {
  meetingId: number;
  documentIds: number[];
  onClose: () => void;
  onDone: (r: SignedBatchResult) => void;
}) {
  const [stageId, setStageId] = useState("");
  const [password, setPassword] = useState("");
  const [meaning, setMeaning] = useState("");
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const stagesQ = useQuery({
    queryKey: ["stages"],
    queryFn: () => apiFetch<Stage[] | { stages: Stage[] }>("/api/stages"),
  });
  const stages: Stage[] = Array.isArray(stagesQ.data) ? stagesQ.data : (stagesQ.data?.stages ?? []);

  const mut = useMutation({
    mutationFn: () =>
      apiPost<SignedBatchResult>(`${MEETINGS_BASE}/${meetingId}/batch-approve-signed`, {
        document_ids: documentIds,
        target_stage_id: Number(stageId),
        password,
        signature_meaning: meaning.trim() || "approved",
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      }),
    onSuccess: (r) => {
      toast({
        title: "Batch approval complete",
        description: `${r.succeeded} approved, ${r.failed} could not.`,
      });
      setPassword("");
      onDone(r);
    },
    onError: (e: Error & { code?: string }) =>
      setError(
        e.code === "invalid_credentials"
          ? "That password was not accepted."
          : e.code === "rate_limited"
            ? "Too many attempts. Wait a minute and try again."
            : e.message,
      ),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle>Execute Batch Approval</DialogTitle>
          <DialogDescription>
            {documentIds.length} document{documentIds.length === 1 ? "" : "s"} marked Approved will be
            transitioned. You sign once; each document receives its own electronic signature bound to
            its own content.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="exec-stage">Target stage <span className="text-destructive">*</span></Label>
            <SearchableSelect
              options={stages.map((s) => ({ value: String(s.id), label: s.name }))}
              value={stageId}
              onChange={(v) => { setStageId(v); setError(null); }}
              placeholder={stagesQ.isLoading ? "Loading…" : "Select a stage…"}
              searchPlaceholder="Search stages…"
              emptyLabel="No stages found."
              disabled={stagesQ.isLoading}
              id="exec-stage"
              testId="select-exec-stage"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="exec-meaning">Signature meaning</Label>
            <Input
              id="exec-meaning"
              value={meaning}
              onChange={(e) => setMeaning(e.target.value)}
              placeholder="approved"
              data-testid="input-signature-meaning"
            />
            <p className="text-[11px] text-muted-foreground">
              Must be one of the meanings configured on the target stage.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="exec-comment">Comment <span className="font-normal text-muted-foreground">(optional)</span></Label>
            <Textarea
              id="exec-comment"
              rows={2}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="exec-password">Your password <span className="text-destructive">*</span></Label>
            <Input
              id="exec-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => { setPassword(e.target.value); setError(null); }}
              data-testid="input-batch-password"
            />
          </div>
          <Alert>
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription className="text-xs">
              This is an electronic signature on each document listed. It is recorded against your
              name and cannot be withdrawn.
            </AlertDescription>
          </Alert>
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!stageId || !password || mut.isPending}
            data-testid="button-confirm-batch-signed"
          >
            {mut.isPending
              ? <><Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />Signing…</>
              : "Sign & Approve"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BatchOutcome({
  result, agenda,
}: { result: SignedBatchResult; agenda: WorkspaceAgendaItem[] }) {
  const label = (docId: number) => {
    const item = agenda.find((a) => a.document_id === docId);
    return item ? `${item.document_number} — ${item.title}` : `Document #${docId}`;
  };
  return (
    <div className="mt-2 max-h-28 overflow-y-auto rounded border p-2">
      <p className="text-xs font-medium">
        Last run: {result.succeeded} approved, {result.failed} could not.
      </p>
      {result.succeeded_rows.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {result.succeeded_rows.map((r) => (
            <li key={r.document_id} className="text-[11px] text-emerald-700">
              {label(r.document_id)} — signature #{r.esignature_id}
              {r.approval_code ? `, code ${r.approval_code}` : ""}
            </li>
          ))}
        </ul>
      )}
      {result.errors.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {result.errors.map((e) => (
            <li key={e.document_id} className="text-[11px] text-rose-700">
              {label(e.document_id)} — {e.message ?? e.error}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
