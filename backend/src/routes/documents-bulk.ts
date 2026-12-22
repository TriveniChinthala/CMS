/**
 * Document bulk operations + the Library filter-panel facets.
 *
 * Mounted on /api/documents BEFORE routes/documents.ts so it can claim
 * /documents/bulk/* and /documents/filter-facets before that router's /:id
 * patterns would see them — the same ordering trick routes/index.ts already
 * uses for assetsRouter and the MLR/translations routers.
 *
 * GET / (the paged list, its filters and the typed full-text search) is served
 * by routes/documents.ts; both go through services/documentSearch.ts.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import fs from "node:fs";
import multer from "multer";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin.js";
import { writeAudit } from "../services/audit.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { canRead, getUserRoleIds, isViewOnlyRole, type DocumentRow } from "../services/document.js";
import { resolveVisibility } from "../services/documentVisibility.js";
import { attachAssetToDocument } from "./assets.js";
import {
  MAX_ASYNC_BULK_DOCUMENTS,
  BulkUpdateRejectedError,
  parseDocumentIds,
  prepareBulkUpdate,
} from "../services/documentBulk.js";
import {
  BULK_ACTION_LABELS,
  BulkJobRejectedError,
  bulkJobResponse,
  createBulkJob,
  createJobTempDir,
  getBulkJob,
  listBulkJobs,
  removeJobTempDir,
  startBulkJob,
  type BulkJobAction,
} from "../services/bulkJobs.js";
import {
  BULK_CONFIRM_THRESHOLD,
  DESTRUCTIVE_PERMISSION_ACTIONS,
  ESIGNATURE_BLOCK_MESSAGE,
  MAX_SELECTION_CANDIDATES,
  PERMISSION_ACTIONS,
  calculatePermissions,
  editableFields,
  findActionableForTransition,
  reassignOptions,
  requiredConfirmCount,
  resolveSelection,
  transitionOptions,
  type PermissionAction,
} from "../services/bulkSelection.js";
import { getLegalHold } from "../services/dam/legal-hold.js";
import { verifyHoldRemoval } from "./admin/legal-holds.js";
import { canReassign } from "../services/taskPriority.js";
import { BINDER_VERSION_SELECTIONS, EXPORT_NAMING_FIELDS } from "../services/documentExport.js";
import { binderHiddenFrom, resolveBinderAccess } from "../services/documentBinder.js";
import {
  BULK_UPLOAD_ARCHIVE_FILE,
  BULK_UPLOAD_MANIFEST_FILE,
  MAX_BULK_UPLOAD_ROWS,
  MAX_BULK_UPLOAD_UNCOMPRESSED_BYTES,
  BulkUploadRejectedError,
  openArchive,
  parseManifest,
  parseOnDuplicate,
  registerBulkUploadExecutor,
} from "../services/documentBulkUpload.js";
import {
  TemplateNotFoundError,
  buildUploadTemplate,
  uploadValidValues,
} from "../services/documentBulkUploadTemplate.js";
import {
  computeSidebarFacets,
  labelSidebarFacets,
  parseDocumentListFilters,
} from "../services/documentSearch.js";
import {
  createExportJob,
  getExportJob,
  isExportAdmin,
  openExportOutputStream,
  startExportJob,
  type ExportJobRow,
} from "../services/dam/export-engine.js";

const router: IRouter = Router();
// requireUser is applied per route rather than router-wide: this router sits in
// FRONT of routes/documents.ts, so a router-wide guard would re-run its session
// lookup for every /documents/* request that merely passes through on its way
// to that router.

// ---------------------------------------------------------------------------
// GET /api/documents/filter-facets — the Library filter panel's options and
// counts (beta blocker B3).
//
// The panel used to derive both from the full, unpaged document list held in
// the browser. Takes the same query parameters as GET /api/documents (search
// text, search facets, sidebar filters, binder) and answers, per sidebar
// filter, every value present in the caller's visible documents with the
// count that choosing it would return while the other filters stay on.
//
// GET /api/documents itself (paged list + typed search) is served by
// routes/documents.ts; this router only claims the literal paths it owns.
// ---------------------------------------------------------------------------
router.get("/filter-facets", requireUser, async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  const visibility = await resolveVisibility(req.tenantDb!, userId, effectiveRoleIds);
  if (!visibility.usePredicate) {
    // External designers: no SQL form of their visibility, so no counts —
    // the panel then offers the filters without numbers.
    res.json({ facets: null });
    return;
  }
  const filters = parseDocumentListFilters(req.query as Record<string, unknown>);
  try {
    const facets = await labelSidebarFacets(
      rawDb, req.tenantId!, await computeSidebarFacets(rawDb, req.tenantId!, visibility, filters),
    );
    res.json({ facets });
  } catch (e) {
    req.log?.error({ err: (e as Error).message }, "document filter facets failed");
    res.status(500).json({ error: "facets_failed" });
  }
});

// ---------------------------------------------------------------------------
// Shared request parsing for every bulk endpoint
//
// `max` is the ceiling for the endpoint: MAX_ASYNC_BULK_DOCUMENTS (1,000) for
// everything that runs as an asynchronous job — the bulk jobs and the
// (streamed) export. MAX_BULK_DOCUMENTS (500) remains the ceiling of the
// synchronous service loops in services/documentBulk.ts, which no route
// calls inside a request any more.
// ---------------------------------------------------------------------------
function readIds(req: Request, res: Response, max = MAX_ASYNC_BULK_DOCUMENTS): number[] | null {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const ids = parseDocumentIds(body.document_ids);
  if (ids.length === 0) {
    res.status(400).json({ error: "document_ids is required" });
    return null;
  }
  if (ids.length > max) {
    res.status(400).json({
      error: "too_many_documents",
      message: `Act on at most ${max} documents at a time. Narrow the selection.`,
    });
    return null;
  }
  return ids;
}

/**
 * M5: a destructive bulk request above BULK_CONFIRM_THRESHOLD documents must
 * echo the number of documents it acts on as `confirm_count` (the wizard's
 * typed confirmation). Answers 400 `confirmation_required` with the expected
 * count and returns false when it does not. Called after the endpoint's own
 * validation, immediately before the job is queued.
 */
