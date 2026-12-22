import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { AlertTriangle, Loader2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { PriorityBadge } from "@/components/documents/PriorityBadge";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Team Queue (migration 051) — a reviewer-team manager's view of who on their
// team is carrying what, and the redistribution flow.
// ---------------------------------------------------------------------------

interface MemberTask {
  document_id: number;
  document_number: string;
  title: string;
  priority: string;
  stage_id: number;
  stage_name: string;
  sla_days: number | null;
  effective_sla_days: number | null;
  days_in_stage: number;
  is_overdue: boolean;
}

interface MemberLoad {
  user_id: number;
  name: string;
  email: string;
  pending_count: number;
  overdue_count: number;
  urgent_count: number;
  avg_review_days_30d: number | null;
  tasks: MemberTask[];
}

interface TeamQueueResponse {
  teams: { id: number; name: string }[];
  team: { id: number; name: string; manager_user_id: number };
  summary: {
    member_count: number;
    pending_count: number;
    overdue_count: number;
    urgent_count: number;
    avg_review_days_30d: number | null;
  };
  members: MemberLoad[];
}

export default function TeamQueue() {
  const [teamId, setTeamId] = useState<string>("");
  const [expanded, setExpanded] = useState<number | null>(null);
  const [reassigning, setReassigning] = useState<{ task: MemberTask; from: MemberLoad } | null>(null);

  const queueQ = useQuery({
    queryKey: ["team-queue", teamId],
    queryFn: () =>
      apiFetch<TeamQueueResponse>(`/api/team-tasks${teamId ? `?team_id=${teamId}` : ""}`),
    retry: false,
  });

  if (queueQ.isLoading) {
    return <div className="p-8 text-muted-foreground">Loading team queue…</div>;
  }
  if (queueQ.error) {
    const err = queueQ.error as Error & { status?: number; payload?: { message?: string } };
    return (
      <div className="p-4 sm:p-6 lg:p-8 max-w-3xl mx-auto">
        <Alert>
          <Users className="h-4 w-4" />
          <AlertDescription>
            {err.payload?.message ?? "You do not manage a reviewer team."}
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  const data = queueQ.data!;

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto">
      <div className="flex items-start justify-between gap-4 flex-wrap mb-6">
        <div>
          <h1 className="text-2xl font-semibold">Team Queue</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Who on {data.team.name} is carrying what, and how close it is to its deadline.
          </p>
        </div>
        {data.teams.length > 1 && (
          <div className="min-w-[220px]">
            <Label htmlFor="team-select" className="text-xs">Team</Label>
            <Select value={String(data.team.id)} onValueChange={setTeamId}>
              <SelectTrigger id="team-select" data-testid="select-team"><SelectValue /></SelectTrigger>
              <SelectContent>
                {data.teams.map((t) => (
                  <SelectItem key={t.id} value={String(t.id)}>{t.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-6">
        <SummaryCard label="Members" value={data.summary.member_count} />
        <SummaryCard label="Open tasks" value={data.summary.pending_count} />
        <SummaryCard label="Overdue" value={data.summary.overdue_count} tone={data.summary.overdue_count > 0 ? "danger" : undefined} />
        <SummaryCard label="Urgent" value={data.summary.urgent_count} tone={data.summary.urgent_count > 0 ? "warn" : undefined} />
        <SummaryCard
          label="Avg review (30d)"
          value={data.summary.avg_review_days_30d != null ? `${data.summary.avg_review_days_30d}d` : "—"}
        />
      </div>

      <Card className="p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Reviewer</TableHead>
                <TableHead className="text-right">Pending</TableHead>
                <TableHead className="text-right">Overdue</TableHead>
                <TableHead className="text-right">Urgent</TableHead>
                <TableHead className="text-right">Avg review (30d)</TableHead>
                <TableHead className="text-right">Tasks</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.members.length === 0 && (
                <TableRow><TableCell colSpan={6} className="text-sm text-muted-foreground py-6">
                  This team has no members yet. Add them under Admin → Reviewer Teams.
                </TableCell></TableRow>
              )}
              {data.members.map((m) => (
                <TableRow key={m.user_id} data-testid={`row-member-${m.user_id}`}>
                  <TableCell>
                    <div className="font-medium text-sm">{m.name}</div>
                    <div className="text-xs text-muted-foreground">{m.email}</div>
                  </TableCell>
                  <TableCell className="text-right text-sm">{m.pending_count}</TableCell>
                  <TableCell className={cn("text-right text-sm", m.overdue_count > 0 && "text-red-600 font-medium")}>
                    {m.overdue_count}
                  </TableCell>
                  <TableCell className={cn("text-right text-sm", m.urgent_count > 0 && "text-orange-600 font-medium")}>
                    {m.urgent_count}
                  </TableCell>
                  <TableCell className="text-right text-sm">
                    {m.avg_review_days_30d != null ? `${m.avg_review_days_30d}d` : "—"}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={m.pending_count === 0}
                      onClick={() => setExpanded(expanded === m.user_id ? null : m.user_id)}
                    >
                      {expanded === m.user_id ? "Hide" : "View Tasks"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      {data.members
        .filter((m) => m.user_id === expanded)
        .map((m) => (
          <Card key={m.user_id} className="mt-4 p-4">
            <h2 className="text-sm font-semibold mb-3">{m.name}&rsquo;s tasks</h2>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Document</TableHead>
                    <TableHead>Priority</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead className="text-right">Days in stage</TableHead>
                    <TableHead className="text-right">Deadline</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {m.tasks.map((t) => (
                    <TableRow key={t.document_id} data-testid={`row-task-${t.document_id}`}>
                      <TableCell className="text-xs">
                        <Link className="font-mono hover:underline" to={`/app/documents/${t.document_id}`}>
                          {t.document_number}
                        </Link>
                        <div className="text-muted-foreground truncate max-w-[260px]">{t.title}</div>
                      </TableCell>
                      <TableCell><PriorityBadge priority={t.priority} /></TableCell>
                      <TableCell className="text-xs">{t.stage_name}</TableCell>
                      <TableCell className={cn("text-right text-xs", t.is_overdue && "text-red-600 font-medium")}>
                        {t.days_in_stage}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {t.effective_sla_days != null ? `${t.effective_sla_days}d` : "—"}
                        {t.effective_sla_days != null && t.sla_days != null && t.effective_sla_days !== t.sla_days && (
                          <span className="text-muted-foreground"> (of {t.sla_days}d)</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid={`button-reassign-${t.document_id}`}
                          onClick={() => setReassigning({ task: t, from: m })}
                        >
                          Reassign
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Card>
        ))}

      {reassigning && (
        <ReassignDialog
          task={reassigning.task}
          fromMember={reassigning.from}
          candidates={data.members.filter((m) => m.user_id !== reassigning.from.user_id)}
          onClose={() => setReassigning(null)}
        />
      )}
    </div>
  );
}

function SummaryCard({
  label, value, tone,
}: {
  label: string;
  value: number | string;
  tone?: "danger" | "warn";
}) {
  return (
    <Card className="p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn(
        "text-2xl font-semibold mt-0.5",
        tone === "danger" && "text-red-600",
        tone === "warn" && "text-orange-600",
      )}>
        {value}
      </div>
    </Card>
  );
}

function ReassignDialog({
  task, fromMember, candidates, onClose,
}: {
  task: MemberTask;
  fromMember: MemberLoad;
  candidates: MemberLoad[];
  onClose: () => void;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [toUserId, setToUserId] = useState("");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit() {
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch(`/api/documents/${task.document_id}/reassign`, {
        method: "POST",
        body: JSON.stringify({ to_user_id: Number(toUserId), reason: reason.trim() || undefined }),
      });
      toast({
        title: `${task.document_number} reassigned.`,
        description: "Both the previous and the new assignee have been notified.",
      });
      onClose();
      qc.invalidateQueries({ queryKey: ["team-queue"] });
    } catch (e) {
      const err = e as Error & { payload?: { message?: string } };
      setError(err.payload?.message ?? err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose(); }}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Reassign task</DialogTitle>
          <DialogDescription>
            Move <span className="font-mono">{task.document_number}</span> off {fromMember.name}.
            The document stays exactly where it is in the workflow — only who is expected to act
            on it changes.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="reassign-to">Reassign to</Label>
            <Select value={toUserId} onValueChange={setToUserId}>
              <SelectTrigger id="reassign-to" data-testid="select-reassign-to">
                <SelectValue placeholder="Select a team member" />
              </SelectTrigger>
              <SelectContent>
                {candidates.map((c) => (
                  <SelectItem key={c.user_id} value={String(c.user_id)}>
                    {c.name} — {c.pending_count} open
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              The new assignee must hold a role that can act at “{task.stage_name}”; the server
              refuses anyone who cannot.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="reassign-reason">Reason (optional)</Label>
            <Textarea
              id="reassign-reason"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Dr. A is on leave until the 14th."
            />
          </div>
          {error && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button
            onClick={handleSubmit}
            disabled={!toUserId || submitting}
            data-testid="button-confirm-reassign"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Reassign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
