import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Bot, Loader2, AlertTriangle } from "lucide-react";

export interface AiReviewRun {
  id: number;
  status: "queued" | "running" | "completed" | "failed";
  progress_done: number;
  progress_total: number;
  error: string | null;
  overall_status: string | null;
  items_suggested: number;
  initiated_by_name?: string | null;
  created_at: string;
  completed_at: string | null;
}

interface AiReviewState {
  configured: boolean;
  blockers: string[];
  run: AiReviewRun | null;
}

const POLL_MS = 4000;

export const aiReviewQueryKey = (documentId: number) => ["mlr-ai-review", documentId] as const;

const OVERALL_LABEL: Record<string, string> = {
  PASS: "No issues found", FAIL: "Issues found", NEEDS_REVIEW: "Needs review", ERROR: "Some checks failed",
};

function when(iso: string | null) {
  return iso ? new Date(iso).toLocaleString() : "";
}

/**
 * Runs the AI MLR review (mlr-review's checklist agents against the brand's
 * Pre-MLR context) and shows its progress. Verdicts appear on the checklist
 * items below as AI suggestions; reviewers still set each item's status.
 */
export default function AiMlrReviewCard({
  documentId,
  aiCounts,
}: {
  documentId: number;
  aiCounts: { fail: number; needs_review: number; pass: number; na: number };
}) {
  const qc = useQueryClient();
  const stateQ = useQuery({
    queryKey: aiReviewQueryKey(documentId),
    queryFn: () => apiFetch<AiReviewState>(`/api/documents/${documentId}/mlr-ai-review`),
    refetchInterval: (q) => {
      const status = q.state.data?.run?.status;
      return status === "queued" || status === "running" ? POLL_MS : false;
    },
  });

  const startMut = useMutation({
    mutationFn: () => apiPost<{ run: AiReviewRun }>(`/api/documents/${documentId}/mlr-ai-review`, {}),
    onSettled: () => qc.invalidateQueries({ queryKey: aiReviewQueryKey(documentId) }),
  });

  // When a run finishes, reload the checklist so its AI verdicts show.
  const run = stateQ.data?.run ?? null;
  const lastStatus = useRef<string | null>(null);
  useEffect(() => {
    const status = run?.status ?? null;
    if (lastStatus.current && lastStatus.current !== status && status === "completed") {
      qc.invalidateQueries({ queryKey: ["mlr-checklist", documentId] });
    }
    lastStatus.current = status;
  }, [run?.status, documentId, qc]);

  if (stateQ.isLoading || !stateQ.data) return null;
  const { configured, blockers } = stateQ.data;
  if (!configured) return null;

  const active = run?.status === "queued" || run?.status === "running";
  const startError = startMut.error instanceof Error ? startMut.error.message : null;
  const pct = run && run.progress_total > 0 ? Math.round((run.progress_done / run.progress_total) * 100) : 0;

  return (
    <Card className="p-4 space-y-3" data-testid="card-ai-mlr-review">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Bot className="h-4 w-4" /> AI MLR review
          </div>
          <p className="text-xs text-muted-foreground">
            Checks this document against its product's PI, approved claims and brand guidelines.
            Verdicts are suggestions; you still set each item's status.
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => startMut.mutate()}
          disabled={active || startMut.isPending || blockers.length > 0}
          data-testid="button-run-ai-mlr-review"
        >
          {active || startMut.isPending
            ? <><Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> Reviewing…</>
            : run ? "Run again" : "Run AI MLR review"}
        </Button>
      </div>

      {blockers.length > 0 && !active && (
        <ul className="text-xs text-muted-foreground list-disc pl-5" data-testid="text-ai-review-blockers">
          {blockers.map((b) => <li key={b}>{b}</li>)}
        </ul>
      )}
      {startError && <p className="text-xs text-destructive">{startError}</p>}

      {run && active && (
        <div className="space-y-1" data-testid="status-ai-review-running">
          <Progress value={pct} />
          <p className="text-xs text-muted-foreground">
            {run.status === "queued" || run.progress_total === 0
              ? "Waiting for the review to start…"
              : `${run.progress_done} of ${run.progress_total} checks done`}
          </p>
        </div>
      )}

      {run?.status === "failed" && (
        <p className="flex items-start gap-1.5 text-xs text-destructive" data-testid="status-ai-review-failed">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          <span>The last review failed{run.error ? `: ${run.error}` : "."}</span>
        </p>
      )}

      {run?.status === "completed" && (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="status-ai-review-completed">
          <span className="text-muted-foreground">
            {run.overall_status ? `${OVERALL_LABEL[run.overall_status] ?? run.overall_status} · ` : ""}
            {when(run.completed_at)}{run.initiated_by_name ? ` · run by ${run.initiated_by_name}` : ""}
          </span>
          <Badge variant="destructive">Fail {aiCounts.fail}</Badge>
          <Badge variant="secondary">Needs review {aiCounts.needs_review}</Badge>
          <Badge variant="default">Pass {aiCounts.pass}</Badge>
          <Badge variant="outline">N/A {aiCounts.na}</Badge>
        </div>
      )}
    </Card>
  );
}