function confirmed(req: Request, res: Response, ids: number[]): boolean {
  const expected = requiredConfirmCount(ids.length);
  if (expected === null) return true;
  const raw = ((req.body ?? {}) as Record<string, unknown>).confirm_count;
  if ((typeof raw === "number" || typeof raw === "string") && Number(raw) === expected) return true;
  res.status(400).json({
    error: "confirmation_required",
    expected_count: expected,
    threshold: BULK_CONFIRM_THRESHOLD,
    message: `This changes ${expected} documents. Confirm by sending confirm_count: ${expected}.`,
  });
  return false;
}

/**
 * Record an asynchronous bulk job and start it. Answers 202 with the job id;
 * the outcome arrives as a notification and via GET /bulk/jobs/:id.
 */
async function queueJob(
  req: Request,
  res: Response,
  action: BulkJobAction,
  ids: number[],
  params: Record<string, unknown>,
  extra: { reauthenticated?: boolean } = {},
): Promise<void> {
  try {
    const jobId = await createBulkJob(rawDb, req.tenantId!, req.session.userId!, {
      action,
      documentIds: ids,
      params,
      reauthenticated: extra.reauthenticated,
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    startBulkJob(rawDb, req.tenantId!, jobId);
    res.status(202).json({
      job_id: jobId,
      status: "queued",
      total: ids.length,
      status_url: `/api/documents/bulk/jobs/${jobId}`,
    });
  } catch (e) {
    if (e instanceof BulkJobRejectedError) {
      res.status(e.status).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
}

function bulkUpdateRejection(res: Response, e: BulkUpdateRejectedError): void {
  const messages: Record<string, string> = {
    data_and_data_patch: "Send either data (replace) or data_patch (merge), not both.",
    empty_data_patch: "data_patch must set or clear at least one field.",
    field_both_set_and_cleared: "A field cannot be both set and cleared in one edit.",
    change_reason_required: "A change reason is required when editing document data.",
  };
  res.status(400).json({
    error: e.message === "unsupported_fields" ? "unsupported_fields" : e.message,
    fields: e.fields,
    message: messages[e.message]
      ?? ("Bulk update accepts only the fields the single-document PATCH accepts: "
        + "data or data_patch (with change_reason) and division_id."),
  });
}

// ---------------------------------------------------------------------------
// a. POST /api/documents/bulk/transition  — async (202 + job id)
//
// A target stage that requires an e-signature, or that issues an approval
// code, is refused UP FRONT: bulk requests never carry a signature, so every
// document would fail inside performTransition anyway. Signed batch approval
// exists only inside a review meeting (services/reviewMeeting.ts). A
// transition-level signature flag is still caught per document by
// performTransition itself.
//
// M3: a selection in which NO document can make this transition (unreadable,
// legal hold, already there, or no such transition offered to the caller) is
// a 400 `no_actionable_documents` with the per-reason counts, instead of a job
// that can only fail on every row. One actionable document is enough to queue
// the job; the rest are reported per document by the job as before.
// ---------------------------------------------------------------------------
router.post("/bulk/transition", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const targetStageId = Number(body.target_stage_id);
  if (!Number.isInteger(targetStageId) || targetStageId <= 0) {
    res.status(400).json({ error: "target_stage_id is required" }); return;
  }
  const stage = await req.tenantDb!.get<{ id: number; requires_esignature: number; issues_approval_code: number }>(
    "SELECT id, requires_esignature, issues_approval_code FROM stages WHERE id = ?", [targetStageId],
  );
  if (!stage) { res.status(404).json({ error: "stage_not_found" }); return; }
  if (stage.requires_esignature === 1 || stage.issues_approval_code === 1) {
    res.status(400).json({ error: "esignature_required", message: ESIGNATURE_BLOCK_MESSAGE });
    return;
  }
  const actionable = await findActionableForTransition(rawDb, req.tenantId!, req.session.userId!, ids, targetStageId);
  if (!actionable.actionable) {
    res.status(400).json({
      error: "no_actionable_documents",
      message: "None of the selected documents can be moved to this stage, so no job was started.",
      denied: actionable.denied,
    });
    return;
  }

  if (!confirmed(req, res, ids)) return;

  const assignedUserId = Number(body.assigned_user_id);
  await queueJob(req, res, "transition", ids, {
    target_stage_id: targetStageId,
    comment: typeof body.comment === "string" ? body.comment : undefined,
    assigned_user_id: Number.isInteger(assignedUserId) && assignedUserId > 0 ? assignedUserId : null,
  });
});

// ---------------------------------------------------------------------------
// b. POST /api/documents/bulk/update  — async (202 + job id)
//
// `updates` accepts `data_patch` (merge-safe Edit Fields), `data` (full
// replace, as the single PATCH), and/or `division_id`, with `change_reason`
// mandatory for any data edit. The whole request is validated BEFORE a job is
// recorded, so a malformed edit is a 400 here rather than a failed job later.
// ---------------------------------------------------------------------------
router.post("/bulk/update", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const updates = body.updates;
  if (typeof updates !== "object" || updates === null || Array.isArray(updates)) {
    res.status(400).json({ error: "updates must be an object" }); return;
  }
  try {
    await prepareBulkUpdate(req.tenantDb!, updates as Record<string, unknown>);
  } catch (e) {
    if (e instanceof BulkUpdateRejectedError) { bulkUpdateRejection(res, e); return; }
    throw e;
  }
  if (!confirmed(req, res, ids)) return;
  await queueJob(req, res, "update", ids, { updates });
});

// ---------------------------------------------------------------------------
// b2. POST /api/documents/bulk/binder-add  — async (202 + job id)
//
// Files the selection into a binder through the binder service's own
// per-document add (canRead inside). The synchronous
// POST /api/document-binders/:id/documents stays for small direct calls.
// ---------------------------------------------------------------------------
router.post("/bulk/binder-add", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const binderId = Number(body.binder_id);
  if (!Number.isInteger(binderId) || binderId <= 0) {
    res.status(400).json({ error: "binder_id is required" }); return;
  }
  const binder = await req.tenantDb!.get<{ id: number }>("SELECT id FROM document_binders WHERE id = ?", [binderId]);
  // A binder hidden from the caller (migration 112) answers exactly like a missing one.
  if (!binder || await binderHiddenFrom(req.tenantDb!, await resolveBinderAccess(req.tenantDb!, req.session.userId!), binderId)) {
    res.status(404).json({ error: "binder_not_found" }); return;
  }
  await queueJob(req, res, "binder_add", ids, { binder_id: binderId });
});

// ---------------------------------------------------------------------------
// b3. POST /api/documents/bulk/legal-hold  — async (202 + job id), tenant admin
//
// { document_ids, hold_id, mode: "add" | "remove", cascade?: boolean,
//   reason?, password? }
// Adding goes through the admin screen's own addHoldItems + cascade (the
// result reports how many related documents the cascade added); removing
// deletes the legal_hold_items rows — and releases the documents each one
// cascaded onto the hold (M6) — auditing each. Removing needs a reason and
// the caller's password (verifyHoldRemoval, as on the admin screen); the
// password is checked here and never reaches the job. Same admin gate as
// /api/admin/legal-holds.
// ---------------------------------------------------------------------------
router.post("/bulk/legal-hold", requireUser, requireTenantAdmin, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const holdId = Number(body.hold_id);
  if (!Number.isInteger(holdId) || holdId <= 0) { res.status(400).json({ error: "hold_id is required" }); return; }
  const mode = body.mode === "remove" ? "remove" : body.mode === "add" || body.mode === undefined ? "add" : null;
  if (!mode) { res.status(400).json({ error: "mode must be 'add' or 'remove'" }); return; }
  const hold = await getLegalHold(rawDb, req.tenantId!, holdId);
  if (!hold) { res.status(404).json({ error: "hold_not_found" }); return; }
  if (mode === "add" && hold.status !== "active") {
    res.status(409).json({ error: "hold_not_active", message: "Documents can only be added to an active legal hold." }); return;
  }
  if (!confirmed(req, res, ids)) return;
  if (mode === "remove") {
    const auth = await verifyHoldRemoval(req, res, holdId);
    if (!auth) return;
    await queueJob(req, res, "legal_hold", ids, { hold_id: holdId, mode, reason: auth.reason }, { reauthenticated: true });
    return;
  }
  await queueJob(req, res, "legal_hold", ids, { hold_id: holdId, mode, cascade: body.cascade !== false });
});

