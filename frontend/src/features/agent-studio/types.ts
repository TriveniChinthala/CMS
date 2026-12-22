export interface AgentCapabilities {
  manage: boolean;
  run: boolean;
  approve: boolean;
  import_claims: boolean;
  import_pi_sections: boolean;
  /** Approval decisions, cancellation and business-page runs: activated runtime only. */
  runtime_actions?: boolean;
  validated_pi_import_runtime?: boolean;
}
export type DetailPanel = "steps" | "logs" | "results";
export interface Job {
  id: string;
  agent_id: string;
  agent_version_id: string;
  feature_key: string;
  status: string;
  document_id: number | null;
  document_version_id: number | null;
  brand_id: number | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
  import_status: string;
  trigger_type?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  pinned?: Record<string, unknown>;
  input_manifest?: { references?: Array<{ pi_document_id?: number; pi_version?: string; pi_file_name?: string | null }> };
}
export interface Step {
  id: string;
  step_id: string;
  step_index: number;
  tool_name: string;
  tool_version: string;
  attempt: number;
  status: string;
  error_payload: unknown;
  started_at: string;
  completed_at: string | null;
}
export interface JobLog {
  id: string;
  step_id: string | null;
  level: string;
  event_code: string;
  message: string;
  metadata: unknown;
  created_at: string;
}
export interface Result {
  id: string;
  outcome: string;
  result_payload: Record<string, unknown> | null;
  result_artifact_key: string | null;
  result_sha256: string | null;
  import_status: string;
  imported_at?: string | null;
}
export interface Usage {
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  steps: Array<{
    step_id: string;
    tool: string;
    duration_ms: number | null;
    input_tokens: number | null;
    output_tokens: number | null;
  }>;
}
export interface Task {
  id: string;
  job_id: string;
  step_id: string;
  status: string;
  expires_at: string | null;
  created_at?: string;
  agent_name?: string | null;
  document_title?: string | null;
  requester_name?: string | null;
  requires_reauthentication?: boolean;
}
export interface ApprovalReview {
  task: Task;
  job: Pick<
    Job,
    "id" | "status" | "created_at" | "document_id" | "document_version_id"
  >;
  source: { id: number; title: string; document_number: string } | null;
  review: {
    summary: string | null;
    review_items: Array<Record<string, unknown>>;
    source_references: Array<Record<string, unknown>>;
    evidence_references: Array<Record<string, unknown>>;
  };
}
export interface JobFilters {
  from?: string;
  to?: string;
  trigger?: "all" | "business" | "test";
  status?: string;
  agent_id?: string;
  feature_key?: string;
  document_id?: number;
  limit: number;
  offset: number;
}
export const terminalStatuses = new Set([
  "COMPLETED",
  "DONE",
  "FAILED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
]);
export const canReadJobs = (c: AgentCapabilities) => c.manage || c.run;
export const completed = (s: string) => s === "COMPLETED" || s === "DONE";
export function readableJobStatus(status: string) {
  if (status === "DONE") return "Completed";
  if (status === "WAITING_APPROVAL") return "Waiting for approval";
  return status.replace(/_/g, " ").toLowerCase().replace(/^./, (letter) => letter.toUpperCase());
}
export const formatTime = (s: string | null | undefined) =>
  s ? new Date(s).toLocaleString() : "Not reported";
export const pollInterval = (status?: string) =>
  status && terminalStatuses.has(status) ? false : 5000;
