import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";

/**
 * Review meetings — Roadmap #24.
 *
 * The list screen. The agenda, notes and batch approval live on the detail
 * page (review-meetings/detail.tsx).
 */

export type MeetingStatus = "scheduled" | "in_progress" | "completed" | "cancelled";

export interface ReviewMeeting {
  id: number;
  title: string;
  scheduled_at: string | null;
  notes: string | null;
  created_by: number;
  created_at: string;
  document_count?: number | string;
  /** Migration 097 — the meeting workspace state machine. */
  meeting_status?: MeetingStatus;
  ai_meeting_summary?: string | null;
  ai_minutes_generated_at?: string | null;
  completed_at?: string | null;
  decided_count?: number | string;
}

export const MEETINGS_BASE = "/api/review-meetings";

/** Tone triple per meeting status, matching the documents list's badge idiom. */
export const MEETING_STATUS_TONE: Record<MeetingStatus, { label: string; className: string }> = {
  scheduled: { label: "Scheduled", className: "bg-slate-50 text-slate-700 border-slate-200" },
  in_progress: { label: "In progress", className: "bg-amber-50 text-amber-700 border-amber-200" },
  completed: { label: "Completed", className: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  cancelled: { label: "Cancelled", className: "bg-rose-50 text-rose-700 border-rose-200" },
};

export function MeetingStatusChip({ status }: { status?: MeetingStatus }) {
  const tone = MEETING_STATUS_TONE[status ?? "scheduled"] ?? MEETING_STATUS_TONE.scheduled;
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded text-xs border whitespace-nowrap ${tone.className}`}
    >
      {tone.label}
    </span>
  );
}

export function formatSchedule(iso: string | null): string {
  if (!iso) return "Not scheduled";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Not scheduled";
  return d.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export default function ReviewMeetingsPage() {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [creating, setCreating] = useState(false);

  const meetingsQ = useQuery({
    queryKey: ["review-meetings"],
    queryFn: () => apiFetch<{ meetings: ReviewMeeting[] }>(MEETINGS_BASE),
  });

  const refresh = () => void qc.invalidateQueries({ queryKey: ["review-meetings"] });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`${MEETINGS_BASE}/${id}`),
    onSuccess: () => {
      toast({
        title: "Meeting deleted",
        description: "Its agenda was removed. The documents and their approval history are untouched.",
      });
      refresh();
    },
    onError: (e: Error) =>
      toast({ title: "Could not delete meeting", description: e.message, variant: "destructive" }),
  });

  const rows = meetingsQ.data?.meetings ?? [];

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-semibold">Review Meetings</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Organize content for a review committee: build the agenda ahead of time, capture the
            meeting notes, and move the whole agenda forward in one action.
          </p>
        </div>
        <Button onClick={() => setCreating(true)} data-testid="button-new-meeting">
          <Plus className="h-3.5 w-3.5 mr-1.5" /> New Meeting
        </Button>
      </div>

      <Card className="p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Meeting</TableHead>
                <TableHead>Scheduled</TableHead>
                <TableHead className="text-right">Agenda</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {meetingsQ.isLoading && (
                <TableRow><TableCell colSpan={4} className="py-6 text-sm text-muted-foreground">
                  <Loader2 className="inline h-3.5 w-3.5 mr-1.5 animate-spin" />Loading…
                </TableCell></TableRow>
              )}
              {!meetingsQ.isLoading && rows.length === 0 && (
                <TableRow><TableCell colSpan={4} className="py-6 text-sm text-muted-foreground">
                  <CalendarDays className="inline h-3.5 w-3.5 mr-1.5" />No review meetings yet.
                </TableCell></TableRow>
              )}
              {rows.map((m) => (
                <TableRow key={m.id} data-testid={`row-meeting-${m.id}`}>
                  <TableCell>
                    <Link
                      to={`/app/review-meetings/${m.id}`}
                      className="font-medium text-sm hover:underline"
                    >
                      {m.title}
                    </Link>
                    {m.notes && (
                      <div className="text-xs text-muted-foreground truncate max-w-md">
                        {m.notes}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-sm">
                    <span className={m.scheduled_at ? "" : "text-muted-foreground italic"}>
                      {formatSchedule(m.scheduled_at)}
                    </span>
                  </TableCell>
                  <TableCell className="text-right text-sm">
                    {Number(m.document_count ?? 0)}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button variant="ghost" size="sm" asChild>
                      <Link to={`/app/review-meetings/${m.id}`}>Open</Link>
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${m.title}`}
                      onClick={() => {
                        void confirm({
                          title: `Delete "${m.title}"?`,
                          description:
                            "The agenda is removed. Documents and their approval history are not affected.",
                          confirmLabel: "Delete",
                        }).then((ok) => { if (ok) deleteMut.mutate(m.id); });
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      {creating && (
        <CreateMeetingDialog
          onClose={() => setCreating(false)}
          onDone={() => { setCreating(false); refresh(); }}
        />
      )}
      {dialog}
    </div>
  );
}

function CreateMeetingDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState("");
  const [scheduledAt, setScheduledAt] = useState("");
  const [error, setError] = useState<string | null>(null);

  const mut = useMutation({
    mutationFn: () =>
      apiPost<{ meeting: ReviewMeeting }>(MEETINGS_BASE, {
        title: title.trim(),
        // An unscheduled meeting is legitimate — you build the agenda before
        // you book the room — so an empty input sends null rather than "".
        scheduled_at: scheduledAt ? new Date(scheduledAt).toISOString() : null,
      }),
    onSuccess: () => { toast({ title: "Meeting created" }); onDone(); },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>New Review Meeting</DialogTitle>
          <DialogDescription>
            Create the meeting first, then add documents to its agenda.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="meeting-title">Title</Label>
            <Input
              id="meeting-title"
              value={title}
              onChange={(e) => { setTitle(e.target.value); setError(null); }}
              placeholder="e.g. MLR Committee — March"
              data-testid="input-meeting-title"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="meeting-when">
              Scheduled <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Input
              id="meeting-when"
              type="datetime-local"
              value={scheduledAt}
              onChange={(e) => setScheduledAt(e.target.value)}
              data-testid="input-meeting-scheduled"
            />
          </div>
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!title.trim() || mut.isPending}
            data-testid="button-create-meeting"
          >
            {mut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