// ---------------------------------------------------------------------------
// b4. POST /api/documents/bulk/reassign  — async (202 + job id)
//
// { document_ids, to_user_id, reason? } — the single-document reassign per
// document (reassignTask, with canReassign and the eligible-assignee check).
// Only the task assignee can be reassigned: this system has no separate
// document owner/coordinator role beyond the creator.
// ---------------------------------------------------------------------------
router.post("/bulk/reassign", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const toUserId = Number(body.to_user_id);
  if (!Number.isInteger(toUserId) || toUserId <= 0) { res.status(400).json({ error: "to_user_id is required" }); return; }
  if (!(await canReassign(req.tenantDb!, req.session.userId!))) {
    res.status(403).json({ error: "not_authorized_to_reassign" }); return;
  }
  if (!confirmed(req, res, ids)) return;
  await queueJob(req, res, "reassign", ids, {
    to_user_id: toUserId,
    reason: typeof body.reason === "string" ? body.reason : undefined,
  });
});

/** POST /api/documents/bulk/reassign-options — shared stage + eligible assignees. */
router.post("/bulk/reassign-options", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  res.json(await reassignOptions(rawDb, req.tenantId!, req.session.userId!, ids));
});

// ---------------------------------------------------------------------------
// Bulk jobs — status / results (owner only)
// ---------------------------------------------------------------------------
router.get("/bulk/jobs", requireUser, async (req: Request, res: Response) => {
  const rows = await listBulkJobs(rawDb, req.tenantId!, req.session.userId!, Number(req.query.limit) || 20);
  res.json({ jobs: rows.map((r) => ({ ...r, action_label: BULK_ACTION_LABELS[r.action] ?? r.action })) });
});

