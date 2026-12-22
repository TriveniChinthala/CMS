// AI MLR review: run the mlr-review service's checklist agents on a document.
//
// Start: the document's PDF and its brand's Pre-MLR context (the same payload
// GET /api/pre-mlr/brands/:id/context returns) go to mlr-review in one
// request, so the agents check the material against this customer's own PI,
// approved claims and brand guidelines.
//
// Follow-up: the run is polled (the checklist page asks every few seconds);
// once mlr-review finishes, each checklist item's verdict lands on
// mlr_check_results as the AI suggestion (ai_status / ai_suggestion /
// ai_evidence). A reviewer's own status is never changed.

import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { buildPreMlrContext } from "./preMlrContext.js";
import { preparePreMlrReviewPayload } from "./compliance/preMlrIntegrationService.js";
import { getDriverForAsset } from "./storageConfig.js";
import {
  getMlrReviewSettings, MlrReviewClient, MlrReviewError,
  type MlrChecklistResult, type MlrMaterialType, type MlrReport,
} from "./mlrReviewClient.js";

export type AiRunStatus = "queued" | "running" | "completed" | "failed";
export type AiItemStatus = "pass" | "fail" | "needs_review" | "na";

export interface AiReviewRunRow {
  id: number;
  document_id: number;
  document_version_id: number | null;
  asset_id: number | null;
  brand_id: number | null;
  external_review_id: string | null;
  status: AiRunStatus;
  progress_done: number;
  progress_total: number;
  error: string | null;
  overall_status: string | null;
  summary: Record<string, unknown> | null;
  items_suggested: number;
  initiated_by: number | null;
  initiated_by_name?: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export type StartResult =
  | { ok: true; run: AiReviewRunRow }
  | { ok: false; http: number; error: string; message: string };

const RUN_COLUMNS = `r.id, r.document_id, r.document_version_id, r.asset_id, r.brand_id, r.external_review_id,
  r.status, r.progress_done, r.progress_total, r.error, r.overall_status, r.summary, r.items_suggested,
  r.initiated_by, u.name AS initiated_by_name, r.created_at, r.updated_at, r.completed_at`;

/** A run that is still with mlr-review (one at a time per document). */
const ACTIVE: AiRunStatus[] = ["queued", "running"];

export function isMlrReviewConfigured(): boolean {
  return getMlrReviewSettings() !== null;
}

export async function latestAiReviewRun(tdb: TenantDb, documentId: number): Promise<AiReviewRunRow | null> {
  return (await tdb.get<AiReviewRunRow>(
    `SELECT ${RUN_COLUMNS} FROM mlr_ai_review_runs r LEFT JOIN users u ON u.id = r.initiated_by
      WHERE r.document_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    [documentId],
  )) ?? null;
}

async function getRun(tdb: TenantDb, runId: number): Promise<AiReviewRunRow> {
  const run = await tdb.get<AiReviewRunRow>(
    `SELECT ${RUN_COLUMNS} FROM mlr_ai_review_runs r LEFT JOIN users u ON u.id = r.initiated_by WHERE r.id = ?`,
    [runId],
  );
  if (!run) throw new Error(`mlr_ai_review_runs ${runId} not found`);
  return run;
}

/** The document's brand: its own, else its SKU's. */
export async function loadDocumentBrandId(tdb: TenantDb, documentId: number): Promise<number | null> {
  const row = await tdb.get<{ brand_id: number | null }>(
    `SELECT COALESCE(d.brand_id, (SELECT s.brand_id FROM skus s WHERE s.id = d.sku_id)) AS brand_id
       FROM documents d WHERE d.id = ?`,
    [documentId],
  );
  return row?.brand_id ?? null;
}

interface ReviewAsset {
  id: number;
  file_name: string;
  storage_provider: string;
  path: string;
  document_version_id: number | null;
}

interface AssetCandidate {
  id: number;
  file_name: string;
  mime_type: string | null;
  file_path: string;
  storage_provider: string | null;
  converted_pdf_path: string | null;
  conversion_status: string | null;
  document_version_id: number | null;
}

const isPdf = (name: string | null | undefined) => /\.pdf$/i.test(name ?? "");

/**
 * The PDF the agents read: the newest asset itself when it is a PDF, else its
 * PDF conversion. Older assets are older versions, so they are never used.
 */
export function chooseReviewPdf(rows: AssetCandidate[]): ReviewAsset | null {
  const latest = rows[0];
  if (!latest) return null;
  const provider = latest.storage_provider || "local";
  if (latest.mime_type === "application/pdf" || isPdf(latest.file_name)) {
    return {
      id: latest.id, file_name: latest.file_name, storage_provider: provider,
      path: latest.file_path, document_version_id: latest.document_version_id
    };
  }
  if (latest.conversion_status === "completed" && latest.converted_pdf_path) {
    return {
      id: latest.id, file_name: latest.file_name.replace(/\.[^.]+$/, "") + ".pdf",
      storage_provider: provider, path: latest.converted_pdf_path,
      document_version_id: latest.document_version_id
    };
  }
  return null;
}

async function pickReviewPdf(tdb: TenantDb, documentId: number): Promise<ReviewAsset | null> {
  const rows = await tdb.all<AssetCandidate>(
    `SELECT id, file_name, mime_type, file_path, storage_provider, converted_pdf_path,
            conversion_status, document_version_id
       FROM assets
      WHERE document_id = ? AND deleted_at IS NULL
      ORDER BY asset_version DESC, id DESC`,
    [documentId],
  );
  return chooseReviewPdf(rows);
}

/**
 * mlr-review's material type from the document type. Its classifier detects
 * the type from the content anyway; this is only the fallback it starts from.
 */
export function materialTypeFor(typeCode: string | null, typeLabel: string | null): MlrMaterialType {
  const t = `${typeCode ?? ""} ${typeLabel ?? ""}`.toLowerCase();
  if (/e-?mail|emailer|\brte\b/.test(t)) return "approved_email";
  if (/web|site|landing|banner|digital ad/.test(t)) return "webpage";
  if (/patient|leaflet|\bpil\b/.test(t)) return "patient_leaflet";
  if (/poster|congress|booth|panel/.test(t)) return "conference_poster";
  return "detail_aid";
}

/** Why the document cannot be reviewed yet ([] = it can). */
export async function aiReviewBlockers(tdb: TenantDb, documentId: number): Promise<string[]> {
  const blockers: string[] = [];
  if (!isMlrReviewConfigured()) blockers.push("AI MLR review is not set up on this server.");
  if (!(await loadDocumentBrandId(tdb, documentId))) {
    blockers.push("This document has no product, so there is no brand context to check it against.");
  }
  if (!(await pickReviewPdf(tdb, documentId))) {
    blockers.push("The document needs a PDF (or a file converted to PDF) to review.");
  }
  return blockers;
}

export async function startAiReview(opts: {
  tenantId: number;
  tdb: TenantDb;
  documentId: number;
  user: { id: number; name: string };
  client?: MlrReviewClient;
}): Promise<StartResult> {
  const { tenantId, tdb, documentId, user } = opts;
  const settings = getMlrReviewSettings();
  if (!settings && !opts.client) {
    return { ok: false, http: 503, error: "MLR_REVIEW_NOT_CONFIGURED", message: "AI MLR review is not set up on this server." };
  }
  const doc = await tdb.get<{ id: number; title: string; document_type_id: number | null }>(
    "SELECT id, title, document_type_id FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) return { ok: false, http: 404, error: "not_found", message: "Document not found." };

  const active = await tdb.get<{ id: number }>(
    "SELECT id FROM mlr_ai_review_runs WHERE document_id = ? AND status = ANY(?) LIMIT 1",
    [documentId, ACTIVE],
  );
  if (active) {
    return { ok: false, http: 409, error: "ALREADY_RUNNING", message: "An AI review of this document is already running." };
  }

  const brandId = await loadDocumentBrandId(tdb, documentId);
  if (!brandId) {
    return { ok: false, http: 400, error: "NO_BRAND", message: "This document has no product, so there is no brand context to check it against." };
  }
  const context = await buildPreMlrContext(tdb, brandId);
  if (!context) {
    return { ok: false, http: 400, error: "BRAND_INACTIVE", message: "This document's product is missing or inactive." };
  }
  const asset = await pickReviewPdf(tdb, documentId);
  if (!asset) {
    return { ok: false, http: 400, error: "NO_PDF", message: "The document needs a PDF (or a file converted to PDF) to review." };
  }

  const docType = doc.document_type_id == null ? null : await tdb.get<{ type_code: string | null; type_label: string | null }>(
    "SELECT type_code, type_label FROM content_taxonomy WHERE id = ?",
    [doc.document_type_id],
  );

  const inserted = await tdb.get<{ id: number }>(
    `INSERT INTO mlr_ai_review_runs (document_id, document_version_id, asset_id, brand_id, status, initiated_by)
     VALUES (?, ?, ?, ?, 'queued', ?) RETURNING id`,
    [documentId, asset.document_version_id, asset.id, brandId, user.id],
  );
  const runId = inserted!.id;

  try {
    const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);
    const file = await driver.read(asset.path);
    const client = opts.client ?? new MlrReviewClient(settings!);

    let cmsContext: Record<string, unknown> | null = null;
    try {
      const preMlrPayload = await preparePreMlrReviewPayload(tdb, documentId, {
        materialTypeFallback: docType?.type_code ?? undefined,
      });
      cmsContext = preMlrPayload.cms_context as Record<string, unknown>;
    } catch (err) {
      logger.warn({ err, documentId }, "Failed to assemble complete pre-MLR review payload; proceeding with brandContext");
    }

    const created = await client.submitReview({
      file,
      fileName: asset.file_name,
      materialType: materialTypeFor(docType?.type_code ?? null, docType?.type_label ?? null),
      brandContext: context,
      cmsContext,
      triggeredBy: { id: String(user.id), name: user.name },
    });
    await tdb.run(
      "UPDATE mlr_ai_review_runs SET external_review_id = ?, updated_at = now() WHERE id = ?",
      [created.review_id, runId],
    );
  } catch (e) {
    logger.error({ err: e, documentId, runId }, "AI MLR review start failed");
    const message = e instanceof MlrReviewError
      ? e.message
      : (e as Error)?.message?.includes("ENOENT")
        ? "The document asset file is missing from server storage."
        : "Could not send the document to the AI review service.";
    await tdb.run(
      "UPDATE mlr_ai_review_runs SET status = 'failed', error = ?, updated_at = now(), completed_at = now() WHERE id = ?",
      [message, runId],
    );
    return { ok: false, http: 502, error: "MLR_REVIEW_FAILED", message };
  }
  return { ok: true, run: await getRun(tdb, runId) };
}

/**
 * Bring an active run up to date with mlr-review; on completion, store the
 * report and write the AI suggestions. Finished runs are returned as they are.
 * A temporary failure to reach mlr-review leaves the run as it was.
 */
export async function refreshAiReviewRun(
  tdb: TenantDb,
  run: AiReviewRunRow,
  client?: MlrReviewClient,
): Promise<AiReviewRunRow> {
  if (!ACTIVE.includes(run.status) || !run.external_review_id) return run;
  const settings = getMlrReviewSettings();
  if (!settings && !client) return run;
  const api = client ?? new MlrReviewClient(settings!);

  let status;
  try {
    status = await api.getStatus(run.external_review_id);
  } catch (e) {
    if (e instanceof MlrReviewError && e.httpStatus === 404) {
      await tdb.run(
        "UPDATE mlr_ai_review_runs SET status = 'failed', error = ?, updated_at = now(), completed_at = now() WHERE id = ?",
        ["The AI review service no longer has this review.", run.id],
      );
      return getRun(tdb, run.id);
    }
    return run;
  }

  if (status.status === "failed") {
    await tdb.run(
      "UPDATE mlr_ai_review_runs SET status = 'failed', error = ?, updated_at = now(), completed_at = now() WHERE id = ?",
      [status.error || "The AI review could not be completed.", run.id],
    );
    return getRun(tdb, run.id);
  }
  if (status.status !== "completed") {
    await tdb.run(
      "UPDATE mlr_ai_review_runs SET status = ?, progress_done = ?, progress_total = ?, updated_at = now() WHERE id = ?",
      [status.status === "running" ? "running" : "queued", status.progress_done ?? 0, status.progress_total ?? 0, run.id],
    );
    return getRun(tdb, run.id);
  }

  let report: MlrReport;
  try {
    report = await api.getReport(run.external_review_id);
  } catch {
    return run;
  }
  const suggested = await applyAiSuggestions(tdb, run.id, run.document_id, report);
  await tdb.run(
    `UPDATE mlr_ai_review_runs
        SET status = 'completed', progress_done = ?, progress_total = ?, overall_status = ?,
            summary = ?, report = ?, items_suggested = ?, updated_at = now(), completed_at = now()
      WHERE id = ?`,
    [status.progress_total ?? 0, status.progress_total ?? 0, report.overall_status ?? null,
    JSON.stringify(report.summary ?? {}), JSON.stringify(report), suggested, run.id],
  );
  return getRun(tdb, run.id);
}

const AI_STATUS: Record<string, AiItemStatus> = {
  PASS: "pass", FAIL: "fail", NEEDS_REVIEW: "needs_review", NOT_APPLICABLE: "na",
};
const VERDICT_LABEL: Record<AiItemStatus, string> = {
  pass: "Pass", fail: "Fail", needs_review: "Needs review", na: "Not applicable",
};

/** Every checklist verdict in the report, one per item (the most severe wins). */
export function checklistVerdicts(report: MlrReport): Map<number, MlrChecklistResult & { ai: AiItemStatus }> {
  const rank: Record<AiItemStatus, number> = { fail: 3, needs_review: 2, pass: 1, na: 0 };
  const out = new Map<number, MlrChecklistResult & { ai: AiItemStatus }>();
  for (const check of report.checks ?? []) {
    for (const r of check.checklist_results ?? []) {
      const ai = AI_STATUS[String(r.status).toUpperCase()];
      if (!ai || !Number.isInteger(r.checklist_id)) continue;
      const prev = out.get(r.checklist_id);
      if (!prev || rank[ai] > rank[prev.ai]) out.set(r.checklist_id, { ...r, ai });
    }
  }
  return out;
}

function suggestionText(v: MlrChecklistResult & { ai: AiItemStatus }): string {
  const parts = [`${VERDICT_LABEL[v.ai]}.`];
  if (v.reason?.trim()) parts.push(v.reason.trim());
  if (v.recommendation?.trim()) parts.push(`Recommendation: ${v.recommendation.trim()}`);
  return parts.join(" ").slice(0, 4000);
}

/**
 * Write the report's verdicts onto the document's checklist. Matches by item
 * number (both sides use the same 484-item checklist). Only the AI columns are
 * written; a reviewer's status, notes and evidence are left alone.
 */
export async function applyAiSuggestions(
  tdb: TenantDb,
  runId: number,
  documentId: number,
  report: MlrReport,
): Promise<number> {
  const verdicts = checklistVerdicts(report);
  if (verdicts.size === 0) return 0;
  const items = await tdb.all<{ id: number; item_number: number }>(
    "SELECT id, item_number FROM mlr_checklist_items WHERE item_number = ANY(?)",
    [[...verdicts.keys()]],
  );
  let written = 0;
  for (const item of items) {
    const v = verdicts.get(item.item_number)!;
    const evidence = {
      requirement: v.requirement ?? null,
      reason: v.reason ?? null,
      recommendation: v.recommendation ?? null,
      supporting_evidence: v.supporting_evidence ?? [],
      reviewed_content: v.reviewed_content ?? [],
    };
    await tdb.run(
      `INSERT INTO mlr_check_results (document_id, checklist_item_id, ai_status, ai_suggestion, ai_evidence, ai_review_run_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, document_id, checklist_item_id) DO UPDATE SET
         ai_status = excluded.ai_status, ai_suggestion = excluded.ai_suggestion,
         ai_evidence = excluded.ai_evidence, ai_review_run_id = excluded.ai_review_run_id,
         updated_at = now()`,
      [documentId, item.id, v.ai, suggestionText(v), JSON.stringify(evidence), runId],
    );
    written++;
  }
  return written;
}
