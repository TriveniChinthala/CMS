import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2, XCircle } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Progress } from "@/components/ui/progress";
import { isTerminal, resultKey, resultLabel, type BulkJob } from "./bulk-types";

/**
 * Live progress + outcome of one asynchronous bulk job. Polls
 * GET /api/documents/bulk/jobs/:id until the job reaches a terminal state.
 * The same outcome also arrives as an in-app notification and an email, so the
 * user may close whatever dialog hosts this at any time.
 */
export function BulkJobProgress({
  jobId,
  onFinished,
  compact = false,
}: {
  jobId: number;
  onFinished?: (job: BulkJob) => void;
  compact?: boolean;
}) {
  const q = useQuery({
    queryKey: ["bulk-job", jobId],
    queryFn: async () => {
      const job = await apiFetch<BulkJob>(`/api/documents/bulk/jobs/${jobId}`);
      if (isTerminal(job.status)) onFinished?.(job);
      return job;
    },
    refetchInterval: (query) => (isTerminal(query.state.data?.status) || query.state.status === "error" ? false : 1500),
    retry: false,
  });
  const job = q.data;
  if (q.isError) {
    return <p className="text-sm text-red-700">{(q.error as Error).message}</p>;
  }
  if (!job) {
    return (
      <p className="text-sm text-muted-foreground flex items-center gap-1.5">
        <Loader2 className="h-4 w-4 animate-spin" /> Starting…
      </p>
    );
  }
  const pct = job.total > 0 ? Math.round((job.processed / job.total) * 100) : 0;
  const failures = (job.results ?? []).filter((r) => !r.ok);
  return (
    <div className="space-y-2" data-testid="bulk-job-progress" data-status={job.status}>
      {!isTerminal(job.status) && (
        <>
          <Progress value={pct} />
          <p className="text-xs text-muted-foreground flex items-center gap-1.5">
            <Loader2 className="h-3 w-3 animate-spin" />
            {job.status === "queued" ? "Queued…" : `${job.processed} of ${job.total} processed`}
            {" "}· you can close this; a notification will list the outcome.
          </p>
        </>
      )}
      {isTerminal(job.status) && (
        <>
          {job.status === "failed" ? (
            <p className="text-sm flex items-center gap-1.5 text-red-700">
              <XCircle className="h-4 w-4" /> Stopped: {job.error_message ?? "the job failed"}
            </p>
          ) : (
            <p className="text-sm flex items-center gap-1.5 text-emerald-700">
              <CheckCircle2 className="h-4 w-4" /> {job.succeeded} of {job.total} succeeded
            </p>
          )}
          {typeof job.summary?.already_present === "number" && job.summary.already_present > 0 && (
            <p className="text-sm text-muted-foreground" data-testid="bulk-job-already-present">
              {typeof job.summary.added === "number" ? `${job.summary.added} added; ` : ""}
              {job.summary.already_present} {job.summary.already_present === 1 ? "was" : "were"} already in the binder (nothing changed).
            </p>
          )}
          {typeof job.summary?.cascade_added === "number" && (
            <p className="text-sm" data-testid="bulk-job-cascade">
              {job.summary.cascade_added} related document{job.summary.cascade_added === 1 ? " was" : "s were"} added
              to the hold by cascade (translations, derivatives, shared modules).
            </p>
          )}
          {typeof job.summary?.cascade_released === "number" && (
            <p className="text-sm" data-testid="bulk-job-cascade-released">
              {job.summary.cascade_released} linked document{job.summary.cascade_released === 1 ? " that was" : "s that were"} added
              automatically with them {job.summary.cascade_released === 1 ? "was" : "were"} released from the hold too.
            </p>
          )}
          {failures.length > 0 && (
            <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-2 space-y-1 max-h-56 overflow-y-auto">
              <p className="text-sm text-amber-900 flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4" /> {failures.length} could not be processed
              </p>
              <ul className="text-xs text-amber-900 space-y-0.5">
                {failures.slice(0, compact ? 10 : 200).map((f, i) => (
                  <li key={resultKey(f, i)}>
                    <span className="font-mono">{resultLabel(f)}</span> — {f.reason ?? f.message ?? f.error}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Link to={`/app/bulk-jobs/${job.id}`} className="text-xs underline text-primary">
            View full results
          </Link>
        </>
      )}
    </div>
  );
}