router.get("/bulk/jobs/:jobId", requireUser, async (req: Request, res: Response) => {
  const jobId = Number(req.params.jobId);
  if (!Number.isInteger(jobId) || jobId <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  const job = await getBulkJob(rawDb, req.tenantId!, jobId);
  // Another user's job answers exactly like one that does not exist: its
  // results name documents and reasons that are the owner's business.
  if (!job || job.user_id !== req.session.userId) { res.status(404).json({ error: "not_found" }); return; }
  res.json(bulkJobResponse(job, req.query.results !== "0"));
});

// ---------------------------------------------------------------------------
// Selection helpers (read-only)
// ---------------------------------------------------------------------------

/**
 * POST /api/documents/bulk/resolve-selection — "select all N matching".
 * Body: { mode: "filters", binder_id?, q?, status?[], content_type?[],
 *         brand_id?[], therapy_id?[], country?[] }  — the list's own filters
 *   or  { mode: "ids", candidate_ids: [...] } — the client-side filtered list.
 * Returns up to 1,000 readable ids plus the total that match.
 */
router.post("/bulk/resolve-selection", requireUser, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const mode = body.mode === "ids" ? "ids" : "filters";
  const candidates = mode === "ids" ? parseDocumentIds(body.candidate_ids) : [];
  if (mode === "ids" && candidates.length > MAX_SELECTION_CANDIDATES) {
    res.status(400).json({ error: "too_many_candidates", message: `At most ${MAX_SELECTION_CANDIDATES} candidate ids.` });
    return;
  }
  // The SAME parser GET /api/documents uses, so the selection is exactly the
  // list the user is looking at — search, facets, sidebar filters, binder and
  // sort order.
  const { page: _page, pageSize: _pageSize, ...filters } = parseDocumentListFilters(body);
  const result = await resolveSelection(rawDb, req.tenantId!, req.session.userId!, {
    ...filters,
    mode,
    candidateIds: candidates,
  });
  res.json(result);
});

/**
 * POST /api/documents/bulk/calculate-permissions — Veeva's "Calculate
 * Permissions" step. Body: { action, document_ids }.
 */
router.post("/bulk/calculate-permissions", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  const action = String((req.body ?? {}).action ?? "") as PermissionAction;
  if (!PERMISSION_ACTIONS.includes(action)) {
    res.status(400).json({ error: "invalid_action", allowed: PERMISSION_ACTIONS }); return;
  }
  // M5: confirm_threshold tells the wizard when Finish needs the typed
  // confirmation (null for actions that never need one).
  res.json({
    ...(await calculatePermissions(rawDb, req.tenantId!, req.session.userId!, action, ids)),
    confirm_threshold: DESTRUCTIVE_PERMISSION_ACTIONS.includes(action) ? BULK_CONFIRM_THRESHOLD : null,
  });
});

