/**
 * User-facing labels for background-job statuses (tracker L2).
 *
 * Export jobs (export_jobs, /api/dam/export, /api/documents/bulk/export) store
 * and return `complete`; bulk jobs (bulk_jobs, /api/bulk-jobs) `completed`.
 * Both spellings are part of the API and of stored rows, so they are left as
 * they are and only the label shown to people is unified here.
 */
const LABELS: Record<string, string> = {
  pending: "Pending",
  queued: "Queued",
  processing: "Processing",
  running: "Running",
  complete: "Completed",
  completed: "Completed",
  completed_with_errors: "Completed with errors",
  failed: "Failed",
};

export function jobStatusLabel(status: string): string {
  return LABELS[status] ?? status.replace(/_/g, " ");
}
