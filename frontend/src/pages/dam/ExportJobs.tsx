import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Download, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { jobStatusLabel } from "@/lib/jobStatus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { humanBytes, isExportExpired, type ExportJob } from "./types";

const POLL_MS = 2000;

/**
 * Poll one export job until it settles. Exports are asynchronous server-side:
 * POST returns a job id immediately and the file is built in the background,
 * so the UI watches the row rather than holding a request open.
 */
export function useExportJob(jobId: number | null) {
  return useQuery({
    queryKey: ["dam-export-job", jobId],
    queryFn: () => apiFetch<ExportJob>(`/api/dam/export/${jobId}/status`),
    enabled: jobId != null,
    // A job that has been swept away answers 404; retrying that just delays the
    // message, and polling must stop rather than hammer a gone row.
    retry: false,
    refetchInterval: (query) => {
      if (query.state.status === "error") return false;
      const status = query.state.data?.status;
      // Stop polling the moment the job reaches a terminal state.
      return status === "complete" || status === "failed" ? false : POLL_MS;
    },
  });
}

export function ExportStatusBadge({ job }: { job: Pick<ExportJob, "status" | "expires_at"> }) {
  if (job.status === "complete" && isExportExpired(job)) {
    return <Badge variant="outline" className="text-[10px] bg-muted text-muted-foreground">Expired</Badge>;
  }
  const style: Record<string, string> = {
    pending: "bg-muted text-muted-foreground",
    processing: "bg-amber-100 text-amber-800 border-amber-200",
    complete: "bg-emerald-100 text-emerald-800 border-emerald-200",
    failed: "bg-red-100 text-red-800 border-red-200",
  };
  return <Badge variant="outline" className={`text-[10px] ${style[job.status] ?? ""}`}>{jobStatusLabel(job.status)}</Badge>;
}

/**
 * Progress → download modal shared by the library's bulk ZIP and the asset
 * panel's print-ready export.
 */
export function ExportProgressDialog({
  jobId,
  title,
  onOpenChange,
}: {
  jobId: number | null;
  title: string;
  onOpenChange: (open: boolean) => void;
}) {
  const job = useExportJob(jobId);
  const data = job.data;
  const percent = data && data.total_items > 0
    ? Math.min(100, Math.round((data.processed_items / data.total_items) * 100))
    : 0;

  return (
    <Dialog open={jobId != null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {data?.status === "complete"
              ? "Your export is ready to download."
              : data?.status === "failed"
                ? "The export could not be completed."
                : "Building your export — this can take a moment for large selections."}
          </DialogDescription>
        </DialogHeader>

        {job.isError && (
          <div className="rounded border border-red-200 bg-red-50 px-2.5 py-2 text-sm text-red-800 flex items-start gap-1.5">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{(job.error as Error).message}</span>
          </div>
        )}

        {!job.isError && (!data || data.status === "pending" || data.status === "processing") && (
          <div className="space-y-2">
            <Progress value={percent} />
            <p className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin" />
              {data
                ? `${data.processed_items} of ${data.total_items} item(s) processed`
                : "Queuing…"}
            </p>
          </div>
        )}

        {data?.status === "complete" && (
          <div className="space-y-2">
            <p className="text-sm flex items-center gap-1.5 text-emerald-700">
              <CheckCircle2 className="h-4 w-4" />
              {data.output_file_name}
              {data.output_file_size != null && ` · ${humanBytes(data.output_file_size)}`}
            </p>
            {data.note && <p className="text-xs text-muted-foreground">{data.note}</p>}
            <Button asChild className="w-full">
              <a href={data.download_url ?? "#"} download>
                <Download className="h-4 w-4 mr-1" /> Download
              </a>
            </Button>
            {data.expires_at && (
              <p className="text-[11px] text-muted-foreground">
                Available until {new Date(data.expires_at).toLocaleString()}.
              </p>
            )}
          </div>
        )}

        {data?.status === "failed" && (
          <div className="rounded border border-red-200 bg-red-50 px-2.5 py-2 text-sm text-red-800 flex items-start gap-1.5">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{data.error_message ?? "Unknown error."}</span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** "Recent Exports" — the current user's own jobs, newest first. */
export function ExportHistory({ limit = 15 }: { limit?: number }) {
  const history = useQuery({
    queryKey: ["dam-export-history", limit],
    queryFn: () => apiFetch<{ jobs: ExportJob[] }>(`/api/dam/export/history?limit=${limit}`),
    // A job started elsewhere in the app should appear without a page reload.
    refetchInterval: POLL_MS * 5,
  });
  const jobs = history.data?.jobs ?? [];

  return (
    <Card className="p-0 overflow-hidden">
      <h2 className="text-sm font-medium px-3 py-2 border-b">Recent exports</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/40">
            <tr>
              <th className="text-left px-3 py-1.5 font-medium">Type</th>
              <th className="text-left px-3 py-1.5 font-medium">Requested</th>
              <th className="text-left px-3 py-1.5 font-medium">Items</th>
              <th className="text-left px-3 py-1.5 font-medium">Size</th>
              <th className="text-left px-3 py-1.5 font-medium">Status</th>
              <th className="text-left px-3 py-1.5 font-medium" />
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => {
              const expired = isExportExpired(job);
              return (
                <tr key={job.job_id} className="border-t">
                  <td className="px-3 py-1.5">
                    {job.export_type === "zip" ? "ZIP bundle" : "Print-ready"}
                  </td>
                  <td className="px-3 py-1.5">{new Date(job.created_at).toLocaleString()}</td>
                  <td className="px-3 py-1.5">{job.total_items}</td>
                  <td className="px-3 py-1.5">
                    {job.output_file_size != null ? humanBytes(job.output_file_size) : "—"}
                  </td>
                  <td className="px-3 py-1.5"><ExportStatusBadge job={job} /></td>
                  <td className="px-3 py-1.5">
                    {/* An expired job's file has been swept from storage, so there
                        is deliberately no link to offer. */}
                    {job.status === "complete" && !expired ? (
                      <Button asChild size="sm" variant="ghost">
                        <a href={job.download_url ?? "#"} download title={job.output_file_name ?? undefined}>
                          <Download className="h-3.5 w-3.5" />
                        </a>
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {expired ? "Expired" : job.status === "failed" ? job.error_message ?? "Failed" : "—"}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
            {jobs.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                  {history.isLoading ? "Loading…" : "No exports yet."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