/** POST /api/documents/bulk/transition-options — shared stage + valid targets. */
router.post("/bulk/transition-options", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  res.json(await transitionOptions(rawDb, req.tenantId!, req.session.userId!, ids));
});

/** POST /api/documents/bulk/editable-fields — fields common to the selection. */
router.post("/bulk/editable-fields", requireUser, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  res.json(await editableFields(rawDb, req.tenantId!, req.session.userId!, ids));
});

// ---------------------------------------------------------------------------
// c. POST /api/documents/bulk/export
//
// Reuses the DAM build's export_jobs table and runner rather than creating a
// parallel mechanism; the routes are mirrored under /api/documents/bulk/export
// so the documents module owns its own polling surface (and its own
// document-level read check) instead of borrowing /api/dam/export/*, which is
// asset-scoped and enforces asset rights that do not apply here.
// ---------------------------------------------------------------------------
function jobResponse(job: ExportJobRow): Record<string, unknown> {
  return {
    job_id: job.id,
    export_type: job.export_type,
    status: job.status,
    total_items: job.total_items,
    processed_items: job.processed_items,
    output_file_name: job.output_file_name,
    output_file_size: job.output_file_size,
    mime_type: job.mime_type,
    note: job.note,
    error_message: job.error_message,
    created_at: job.created_at,
    completed_at: job.completed_at,
    expires_at: job.expires_at,
    download_url: job.status === "complete" ? `/api/documents/bulk/export/${job.id}/download` : null,
  };
}

function jobIdOf(req: Request): number | null {
  const id = Number(req.params.jobId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.post("/bulk/export", requireUser, async (req: Request, res: Response) => {
  // Streamed to disk (services/documentExport.ts), so the export takes the
  // full bulk-action ceiling; its own byte/artifact caps apply inside.
  const ids = readIds(req, res); if (!ids) return;
  const body = (req.body ?? {}) as Record<string, unknown>;

  // Export options (Veeva "Document Export"). `artifacts` is optional: without
  // it the historic include_assets / include_metadata_csv / rendition switches
  // apply unchanged.
  let artifacts: Record<string, boolean> | undefined;
  if (body.artifacts !== undefined) {
    if (typeof body.artifacts !== "object" || body.artifacts === null || Array.isArray(body.artifacts)) {
      res.status(400).json({ error: "artifacts must be an object" }); return;
    }
    const a = body.artifacts as Record<string, unknown>;
    artifacts = Object.fromEntries(
      ["viewable", "source", "metadata_csv", "audit_csv", "audit_pdf", "audit_combined"].map((k) => [k, a[k] === true]),
    );
    if (!artifacts.viewable && !artifacts.source && !artifacts.metadata_csv && !artifacts.audit_csv && !artifacts.audit_pdf) {
      res.status(400).json({ error: "no_artifacts", message: "Choose at least one thing to export." }); return;
    }
  }
  const naming = body.naming === undefined ? "document_number" : String(body.naming);
  if (!(EXPORT_NAMING_FIELDS as readonly string[]).includes(naming)) {
    res.status(400).json({ error: "invalid_naming", allowed: EXPORT_NAMING_FIELDS }); return;
  }
  const versions = body.versions === "all" ? "all" : "latest";
  // Binder exports (migration 109): which versions' files — follow each
  // member's binding (default), every approved version, or every version.
  if (body.binder_versions !== undefined && !(BINDER_VERSION_SELECTIONS as readonly string[]).includes(String(body.binder_versions))) {
    res.status(400).json({ error: "invalid_binder_versions", allowed: BINDER_VERSION_SELECTIONS }); return;
  }
  const exportBinderId = Number(body.binder_id);
  let binderId: number | null = null;
  if (body.binder_id !== undefined && body.binder_id !== null) {
    if (!Number.isInteger(exportBinderId) || exportBinderId <= 0) { res.status(400).json({ error: "invalid_binder_id" }); return; }
    const binder = await req.tenantDb!.get<{ id: number }>("SELECT id FROM document_binders WHERE id = ?", [exportBinderId]);
    if (!binder || await binderHiddenFrom(req.tenantDb!, await resolveBinderAccess(req.tenantDb!, req.session.userId!), exportBinderId)) {
      res.status(404).json({ error: "binder_not_found" }); return;
    }
    binderId = exportBinderId;
  }

  // Read authorisation happens here, not in the bundler: documents the caller
  // cannot see never reach the job's parameter list.
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  const allowed: number[] = [];
  const forbidden: number[] = [];
  for (const id of ids) {
    const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
    if (!doc || !(await canRead(req.tenantDb!, effectiveRoleIds, doc, userId))) {
      forbidden.push(id);
      continue;
    }
    allowed.push(id);
  }
  if (allowed.length === 0) {
    res.status(403).json({ error: "forbidden", message: "None of these documents are readable by you." });
    return;
  }

  const jobId = await createExportJob(rawDb, req.tenantId!, {
    exportType: "document_zip",
    parameters: {
      document_ids: allowed,
      include_assets: body.include_assets !== false,
      include_metadata_csv: body.include_metadata_csv !== false,
      // Cart download (Veeva): viewable renditions (default) or source files.
      rendition: body.rendition === "source" ? "source" : "viewable",
      ...(artifacts ? { artifacts } : {}),
      versions,
      naming,
      ...(binderId ? {
        binder_id: binderId,
        mirror_folders: body.mirror_folders !== false,
        binder_versions: typeof body.binder_versions === "string" ? body.binder_versions : (versions === "all" ? "all_major_minor" : "follow_binding"),
      } : {}),
    },
    totalItems: allowed.length,
    requestedBy: userId,
  });
  startExportJob(rawDb, req.tenantId!, jobId, "document_zip");

  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.bulk_export",
    module: "documents",
    targetType: "export_job",
    targetId: jobId,
    tenantId: req.tenantId ?? null,
    after: { requested: ids.length, queued: allowed.length, skipped_forbidden: forbidden.length },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api",
  });

  res.status(202).json({
    job_id: jobId,
    status: "processing",
    total_items: allowed.length,
    skipped_forbidden: forbidden,
  });
});

