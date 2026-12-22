/**
 * Shapes returned by the /api/documents/bulk/* selection + job endpoints
 * (backend services/bulkSelection.ts and services/bulkJobs.ts).
 */

export type PermissionAction =
  | "transition" | "update_fields" | "update_division" | "archive" | "binder_add"
  | "export" | "cart_add" | "legal_hold" | "reassign";

export interface PermissionDocument {
  document_id: number;
  allowed: boolean;
  reason?: string;
  message?: string;
  document_number?: string;
  title?: string;
  object_type_id?: number;
  object_type_name?: string | null;
  lifecycle_id?: number;
  lifecycle_name?: string | null;
  current_stage_id?: number;
  current_stage_name?: string | null;
  created_by?: number;
}

export interface PermissionReport {
  action: PermissionAction;
  total: number;
  allowed: number;
  allowed_ids: number[];
  denied: Record<string, number>;
  documents: PermissionDocument[];
  /** M5: above this many documents Finish needs the typed confirmation;
   *  null for actions that never need one (export, cart, binder). */
  confirm_threshold?: number | null;
}

/**
 * M5: mirrors backend services/bulkSelection.ts (BULK_CONFIRM_THRESHOLD,
 * DESTRUCTIVE_PERMISSION_ACTIONS). The wizard prefers the server's
 * `confirm_threshold` from calculate-permissions and falls back to these.
 */
export const BULK_CONFIRM_THRESHOLD = 25;
export const DESTRUCTIVE_PERMISSION_ACTIONS: readonly PermissionAction[] = [
  "transition", "update_fields", "update_division", "archive", "legal_hold", "reassign",
];

export type BulkJobStatus = "queued" | "running" | "completed" | "completed_with_errors" | "failed";

export interface BulkJobResult {
  document_id: number;
  document_number?: string | null;
  ok: boolean;
  error?: string;
  message?: string;
  note?: string;
  reason?: string | null;
  // Bulk upload (action "upload") rows only — identified by manifest line;
  // document_id is 0 unless the row created a document.
  row?: number;
  title?: string;
  outcome?: "created" | "failed" | "skipped_duplicate";
  asset_id?: number;
  file_name?: string;
  /** Existing documents this row duplicates that the uploader can read. */
  duplicate_of?: Array<{ document_id: number; document_number: string }>;
  /** Matching documents the uploader cannot read (only counted). */
  duplicate_hidden?: number;
}

export interface BulkJob {
  id: number;
  action: string;
  action_label: string;
  status: BulkJobStatus;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  params: Record<string, unknown>;
  summary: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  results?: BulkJobResult[];
}

export interface BulkJobQueued {
  job_id: number;
  status: "queued";
  total: number;
  status_url: string;
  /** POST /bulk/upload only: what the job does with duplicate rows. */
  on_duplicate?: "skip" | "create";
}

/** How a bulk-job result row is named: its document, or its manifest line. */
export function resultLabel(r: BulkJobResult): string {
  if (r.document_number) return r.document_number;
  if (typeof r.row === "number") return `Row ${r.row}${r.title ? ` "${r.title}"` : ""}`;
  return `#${r.document_id}`;
}

/** A stable React key for a result row (upload rows share document_id 0). */
export function resultKey(r: BulkJobResult, i: number): string {
  return typeof r.row === "number" ? `row-${r.row}` : `doc-${r.document_id}-${i}`;
}

/** Plain-language copy for the per-document reason codes. */
export const REASON_COPY: Record<string, string> = {
  not_found: "No longer exists",
  forbidden: "No permission",
  legal_hold: "Under legal hold",
  document_locked: "Locked (approved content)",
  withdrawn: "Withdrawn",
  transition_not_available: "No transition available",
  stage_missing: "Stage missing",
  not_authorized_to_reassign: "Not allowed to reassign",
  skipped_duplicate: "Skipped — duplicate",
  row_failed: "Row could not be imported",
};

export function reasonLabel(code: string | undefined, message?: string): string {
  if (message) return message;
  if (!code) return "";
  return REASON_COPY[code] ?? code.replace(/_/g, " ");
}

export function isTerminal(status: BulkJobStatus | undefined): boolean {
  return status === "completed" || status === "completed_with_errors" || status === "failed";
}
