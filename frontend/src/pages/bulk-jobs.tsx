import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, Copy, History, Loader2, XCircle } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { jobStatusLabel } from "@/lib/jobStatus";
import { isTerminal, resultKey, resultLabel, type BulkJob } from "@/components/documents/bulk/bulk-types";

const STATUS_TONE: Record<string, string> = {
  queued: "bg-muted text-muted-foreground",
  running: "bg-blue-50 text-blue-700 border-blue-200",
  completed: "bg-emerald-50 text-emerald-700 border-emerald-200",
  completed_with_errors: "bg-amber-50 text-amber-800 border-amber-200",
  failed: "bg-red-50 text-red-700 border-red-200",
};

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={cn("inline-flex px-1.5 py-0.5 rounded border text-[11px] whitespace-nowrap", STATUS_TONE[status])}>
      {jobStatusLabel(status)}
    </span>
  );
}

function fmt(ts: string | null): string {
  if (!ts) return "—";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString();
}

/**
 * The caller's asynchronous bulk jobs (migration 106) — the page the
 * completion notification links to. Owner-only on the server: another user's
 * job id answers 404.
 */
export default function BulkJobsPage() {
  const { id } = useParams<{ id?: string }>();
  return id ? <BulkJobDetail jobId={Number(id)} /> : <BulkJobList />;
}

function BulkJobList() {
  const q = useQuery({
    queryKey: ["bulk-jobs"],
    queryFn: () => apiFetch<{ jobs: BulkJob[] }>("/api/documents/bulk/jobs?limit=50"),
    refetchInterval: (query) => ((query.state.data?.jobs ?? []).some((j) => !isTerminal(j.status)) ? 3000 : false),
  });
  const jobs = q.data?.jobs ?? [];
  return (
    <div className="p-8 max-w-5xl">
      <Link to="/app/documents" className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mb-2">
        <ArrowLeft className="h-3.5 w-3.5" /> Documents
      </Link>
      <h1 className="text-2xl font-semibold flex items-center gap-2 mb-1"><History className="h-5 w-5" /> Bulk job history</h1>
      <p className="text-sm text-muted-foreground mb-4">Bulk actions you started, newest first. Each one also sent you a notification when it finished.</p>
      <Card className="overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr>
              <th className="text-left p-2">#</th>
              <th className="text-left p-2">Action</th>
              <th className="text-left p-2">Status</th>
              <th className="text-right p-2">Succeeded</th>
              <th className="text-right p-2">Failed</th>
              <th className="text-right p-2">Total</th>
              <th className="text-left p-2">Started</th>
            </tr>
          </thead>
          <tbody>
            {q.isLoading && <tr><td colSpan={7} className="p-6 text-center text-muted-foreground">Loading…</td></tr>}
            {!q.isLoading && jobs.length === 0 && (
              <tr><td colSpan={7} className="p-6 text-center text-muted-foreground">No bulk jobs yet.</td></tr>
            )}
            {jobs.map((j) => (
              <tr key={j.id} className="border-t hover:bg-muted/30">
                <td className="p-2"><Link className="underline" to={`/app/bulk-jobs/${j.id}`}>{j.id}</Link></td>
                <td className="p-2">{j.action_label}</td>
                <td className="p-2"><StatusBadge status={j.status} /></td>
                <td className="p-2 text-right">{j.succeeded}</td>
                <td className="p-2 text-right">{j.failed}</td>
                <td className="p-2 text-right">{j.total}</td>
                <td className="p-2 text-muted-foreground">{fmt(j.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function BulkJobDetail({ jobId }: { jobId: number }) {
  const q = useQuery({
    queryKey: ["bulk-job", jobId],
    queryFn: () => apiFetch<BulkJob>(`/api/documents/bulk/jobs/${jobId}`),
    refetchInterval: (query) => (isTerminal(query.state.data?.status) || query.state.status === "error" ? false : 1500),
    retry: false,
  });
  const job = q.data;
  return (
    <div className="p-8 max-w-5xl">
      <Link to="/app/bulk-jobs" className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mb-2">
        <ArrowLeft className="h-3.5 w-3.5" /> Bulk job history
      </Link>
      {q.isLoading && <p className="text-muted-foreground">Loading…</p>}
      {q.isError && <p className="text-red-700">This job does not exist or is not yours.</p>}
      {job && (
        <>
          <h1 className="text-2xl font-semibold mb-1 flex items-center gap-2">
            {job.action_label} <span className="text-muted-foreground text-base">#{job.id}</span> <StatusBadge status={job.status} />
          </h1>
          <p className="text-sm text-muted-foreground mb-4">
            Started {fmt(job.created_at)}{job.completed_at ? ` · finished ${fmt(job.completed_at)}` : ""} ·{" "}
            {job.succeeded} succeeded{typeof job.summary?.already_present === "number" && job.summary.already_present > 0
              ? ` (${job.summary.already_present} already in the binder)` : ""}, {job.failed} failed, {job.total} total
          </p>
          {!isTerminal(job.status) && (
            <div className="mb-4 space-y-1">
              <Progress value={job.total ? (job.processed / job.total) * 100 : 0} />
              <p className="text-xs text-muted-foreground flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> {job.processed} of {job.total} processed</p>
            </div>
          )}
          {job.error_message && <p className="text-sm text-red-700 mb-3">{job.error_message}</p>}
          {typeof job.summary?.cascade_added === "number" && (
            <p className="text-sm mb-3">
              {job.summary.cascade_added as number} related document(s) were added to the hold by cascade.
            </p>
          )}
          {typeof job.summary?.download_url === "string" && (
            <p className="mb-3"><a className="underline text-primary" href={job.summary.download_url as string}>Download the export</a></p>
          )}
          <Card className="overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr><th className="text-left p-2">Document</th><th className="text-left p-2">Outcome</th><th className="text-left p-2">Reason</th></tr>
              </thead>
              <tbody>
                {(job.results ?? []).map((r, i) => (
                  <tr key={resultKey(r, i)} className="border-t">
                    <td className="p-2 font-mono text-xs">
                      {r.document_number && r.document_id > 0
                        ? <Link className="underline" to={`/app/documents/${r.document_id}`}>{r.document_number}</Link>
                        : resultLabel(r)}
                      {typeof r.row === "number" && r.document_number && (
                        <span className="block text-muted-foreground font-sans">row {r.row}</span>
                      )}
                    </td>
                    <td className="p-2">
                      {r.ok
                        ? <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 className="h-4 w-4" /> Done{r.note ? ` (${r.note.replace(/_/g, " ")})` : ""}</span>
                        : r.outcome === "skipped_duplicate"
                          ? <span className="inline-flex items-center gap-1 text-sky-700"><Copy className="h-4 w-4" /> Skipped (duplicate)</span>
                          : <span className="inline-flex items-center gap-1 text-red-700"><XCircle className="h-4 w-4" /> Not processed</span>}
                    </td>
                    <td className="p-2 text-xs text-muted-foreground">
                      {r.ok ? "" : (r.reason ?? r.message ?? r.error)}
                      {(r.duplicate_of ?? []).length > 0 && (
                        <span className="block">
                          {(r.duplicate_of ?? []).map((d, j) => (
                            <span key={d.document_id}>
                              {j > 0 && ", "}
                              <Link className="underline font-mono" to={`/app/documents/${d.document_id}`}>{d.document_number}</Link>
                            </span>
                          ))}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
                {(job.results ?? []).length === 0 && (
                  <tr><td colSpan={3} className="p-4 text-center text-muted-foreground">No documents processed yet.</td></tr>
                )}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </div>
  );
}
