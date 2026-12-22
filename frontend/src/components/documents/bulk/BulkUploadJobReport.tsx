import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Copy, Loader2, XCircle } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Progress } from "@/components/ui/progress";
import { isTerminal, type BulkJob, type BulkJobResult } from "./bulk-types";

/**
 * Progress + per-row report of an asynchronous ZIP + CSV bulk upload (M1).
 *
 * POST /api/documents/bulk/upload answers 202 with a bulk job; this polls the
 * same GET /api/documents/bulk/jobs/:id every other bulk action uses (same
 * query key as BulkJobProgress, so the two share the cache) and splits the
 * job's per-row results into created / skipped as duplicate / failed. Each
 * upload result names its manifest row; skipped duplicates link to the
 * existing document(s) the uploader can read.
 */
export function BulkUploadJobReport({
  jobId,
  onFinished,
}: {
  jobId: number;
  onFinished?: (job: BulkJob) => void;
}) {
  const q = useQuery({
    queryKey: ["bulk-job", jobId],
    queryFn: () => apiFetch<BulkJob>(`/api/documents/bulk/jobs/${jobId}`),
    refetchInterval: (query) => (isTerminal(query.state.data?.status) || query.state.status === "error" ? false : 1500),
    retry: false,
  });
  const job = q.data;

  // Fire onFinished exactly once, when the job first reaches a terminal state.
  const notified = useRef(false);
  useEffect(() => {
    if (job && isTerminal(job.status) && !notified.current) {
      notified.current = true;
      onFinished?.(job);
    }
  }, [job, onFinished]);

  if (q.isError) return <p className="text-sm text-red-700">{(q.error as Error).message}</p>;
  if (!job) {
    return (
      <p className="text-sm text-muted-foreground flex items-center gap-1.5">
        <Loader2 className="h-4 w-4 animate-spin" /> Upload received — starting…
      </p>
    );
  }

  const results = job.results ?? [];
  const created = results.filter((r) => r.outcome === "created" || (r.ok && r.outcome === undefined));
  const skipped = results.filter((r) => r.outcome === "skipped_duplicate");
  const failed = results.filter((r) => !r.ok && r.outcome !== "skipped_duplicate");
  const pct = job.total > 0 ? Math.round((job.processed / job.total) * 100) : 0;
  const rowLabel = (r: BulkJobResult) => `row ${r.row ?? "?"}${r.title ? ` "${r.title}"` : ""}`;

  return (
    <div className="space-y-2" data-testid="bulk-upload-job" data-status={job.status}>
      {!isTerminal(job.status) && (
        <>
          <Progress value={pct} />
          <p className="text-xs text-muted-foreground flex items-center gap-1.5">
            <Loader2 className="h-3 w-3 animate-spin" />
            {job.status === "queued" ? "Queued…" : `${job.processed} of ${job.total} rows processed`}
            {" "}· you can close this; a notification will list the outcome.
          </p>
        </>
      )}
      {job.status === "failed" && (
        <p className="text-sm flex items-center gap-1.5 text-red-700">
          <XCircle className="h-4 w-4" /> Stopped: {job.error_message ?? "the upload failed"}
        </p>
      )}
      {isTerminal(job.status) && job.status !== "failed" && (
        <p className="text-sm flex items-center gap-1.5 text-emerald-700" data-testid="bulk-upload-summary">
          <CheckCircle2 className="h-4 w-4" />
          {created.length} document{created.length === 1 ? "" : "s"} created
          {skipped.length > 0 ? `, ${skipped.length} skipped as duplicate${skipped.length === 1 ? "" : "s"}` : ""}
          {failed.length > 0 ? `, ${failed.length} failed` : ""}
        </p>
      )}

      {created.length > 0 && (
        <ul className="text-xs text-muted-foreground space-y-0.5 max-h-40 overflow-y-auto" data-testid="bulk-upload-created">
          {created.map((c) => (
            <li key={`c-${c.row ?? c.document_id}`}>
              <Link className="font-mono underline" to={`/app/documents/${c.document_id}`}>{c.document_number}</Link>
              {" "}— {c.title}
              {c.file_name && <span className="text-muted-foreground/70"> ({c.file_name})</span>}
              {c.note === "duplicate_created" && (
                <span className="text-amber-700"> · created although it duplicates {dupLabel(c)}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      {skipped.length > 0 && (
        <div
          className="rounded border border-sky-200 bg-sky-50 px-2.5 py-2 space-y-1 max-h-56 overflow-y-auto"
          data-testid="bulk-upload-skipped"
        >
          <p className="text-sm text-sky-900 flex items-center gap-1.5">
            <Copy className="h-4 w-4" />
            {skipped.length} row{skipped.length === 1 ? "" : "s"} skipped — already in the system (same title and same file)
          </p>
          <ul className="text-xs text-sky-900 space-y-0.5">
            {skipped.map((s) => (
              <li key={`s-${s.row}`}>
                <span className="font-mono">{rowLabel(s)}</span> — duplicate of{" "}
                {(s.duplicate_of ?? []).length > 0
                  ? (s.duplicate_of ?? []).map((d, i) => (
                    <span key={d.document_id}>
                      {i > 0 && ", "}
                      <Link className="font-mono underline" to={`/app/documents/${d.document_id}`}>{d.document_number}</Link>
                    </span>
                  ))
                  : "an existing document you cannot view"}
                {(s.duplicate_of ?? []).length > 0 && (s.duplicate_hidden ?? 0) > 0 && (
                  <> and {s.duplicate_hidden} document{s.duplicate_hidden === 1 ? "" : "s"} you cannot view</>
                )}
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-sky-900/80">
            To create them anyway, upload again with “Create duplicates anyway” ticked.
          </p>
        </div>
      )}

      {failed.length > 0 && (
        <div
          className="rounded border border-amber-200 bg-amber-50 px-2.5 py-2 space-y-1 max-h-56 overflow-y-auto"
          data-testid="bulk-upload-failed"
        >
          <p className="text-sm text-amber-900 flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4" />
            {failed.length} row{failed.length === 1 ? "" : "s"} could not be imported
          </p>
          <ul className="text-xs text-amber-900 space-y-0.5">
            {failed.map((f) => (
              <li key={`f-${f.row ?? f.document_id}`}>
                <span className="font-mono">{rowLabel(f)}</span> — {f.reason ?? f.message ?? f.error}
              </li>
            ))}
          </ul>
        </div>
      )}

      {isTerminal(job.status) && (
        <Link to={`/app/bulk-jobs/${job.id}`} className="text-xs underline text-primary">
          View full results
        </Link>
      )}
    </div>
  );
}

function dupLabel(r: BulkJobResult): string {
  const named = (r.duplicate_of ?? []).map((d) => d.document_number);
  if (named.length === 0) return "a document you cannot view";
  return named.join(", ");
}