router.get("/bulk/export/:jobId/status", requireUser, async (req: Request, res: Response) => {
  const jobId = jobIdOf(req);
  if (!jobId) { res.status(400).json({ error: "invalid_id" }); return; }
  const job = await getExportJob(rawDb, req.tenantId!, jobId);
  if (!job || job.export_type !== "document_zip") { res.status(404).json({ error: "not_found" }); return; }
  if (job.requested_by !== req.session.userId!
      && !(await isExportAdmin(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  res.json(jobResponse(job));
});

router.get("/bulk/export/:jobId/download", requireUser, async (req: Request, res: Response) => {
  const jobId = jobIdOf(req);
  if (!jobId) { res.status(400).json({ error: "invalid_id" }); return; }
  const job = await getExportJob(rawDb, req.tenantId!, jobId);
  // An expired job has already been swept away (row and file), so it reads as
  // not_found — which is also what a caller guessing ids gets.
  if (!job || job.export_type !== "document_zip") { res.status(404).json({ error: "not_found" }); return; }
  if (job.expires_at != null && new Date(job.expires_at).getTime() <= Date.now()) {
    res.status(404).json({ error: "expired", message: "This export has expired." });
    return;
  }
  if (job.requested_by !== req.session.userId!
      && !(await isExportAdmin(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (job.status !== "complete") {
    res.status(409).json({ error: "not_ready", status: job.status, message: job.error_message });
    return;
  }

  // Streamed from storage — the archive is never loaded whole into memory.
  let opened: { stream: NodeJS.ReadableStream; size: number | null };
  try {
    opened = await openExportOutputStream(rawDb, req.tenantId!, job);
  } catch (err) {
    req.log?.error({ jobId, err: (err as Error).message }, "documents: export output read failed");
    res.status(404).json({ error: "file_missing" });
    return;
  }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "document.bulk_export.download",
    module: "documents",
    targetType: "export_job",
    targetId: job.id,
    tenantId: req.tenantId ?? null,
    after: { file_name: job.output_file_name, bytes: opened.size },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api",
  });

  res.setHeader("Content-Type", job.mime_type ?? "application/zip");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${encodeURIComponent(job.output_file_name ?? `documents-export-${job.id}.zip`)}"`,
  );
  res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
  if (opened.size != null) res.setHeader("Content-Length", String(opened.size));
  opened.stream.on("error", (err) => {
    req.log?.error({ jobId, err: (err as Error).message }, "documents: export stream failed");
    if (!res.headersSent) res.status(500).json({ error: "stream_failed" });
    else res.destroy();
  });
  opened.stream.pipe(res);
});

// ---------------------------------------------------------------------------
// d. POST /api/documents/bulk/archive  — async (202 + job id)
//
// Tenant-admin only, mirroring PATCH /api/documents/:id/disable-status — the
// single-document form of exactly this action (re-checked per document by the
// job runner).
// ---------------------------------------------------------------------------
router.post("/bulk/archive", requireUser, requireTenantAdmin, async (req: Request, res: Response) => {
  const ids = readIds(req, res); if (!ids) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!confirmed(req, res, ids)) return;
  await queueJob(req, res, "archive", ids, { archive: body.archive !== false });
});

// ---------------------------------------------------------------------------
// e. POST /api/documents/bulk/upload — batch-create documents from a CSV
//    manifest plus a ZIP of the files. Async (202 + job id) since M1.
//
// multipart/form-data with two file fields:
//   `manifest` — the CSV manifest (title, object_type, document_type, filename,
//                and optionally lifecycle_id, division, priority, plus the
//                metadata columns brand, molecule, therapy_area, country,
//                indication, language and field:<slug> — see
//                services/documentBulkUpload.ts METADATA_COLUMN_FIELD_TYPES)
//   `archive`  — a ZIP whose entries the manifest's `filename` column names
// and one optional text field:
//   `on_duplicate` — `skip` (default) or `create`. A row whose title (trimmed,
//                case-insensitive) AND file (SHA-256) match a non-archived
//                document already in the tenant — or an earlier row of the same
//                manifest — is skipped and reported as `skipped_duplicate`
//                naming the existing document(s); `create` creates it anyway
//                (recorded on the job and in the audit trail).
//
// The names are the two nouns the feature is actually about; `file` (what the
// single-asset upload uses) would be ambiguous with two files in play.
//
// Unlike the other bulk endpoints this one is NOT admin-gated: it creates
// documents, and creating a document is an ordinary authoring action that
// POST /api/documents already gates by role. The job runs that same gate
// ladder per row, so bulk authoring grants nothing single authoring would not.
//
// WHY ASYNC (M1). A 500-row upload used to run inside this one request, with
// both files held in memory: a proxy timeout made the user retry, and the
// retry created every document a second time. Now the request streams both
// files to a per-job scratch directory on DISK (never memory, never the
// database), runs only the cheap checks — both files present, sizes, the
// manifest parses within the row cap, the ZIP's central directory is readable
// and within the entry/size limits — records a bulk job and answers 202. The
// rows are processed by the "upload" bulk-job executor; progress and per-row
// outcomes are read from GET /bulk/jobs/:id like every other bulk action, and
// the scratch directory is removed when the job ends (or at boot, for a job a
// restart interrupted).
//
// The multer limit is deliberately the compressed-archive ceiling; the much
// more important UNCOMPRESSED ceiling is enforced from the ZIP's directory
// before anything is decompressed, and again while each entry is extracted.
// ---------------------------------------------------------------------------
const MAX_ARCHIVE_UPLOAD_BYTES = 200 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

// The genuine asset-attach core (routes/assets.ts), with its explicit context —
// the job runs after this request has ended, so it cannot close over `req`.
registerBulkUploadExecutor(attachAssetToDocument);

type BulkUploadRequest = Request & {
  files?: Record<string, Express.Multer.File[]>;
  bulkUploadDir?: string;
  /** Set once a job owns the scratch directory; until then the request does. */
  bulkUploadHandedOff?: boolean;
};

const bulkUploadFields = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => cb(null, (req as BulkUploadRequest).bulkUploadDir!),
    // Fixed names: nothing the client sends becomes part of a path.
    filename: (_req, file, cb) => cb(
      null, file.fieldname === "manifest" ? BULK_UPLOAD_MANIFEST_FILE : BULK_UPLOAD_ARCHIVE_FILE,
    ),
  }),
  limits: { fileSize: MAX_ARCHIVE_UPLOAD_BYTES, files: 2, fields: 5 },
}).fields([
  { name: "manifest", maxCount: 1 },
  { name: "archive", maxCount: 1 },
]);

