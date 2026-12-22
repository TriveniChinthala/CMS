// HTTP client for the mlr-review service (the 57 checklist agents).
//
//   POST /reviews                multipart: file (PDF), material_type, scope,
//                                triggered_by_id/_name, brand_context (JSON)
//   GET  /reviews/{id}           status + progress
//   GET  /reviews/{id}/report    full report (409 until completed)
//
// The service authenticates callers with a shared key sent as X-API-Key.

import { config } from "../config/env.js";
import { fetchWithRetry, formatNetworkError } from "./crmOAuth.js";

/** Material types the mlr-review classifier accepts (its MaterialType enum). */
export type MlrMaterialType =
  | "detail_aid"
  | "approved_email"
  | "webpage"
  | "patient_leaflet"
  | "conference_poster";

export interface MlrReviewStatus {
  review_id: string;
  status: "queued" | "running" | "completed" | "failed";
  progress_done: number;
  progress_total: number;
  error: string | null;
}

export class MlrReviewError extends Error {
  constructor(message: string, readonly httpStatus: number | null = null) {
    super(message);
    this.name = "MlrReviewError";
  }
}

export interface MlrReviewSettings {
  baseUrl: string;
  apiKey: string | null;
  timeoutMs?: number;
}

/** The configured service, or null when AI MLR review is off. */
export function getMlrReviewSettings(): MlrReviewSettings | null {
  const { baseUrl, apiKey, timeoutMs } = config.mlrReview;
  return baseUrl ? { baseUrl, apiKey, timeoutMs } : null;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 600_000; // 10 minutes for large PDF uploads

export class MlrReviewClient {
  constructor(private readonly settings: MlrReviewSettings) {}

  private headers(): Record<string, string> {
    return this.settings.apiKey ? { "X-API-Key": this.settings.apiKey } : {};
  }

  private async call(path: string, init: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Response> {
    try {
      return await fetchWithRetry(`${this.settings.baseUrl}${path}`, {
        ...init,
        headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
        signal: AbortSignal.timeout(timeoutMs),
      }, 1);
    } catch (e) {
      throw new MlrReviewError(formatNetworkError(e, "The MLR review service"));
    }
  }

  private async json<T>(res: Response, what: string): Promise<T> {
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let detail = "";
      try {
        const parsed = JSON.parse(body) as { detail?: unknown };
        if (typeof parsed.detail === "string") detail = parsed.detail;
      } catch { /* not JSON */ }
      const reason = res.status === 401
        ? "The MLR review service rejected the API key."
        : detail || `The MLR review service returned HTTP ${res.status}.`;
      throw new MlrReviewError(`${what}: ${reason}`, res.status);
    }
    return (await res.json()) as T;
  }

  async submitReview(input: {
    file: Buffer;
    fileName: string;
    materialType: MlrMaterialType;
    brandContext?: unknown;
    cmsContext?: unknown;
    triggeredBy?: { id: string; name: string };
  }): Promise<{ review_id: string; status: string }> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(input.file)], { type: "application/pdf" }), input.fileName);
    form.append("material_type", input.materialType);
    form.append("scope", "all");
    if (input.cmsContext) {
      form.append("cms_context", JSON.stringify(input.cmsContext));
    }
    if (input.brandContext) {
      form.append("brand_context", JSON.stringify(input.brandContext));
    }
    if (input.triggeredBy) {
      form.append("triggered_by_id", input.triggeredBy.id);
      form.append("triggered_by_name", input.triggeredBy.name);
    }
    const uploadTimeout = this.settings.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    const res = await this.call("/reviews", { method: "POST", body: form }, uploadTimeout);
    return this.json(res, "Could not start the review");
  }

  async getStatus(reviewId: string): Promise<MlrReviewStatus> {
    const res = await this.call(`/reviews/${encodeURIComponent(reviewId)}`, { method: "GET" });
    return this.json(res, "Could not read the review status");
  }

  async getReport(reviewId: string): Promise<MlrReport> {
    const res = await this.call(`/reviews/${encodeURIComponent(reviewId)}/report`, { method: "GET" });
    return this.json(res, "Could not read the review report");
  }
}

/** The parts of the mlr-review report the CMS reads. */
export interface MlrChecklistResult {
  checklist_id: number;
  requirement?: string;
  status: "PASS" | "FAIL" | "NEEDS_REVIEW" | "NOT_APPLICABLE" | string;
  reason?: string;
  recommendation?: string;
  supporting_evidence?: unknown[];
  reviewed_content?: unknown[];
  content?: {
    flagged?: Array<{ text?: string; issue?: string; [key: string]: unknown }>;
    passed?: Array<{ text?: string; issue?: string; [key: string]: unknown }>;
  };
  [key: string]: unknown;
}

export interface MlrReport {
  review_id?: string;
  overall_status?: string;
  summary?: Record<string, unknown>;
  material_type?: string;
  brand_context?: Record<string, unknown>;
  checks?: Array<{
    check_id?: string;
    title?: string;
    review_area?: string;
    status?: string;
    checklist_results?: MlrChecklistResult[];
  }>;
  [key: string]: unknown;
}
