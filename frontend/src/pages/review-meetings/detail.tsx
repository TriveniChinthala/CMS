import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCheck, FileText, Loader2, Plus, Presentation, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { DocumentPicker } from "@/components/documents/document-picker";
import { apiDelete, apiFetch, apiPatch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { MEETINGS_BASE, MeetingStatusChip, formatSchedule, type ReviewMeeting } from "../review-meetings";
import MeetingWorkspace, {
  DecisionChip, type WorkspaceAgendaItem,
} from "@/components/meetings/MeetingWorkspace";

/**
 * Review meeting detail — Roadmap #24.
 *
 * Three things: the agenda (add/remove), the meeting notes, and batch approval.
 *
 * The batch result is surfaced per row rather than as a single success/failure
 * banner, because that is what bulkTransition actually returns and the detail
 * matters: a document that could not move because its target stage requires an
 * e-signature is a completely different situation from one the caller is not
 * authorized for, and both are normal outcomes of a real batch.
 */

type AgendaItem = WorkspaceAgendaItem;

interface BulkItemError {
  document_id: number;
  error: string;
  message?: string;
  status?: number;
}

interface BatchResult {
  meeting_id: number;
  requested_ids: number[];
  succeeded: number;
  failed: number;
  succeeded_ids: number[];
  errors: BulkItemError[];
}

interface Stage {
  id: number;
  name: string;
}

export default function ReviewMeetingDetail() {
  const { id } = useParams<{ id: string }>();
  const meetingId = Number(id);
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [notes, setNotes] = useState("");
  const [notesDirty, setNotesDirty] = useState(false);
  const [adding, setAdding] = useState(false);
  const [approving, setApproving] = useState(false);
  const [lastResult, setLastResult] = useState<BatchResult | null>(null);
  const [meetingMode, setMeetingMode] = useState(false);

  const key = ["review-meetings", meetingId];
  const meetingQ = useQuery({
    queryKey: key,
    queryFn: () =>
      apiFetch<{ meeting: ReviewMeeting; agenda: AgendaItem[] }>(`${MEETINGS_BASE}/${meetingId}`),
    enabled: Number.isFinite(meetingId),
  });

  // Seed the notes box once the meeting loads, but never clobber an edit the
  // user is part-way through.
  useEffect(() => {
    if (meetingQ.data && !notesDirty) setNotes(meetingQ.data.meeting.notes ?? "");
  }, [meetingQ.data, notesDirty]);

  const refresh = () => void qc.invalidateQueries({ queryKey: key });

  const saveNotesMut = useMutation({
    mutationFn: () => apiPatch<{ meeting: ReviewMeeting }>(`${MEETINGS_BASE}/${meetingId}`, { notes }),
    onSuccess: () => {
      toast({ title: "Notes saved" });
      setNotesDirty(false);
      refresh();
      void qc.invalidateQueries({ queryKey: ["review-meetings"] });
    },
    onError: (e: Error) =>
      toast({ title: "Could not save notes", description: e.message, variant: "destructive" }),
  });

  const removeMut = useMutation({
    mutationFn: (documentId: number) =>
      apiDelete(`${MEETINGS_BASE}/${meetingId}/documents/${documentId}`),
    onSuccess: refresh,
    onError: (e: Error) =>
      toast({ title: "Could not remove document", description: e.message, variant: "destructive" }),
  });

  if (!Number.isFinite(meetingId)) return <div className="p-8">Invalid meeting.</div>;
  if (meetingQ.isLoading) {
    return (
      <div className="p-8 text-sm text-muted-foreground">
        <Loader2 className="inline h-4 w-4 mr-2 animate-spin" />Loading…
      </div>
    );
  }
  if (!meetingQ.data) {
    return (
      <div className="p-8">
        <p className="text-sm text-muted-foreground">This meeting could not be found.</p>
        <Button variant="outline" size="sm" className="mt-3" onClick={() => navigate("/app/review-meetings")}>
          Back to meetings
        </Button>
      </div>
    );
  }

  const { meeting, agenda } = meetingQ.data;

  // Meeting mode takes the whole viewport — it is the surface a committee works
  // from live, and the page underneath is the preparation/admin view.
  if (meetingMode) {
    return (
      <MeetingWorkspace
        meeting={meeting}
        agenda={agenda}
        onExit={() => setMeetingMode(false)}
      />
    );
  }

  const decided = agenda.filter((a) => a.decision).length;

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto">
      <Link
        to="/app/review-meetings"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> Review Meetings
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold">{meeting.title}</h1>
            <MeetingStatusChip status={meeting.meeting_status} />
          </div>
          <p className="text-sm text-muted-foreground mt-1">
            {formatSchedule(meeting.scheduled_at)}
            {agenda.length > 0 && ` · ${decided} of ${agenda.length} decided`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setAdding(true)} data-testid="button-add-to-agenda">
            <Plus className="h-3.5 w-3.5 mr-1.5" /> Add Document
          </Button>
          <Button
            variant="outline"
            onClick={() => setMeetingMode(true)}
            disabled={agenda.length === 0}
            title={agenda.length === 0 ? "Add documents to the agenda first." : undefined}
            data-testid="button-enter-meeting-mode"
          >
            <Presentation className="h-3.5 w-3.5 mr-1.5" /> Meeting Mode
          </Button>
          <Button
            onClick={() => setApproving(true)}
            disabled={agenda.length === 0}
            title={agenda.length === 0 ? "Add documents to the agenda first." : undefined}
            data-testid="button-batch-approve"
          >
            <CheckCheck className="h-3.5 w-3.5 mr-1.5" /> Batch Approve
          </Button>
        </div>
      </div>

      <h2 className="text-lg font-semibold mb-2">Agenda</h2>
      <Card className="p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Document</TableHead>
                <TableHead>Stage</TableHead>
                <TableHead>Decision</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {agenda.length === 0 && (
                <TableRow><TableCell colSpan={4} className="py-6 text-sm text-muted-foreground">
                  Nothing on the agenda yet.
                </TableCell></TableRow>
              )}
              {agenda.map((a) => (
                <TableRow key={a.id} data-testid={`row-agenda-${a.document_id}`}>
                  <TableCell>
                    <Link
                      to={`/app/documents/${a.document_id}`}
                      className="text-sm font-medium hover:underline"
                    >
                      {a.title}
                    </Link>
                    <div className="text-xs text-muted-foreground font-mono">{a.document_number}</div>
                  </TableCell>
                  <TableCell className="text-sm">{a.current_stage_name ?? "—"}</TableCell>
                  <TableCell>
                    <DecisionChip decision={a.decision} />
                    {a.conditions && (
                      <div className="mt-0.5 text-[11px] text-muted-foreground line-clamp-2">
                        {a.conditions}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${a.document_number}`}
                      disabled={removeMut.isPending}
                      onClick={() => removeMut.mutate(a.document_id)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>
      <p className="mt-2 text-xs text-muted-foreground">
        The agenda shows only documents you have access to. Others may see different items.
      </p>

      {lastResult && <BatchResultPanel result={lastResult} agenda={agenda} />}

      {meeting.ai_meeting_summary && (
        <>
          <div className="mt-8 flex items-center justify-between">
            <h2 className="text-lg font-semibold">Meeting Minutes</h2>
            <a href={`${MEETINGS_BASE}/${meetingId}/minutes?format=pdf`}>
              <Button size="sm" variant="outline">
                <FileText className="h-3.5 w-3.5 mr-1.5" /> Download PDF
              </Button>
            </a>
          </div>
          <Card className="mt-2 p-4">
            <pre className="whitespace-pre-wrap font-sans text-sm">{meeting.ai_meeting_summary}</pre>
            <p className="mt-3 text-xs text-muted-foreground">
              AI-drafted from the decisions of record. The decisions in the agenda table above are
              the authoritative record; where the two differ, the table governs.
            </p>
          </Card>
        </>
      )}

      <h2 className="text-lg font-semibold mt-8 mb-2">Meeting Notes</h2>
      <Textarea
        rows={6}
        value={notes}
        onChange={(e) => { setNotes(e.target.value); setNotesDirty(true); }}
        placeholder="Attendance, scope, anything agreed that is not about one specific document…"
        data-testid="textarea-meeting-notes"
      />
      <p className="mt-1 text-xs text-muted-foreground">
        Per-document decisions are recorded on each document's own approval history and audit
        trail — these notes are for the meeting itself.
      </p>
      <div className="mt-2">
        <Button
          size="sm"
          disabled={!notesDirty || saveNotesMut.isPending}
          onClick={() => saveNotesMut.mutate()}
          data-testid="button-save-notes"
        >
          {saveNotesMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save Notes"}
        </Button>
      </div>

      {adding && (
        <AddDocumentDialog
          meetingId={meetingId}
          existing={agenda.map((a) => a.document_id)}
          onClose={() => setAdding(false)}
          onDone={() => { setAdding(false); refresh(); }}
        />
      )}
      {approving && (
        <BatchApproveDialog
          meetingId={meetingId}
          agendaCount={agenda.length}
          onClose={() => setApproving(false)}
          onDone={(result) => {
            setApproving(false);
            setLastResult(result);
            refresh();
          }}
        />
      )}
    </div>
  );
}

/**
 * The per-row outcome of the last batch.
 *
 * Deliberately not collapsed into "N succeeded". A failure here is usually
 * actionable and specific — most often a stage that requires an e-signature,
 * which must be given one document at a time through the signing dialog.
 */
function BatchResultPanel({ result, agenda }: { result: BatchResult; agenda: AgendaItem[] }) {
  const label = (docId: number) => {
    const item = agenda.find((a) => a.document_id === docId);
    return item ? `${item.document_number} — ${item.title}` : `Document #${docId}`;
  };

  return (
    <Card className="mt-4 p-4">
      <div className="text-sm font-medium">
        Last batch: {result.succeeded} moved, {result.failed} could not.
      </div>
      {result.errors.length > 0 && (
        <ul className="mt-2 space-y-1">
          {result.errors.map((e) => (
            <li key={e.document_id} className="text-xs">
              <span className="font-mono">{label(e.document_id)}</span>{" — "}
              <span className="text-rose-700">{e.message ?? e.error}</span>
              {e.error === "transition_not_available" && (
                <span className="text-muted-foreground">
                  {" "}(no transition to that stage is available to you for this document)
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {result.failed === 0 && result.succeeded > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          Every document on your agenda moved.
        </p>
      )}
    </Card>
  );
}

function AddDocumentDialog({
  meetingId, existing, onClose, onDone,
}: {
  meetingId: number; existing: number[]; onClose: () => void; onDone: () => void;
}) {
  const [choice, setChoice] = useState("");
  const [error, setError] = useState<string | null>(null);

  // The documents list already applies the caller's own visibility predicate,
  // so this picker can only ever offer things they may read — and the backend
  // re-checks on add regardless.
  const mut = useMutation({
    mutationFn: () =>
      apiPost(`${MEETINGS_BASE}/${meetingId}/documents`, { document_id: Number(choice) }),
    onSuccess: () => { toast({ title: "Added to agenda" }); onDone(); },
    onError: (e: Error & { code?: string }) => {
      setError(
        e.code === "document_not_readable"
          ? "You do not have access to that document."
          : e.message,
      );
    },
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Add to Agenda</DialogTitle>
          <DialogDescription>
            Only documents you have access to can be added.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="agenda-doc">Document</Label>
          <DocumentPicker
            value={choice}
            onChange={(v) => { setChoice(v); setError(null); }}
            excludeIds={existing}
            emptyLabel="No documents available."
            id="agenda-doc"
            testId="select-agenda-document"
          />
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!choice || mut.isPending}
            data-testid="button-confirm-add-agenda"
          >
            {mut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BatchApproveDialog({
  meetingId, agendaCount, onClose, onDone,
}: {
  meetingId: number; agendaCount: number; onClose: () => void; onDone: (r: BatchResult) => void;
}) {
  const [stageId, setStageId] = useState("");
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const stagesQ = useQuery({
    queryKey: ["stages"],
    queryFn: () => apiFetch<Stage[] | { stages: Stage[] }>("/api/stages"),
  });
  const stages: Stage[] = Array.isArray(stagesQ.data)
    ? stagesQ.data
    : (stagesQ.data?.stages ?? []);

  const mut = useMutation({
    mutationFn: () =>
      apiPost<BatchResult>(`${MEETINGS_BASE}/${meetingId}/batch-approve`, {
        target_stage_id: Number(stageId),
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      }),
    onSuccess: (result) => {
      toast({
        title: "Batch complete",
        description: `${result.succeeded} moved, ${result.failed} could not.`,
      });
      onDone(result);
    },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Batch Approve</DialogTitle>
          <DialogDescription>
            Moves the {agendaCount} document{agendaCount === 1 ? "" : "s"} on your agenda to the
            chosen stage, each through its own real transition.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="batch-stage">Target stage</Label>
            <SearchableSelect
              options={stages.map((s) => ({ value: String(s.id), label: s.name }))}
              value={stageId}
              onChange={(v) => { setStageId(v); setError(null); }}
              placeholder={stagesQ.isLoading ? "Loading…" : "Select a stage…"}
              searchPlaceholder="Search stages…"
              emptyLabel="No stages found."
              disabled={stagesQ.isLoading}
              id="batch-stage"
              testId="select-batch-stage"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="batch-comment">
              Comment <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Textarea
              id="batch-comment"
              rows={3}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="e.g. Approved at the March committee."
              data-testid="textarea-batch-comment"
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Each document is moved individually, so one failure does not stop the others. Documents
            whose target stage requires an electronic signature will be reported as failures here —
            those must be signed one at a time.
          </p>
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!stageId || mut.isPending}
            data-testid="button-confirm-batch-approve"
          >
            {mut.isPending
              ? <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />Running…</>
              : "Run Batch"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
