import { apiFetch, apiPost } from "@/lib/api";
import type {
  ApprovalReview,
  Job,
  JobFilters,
  JobLog,
  Result,
  Step,
  Task,
  Usage,
} from "./types";
export const agentApi = {
  jobs: (filters: JobFilters, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    Object.entries(filters).forEach(([k, v]) => {
      if (v !== undefined && v !== "") q.set(k, String(v));
    });
    return apiFetch<{ jobs: Job[]; total: number }>(`/api/agent-jobs?${q}`, {
      signal,
    });
  },
  job: (id: string, signal?: AbortSignal) =>
    apiFetch<{ job: Job }>(`/api/agent-jobs/${encodeURIComponent(id)}`, {
      signal,
    }),
  steps: (id: string, signal?: AbortSignal) =>
    apiFetch<{ steps: Step[] }>(`/api/agent-jobs/${id}/steps`, { signal }),
  logs: (id: string, level: string, offset: number, signal?: AbortSignal) =>
    apiFetch<{ logs: JobLog[] }>(
      `/api/agent-jobs/${id}/logs?limit=50&offset=${offset}${level ? `&level=${level}` : ""}`,
      { signal },
    ),
  result: (id: string, signal?: AbortSignal) =>
    apiFetch<{ result: Result | null }>(`/api/agent-jobs/${id}/result`, {
      signal,
    }),
  usage: (id: string, signal?: AbortSignal) =>
    apiFetch<Usage>(`/api/agent-jobs/${id}/usage`, { signal }),
  download: (id: string) =>
    apiFetch<{ url: string; expires_in: number }>(
      `/api/agent-jobs/${id}/result/download`,
    ),
  cancel: (id: string) =>
    apiPost<{ cancelled: boolean; cancellation_state: string; job: Job }>(
      `/api/agent-jobs/${id}/cancel`,
      {},
    ),
  approvals: (signal?: AbortSignal) =>
    apiFetch<{ tasks: Task[] }>("/api/agent-approvals", { signal }),
  review: (id: string, signal?: AbortSignal) =>
    apiFetch<ApprovalReview>(
      `/api/agent-approvals/${encodeURIComponent(id)}/review`,
      { signal },
    ),
  approve: (id: string, comment: string, password?: string) =>
    apiPost(`/api/agent-approvals/${id}/decide`, {
      decision: "approved",
      comment,
      ...(password ? { password } : {}),
    }),
  /** D06: rejection stops the job; a comment is mandatory (server-enforced). */
  reject: (id: string, comment: string, password?: string) =>
    apiPost(`/api/agent-approvals/${encodeURIComponent(id)}/decide`, {
      decision: "rejected",
      comment,
      ...(password ? { password } : {}),
    }),
  import: (id: string, kind: "claims" | "pi-sections", body: unknown) =>
    apiPost<{
      requested: number;
      created?: unknown[];
      skipped?: unknown[];
      results?: unknown[];
    }>(`/api/agent-jobs/${id}/import-${kind}`, body),
};