async function handleBulkUpload(req: BulkUploadRequest, res: Response): Promise<void> {
  const files = req.files ?? {};
  const manifest = files.manifest?.[0];
  const archive = files.archive?.[0];
  if (!manifest) { res.status(400).json({ error: "manifest_required", message: "A CSV manifest file is required." }); return; }
  if (!archive) { res.status(400).json({ error: "archive_required", message: "A ZIP archive file is required." }); return; }
  if (manifest.size > MAX_MANIFEST_BYTES) {
    res.status(400).json({ error: "manifest_too_large" }); return;
  }
  const onDuplicate = parseOnDuplicate((req.body as Record<string, unknown> | undefined)?.on_duplicate);
  if (!onDuplicate) {
    res.status(400).json({ error: "invalid_on_duplicate", message: "on_duplicate must be \"skip\" or \"create\"." });
    return;
  }

  const userId = req.session.userId!;
  try {
    // CMS-132 up front, so a view-only caller gets the same immediate 403 the
    // synchronous endpoint gave (the job re-checks it).
    if (await isViewOnlyRole(req.tenantDb!, await getUserRoleIds(req.tenantDb!, userId))) {
      throw new BulkUploadRejectedError("view_only_role", "Your role cannot create documents.", 403);
    }
    const rows = parseManifest(await fs.promises.readFile(manifest.path, "utf8"));
    if (rows.length === 0) {
      throw new BulkUploadRejectedError("empty_manifest", "The manifest has a header row but no documents.");
    }
    // Central directory only — nothing is decompressed here.
    (await openArchive(archive.path)).close();

    const names = {
      manifest_name: manifest.originalname.slice(0, 255),
      archive_name: archive.originalname.slice(0, 255),
    };
    const jobId = await createBulkJob(rawDb, req.tenantId!, userId, {
      action: "upload",
      documentIds: [],
      total: rows.length,
      params: { on_duplicate: onDuplicate, rows: rows.length, ...names },
      auditDetails: { on_duplicate: onDuplicate, rows: rows.length, ...names },
      tempDir: req.bulkUploadDir!,
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    req.bulkUploadHandedOff = true;
    startBulkJob(rawDb, req.tenantId!, jobId);
    res.status(202).json({
      job_id: jobId,
      status: "queued",
      total: rows.length,
      on_duplicate: onDuplicate,
      status_url: `/api/documents/bulk/jobs/${jobId}`,
    });
  } catch (e) {
    if (e instanceof BulkUploadRejectedError || e instanceof BulkJobRejectedError) {
      res.status(e.status).json({ error: e.code, message: e.message });
      return;
    }
    req.log?.error({ err: (e as Error).message }, "bulk upload failed");
    res.status(500).json({ error: "bulk_upload_failed" });
  }
}

// ---------------------------------------------------------------------------
// M2 — GET /api/documents/bulk/upload/template?object_type_id=N
//      GET /api/documents/bulk/upload/valid-values?object_type_id=N
//
// The manifest template for one content type (header with required columns
// marked `*`, its fields' columns, one example row of real values; CSV,
// formula-neutralised) and the accepted values of every column (JSON, shown by
// the Bulk Upload dialog). Both read through the caller's tenant and refuse a
// content type outside the caller's content-type scope with the same 404 as
// one that does not exist. Read-only, so not admin-gated — any author may build
// a manifest; the upload itself still runs the full per-row gate ladder.
// ---------------------------------------------------------------------------
function parseObjectTypeId(req: Request, res: Response): number | null {
  const raw = String(req.query.object_type_id ?? "").trim();
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    res.status(400).json({ error: "object_type_id_required", message: "object_type_id must be a content type id." });
    return null;
  }
  return Number(raw);
}

router.get("/bulk/upload/template", requireUser, async (req: Request, res: Response) => {
  const objectTypeId = parseObjectTypeId(req, res);
  if (objectTypeId === null) return;
  try {
    const { csv, fileName } = await buildUploadTemplate(req.tenantDb!, req.session.userId!, objectTypeId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(csv);
  } catch (e) {
    if (e instanceof TemplateNotFoundError) { res.status(404).json({ error: "object_type_not_found", message: e.message }); return; }
    throw e;
  }
});

router.get("/bulk/upload/valid-values", requireUser, async (req: Request, res: Response) => {
  const objectTypeId = parseObjectTypeId(req, res);
  if (objectTypeId === null) return;
  try {
    res.json(await uploadValidValues(req.tenantDb!, req.session.userId!, objectTypeId));
  } catch (e) {
    if (e instanceof TemplateNotFoundError) { res.status(404).json({ error: "object_type_not_found", message: e.message }); return; }
    throw e;
  }
});

router.post(
  "/bulk/upload",
  requireUser,
  (req, res, next) => {
    const r = req as BulkUploadRequest;
    createJobTempDir("upload-").then((dir) => {
      r.bulkUploadDir = dir;
      // Until a job takes ownership, the request owns the directory: any
      // rejection (or a dropped connection) removes it.
      res.on("close", () => { if (!r.bulkUploadHandedOff) void removeJobTempDir(dir); });
      next();
    }, next);
  },
  (req, res, next) => {
    bulkUploadFields(req, res, (err?: unknown) => {
      // Multer aborts the stream the moment a limit is crossed and removes the
      // partial file. Both of its limit errors get a clear answer rather than
      // falling through to the generic 500 handler.
      const code = (err as { code?: string } | undefined)?.code;
      if (code === "LIMIT_FILE_SIZE") {
        res.status(413).json({
          error: "archive_too_large",
          message: `The archive must be at most ${Math.floor(MAX_ARCHIVE_UPLOAD_BYTES / (1024 * 1024))} MB compressed `
            + `and ${Math.floor(MAX_BULK_UPLOAD_UNCOMPRESSED_BYTES / (1024 * 1024))} MB uncompressed, `
            + `covering at most ${MAX_BULK_UPLOAD_ROWS} documents.`,
        });
        return;
      }
      if (code === "LIMIT_UNEXPECTED_FILE" || code === "LIMIT_FILE_COUNT") {
        res.status(400).json({
          error: "unexpected_file",
          message: "Send exactly two files: `manifest` (CSV) and `archive` (ZIP).",
        });
        return;
      }
      next(err);
    });
  },
  (req, res, next) => { handleBulkUpload(req as BulkUploadRequest, res).catch(next); },
);

export default router;
