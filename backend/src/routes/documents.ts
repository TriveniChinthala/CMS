import { csvCell } from "../lib/csvSafe.js";
import { contentTypeOfMaterial } from "../services/documentContentType.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb, withTransaction } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "../services/audit.js";
import { verifySessionPassword } from "../services/passwordVerification.js";
import { requireUser } from "../middleware/auth.js";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin.js";
import { RelationalReferenceValidationError } from "../services/relationalReferenceData.js";
import { RequiredFieldsMissingError } from "../services/requiredFields.js";
import { watermarkDocumentAssets } from "../services/assetWatermarkRunner.js";
import { embedApprovalMetadata } from "../services/embeddedPdfMetadata.js";
import {
  getHolidaysForCalendar,
  computeWorkingDaysRemaining,
  findCalendarIdForDocument,
} from "../services/expiry.js";
import {
  createDocument,
  updateDocumentData,
  performTransition,
  explainTransitionConditions,
  listAvailableTransitions,
  canRead,
  canReadNormal,
  getContentTypeScopeForUser,
  isTenantAdmin,
  isViewOnlyRole,
  canEdit,
  canAnnotateDocument,
  canModifyDocumentClaims,
  canAnchorClaimsOnDocument,
  canTransition,
  isDocumentLocked,
  isDocumentWithdrawn,
  getUserRoleIds,
  TransitionConflictError,
  TransitionForbiddenError,
  TransitionValidationError,
  LegalHoldError,
  listTransitionCandidates,
  suggestTransitionAssignee,
  scopedRoleRecipients,
  lastStageWorker,
  restartApprovalWorkflow,
  AssigneeRequiredError,
  InvalidAssigneeError,
  type StageRow,
  type DocumentRow,
  type DocumentVersionRow,
} from "../services/document.js";
import {
  publishingIndicator,
  publishingStateForDocuments,
  type DocumentPublishingState,
} from "../services/publishing/publication-records.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
// CMS-68 — SQL form of the read policy, used by the paginated list (via
// services/documentSearch.ts). Kept in step with canRead by
// tests/documentVisibility.test.ts.
import { resolveVisibility } from "../services/documentVisibility.js";
import {
  listCandidateDocumentIds,
  listDocumentPage,
  parseDocumentListFilters,
  type DocumentFacets,
} from "../services/documentSearch.js";
import { logSearchQuery } from "../services/searchAnalytics.js";
import { getDesignerContext, externalDesignerCanAccess } from "../services/designer.js";
// Roadmap #80 — SCORM 1.2 export for LMS training content.
import { buildScormPackage, SCORM_VERSION } from "../services/scormExport.js";
import { onDocumentEvent } from "../services/analytics/document-hooks.js";
import { maybeRunAutoPrecheck } from "../services/ai/precheck-trigger.js";
import { refreshReviewSummarySafely } from "../services/ai/review-summary.js";
import { logActivity } from "../services/analytics/activity-logger.js";
import {
  getStoredRiskScore,
  recomputeAndStoreRiskScore,
} from "../services/analytics/risk-scorer.js";
import {
  predictSLAOutcome,
  storePrediction,
  getLatestPrediction,
} from "../services/analytics/sla-predictor.js";
import {
  findReusableContent,
  getStoredSuggestions,
  acceptSuggestion,
  dismissSuggestion,
  ReuseSuggestionError,
} from "../services/analytics/content-reuse-engine.js";
// Roadmap #21 — Document Copy with Reason. The reasoning for reusing
// content_reuse_metrics (and for leaving parent_document_id alone) lives in
// that module's header.
import {
  copyDocumentWithReason,
  listCopiesOf,
  DocumentCopyError,
  type CopyReason,
  type CopyDocumentResult,
} from "../services/documentCopy.js";
import { setDocumentPiLink, PiLinkError } from "../services/piPropagation.js";
import { FairBalanceViolationError } from "../services/fairBalance.js";
// Roadmap #29 — AI claims harvesting.
import {
  AiUnavailableError,
  HarvestAcceptError,
  acceptHarvestedClaim,
  harvestClaimsFromDocument,
} from "../services/ai/claims-harvest.js";
import { MAX_HARVEST_BATCH, createHarvestBatch, parseBatchItems } from "../services/ai/claims-harvest-batch.js";
import { getActiveFeatureBinding } from "../services/agentStudio/bindings.js";
import {
  ClaimLibraryValidationError,
  hasClaimsLibraryWriteRole,
} from "../services/claimLibrary.js";
import {
  ISI_CONTENT_SUBTYPE,
  IsiPiLinkageError,
  IsiLinkValidationError,
  addIsiLink,
  listIsiLinks,
  removeIsiLink,
} from "../services/isiPiLinkage.js";
import { PreTransitionValidationError } from "../services/document.js"; // Step 21
import { mlrGateUnchecked } from "../services/mlrChecklist.js"; // CMS-289
import {
  sendNotification,
  userById,
  dedupeRecipientIds,
  buildDocumentUrl,
  resolveStageTransitionNotice,
  usersInRole,
  NotificationContext,
  EventType,
} from "../services/notifications.js";
// Roadmap #26: the PDF-text extraction and claim-matching orchestration this
// file used to carry inline now lives in services/claimSuggestions.ts, shared
// between the anchor-suggestion scan and the claim-link suggestions. The
// matching engine itself is still services/claimScan.ts, reached through that
// service — there is deliberately only one of each.
import {
  AUTO_ACCEPT_MIN_CONFIDENCE,
  ClaimSuggestionError,
  acceptClaimSuggestion,
  dismissClaimSuggestion,
  listStoredClaimSuggestions,
  reopenSuggestionOnUnlink,
  scanAndSuggest,
  scanDocumentForClaimMatches,
} from "../services/claimSuggestions.js";
import { listDocumentAuditTrail } from "../services/documentAuditTrail.js";
import { isUnderLegalHold, activeHoldForItem, legalHoldMessage } from "../services/dam/legal-hold.js";
import { getParallelReviewStatus } from "../services/parallelReview.js";
import {
  PRIORITIES,
  isPriority,
  reassignTask,
  canReassign,
  TaskAssignmentError,
} from "../services/taskPriority.js";
import {
  performEmergencyBypass,
  BypassValidationError,
  MIN_BYPASS_REASON_LENGTH,
} from "../services/emergencyBypass.js";
import {
  requestAmendment,
  completeAmendment,
  cancelAmendment,
  listAmendments,
  listRoutingRules,
  getOpenAmendment,
  AmendmentValidationError,
  AmendmentLegalHoldError,
} from "../services/amendment.js";
import { listAiAuditForDocument } from "../services/ai/audit-trail.js";
import { discardPendingUpload } from "../services/abandonedUploads.js";
import { canonicalCountryCode, countryCodeVariants } from "../lib/countryCodes.js";
import {
  CLASSIFICATIONS,
  isValidClassification,
  suggestClassification,
} from "../services/retention.js";

const router: IRouter = Router();
router.use(requireUser);

// ---------------------------------------------------------------------------
// Legal hold — write gate.
//
// A held document is FROZEN: no transitions (see performTransition, which
// enforces this first of all), no metadata edits, no asset changes, no claim
// changes, no restart, no distribution. READ surfaces are deliberately NOT
// gated — preservation means "do not alter", not "do not look at", and an
// investigator has to be able to read what is being preserved. Collaboration
// that records opinions without changing document state (comments,
// annotations) is likewise left open.
//
// Returns true when it has already answered 423, so callers read as:
//   if (await blockedByLegalHold(req, res, id)) return;
// ---------------------------------------------------------------------------
async function blockedByLegalHold(req: Request, res: Response, documentId: number): Promise<boolean> {
  if (!(await isUnderLegalHold(rawDb, req.tenantId!, "document", documentId))) return false;
  const hold = await activeHoldForItem(rawDb, req.tenantId!, "document", documentId);
  const name = hold?.name ?? "(unknown)";
  const reason = hold?.reason ?? "(not recorded)";
  res.status(423).json({
    error: "legal_hold",
    message: legalHoldMessage({ name, reason }),
    hold: { id: hold?.id ?? null, name, reason, placed_at: hold?.placed_at ?? null },
  });
  return true;
}

/** Blocker 5 — the 400 body for a create/edit refused for required metadata. */
function sendRequiredFieldsMissing(res: Response, e: RequiredFieldsMissingError): void {
  res.status(400).json({
    error: e.code,
    message: e.message,
    missing_fields: e.missing.map((f) => ({ slug: f.slug, name: f.name })),
  });
}

// ---------------------------------------------------------------------------
// POST /api/documents — create
// ---------------------------------------------------------------------------
router.post("/upload-batches", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const tdb = req.tenantDb!;
  if (await isViewOnlyRole(tdb, await getUserRoleIds(tdb, userId))) {
    res.status(403).json({ error: "view_only_role" }); return;
  }
  const batch = await tdb.run("INSERT INTO document_upload_batches (created_by) VALUES (?)", [userId]);
  res.status(201).json({ upload_batch_id: batch.lastInsertRowid });
});

router.post("/", async (req: Request, res: Response) => {
  // CMS-132: view-only roles (e.g. Stakeholder) can browse but never author.
  const creatorRoleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (await isViewOnlyRole(req.tenantDb!, creatorRoleIds)) {
    res.status(403).json({ error: "view_only_role" }); return;
  }

  const { object_type_id, title, data = {}, document_type_id, lifecycle_id, division_id, method_ids, priority, pending_upload } = req.body ?? {};
  let batchId: number | undefined;
  if (req.body?.upload_batch_id !== undefined) {
    const supplied = req.body.upload_batch_id;
    if (typeof supplied !== "number" || !Number.isSafeInteger(supplied) || supplied < 1 || pending_upload !== true) {
      res.status(400).json({ error: "invalid_upload_batch" }); return;
    }
    const batch = await req.tenantDb!.get(
      "SELECT id FROM document_upload_batches WHERE id = ? AND created_by = ?",
      [supplied, req.session.userId!],
    );
    if (!batch) { res.status(404).json({ error: "upload_batch_not_found" }); return; }
    batchId = supplied;
  }
  if (typeof object_type_id !== "number" || !Number.isFinite(object_type_id)) {
    res.status(400).json({ error: "object_type_id is required" }); return;
  }
  if (lifecycle_id !== undefined && (typeof lifecycle_id !== "number" || !Number.isFinite(lifecycle_id))) {
    res.status(400).json({ error: "lifecycle_id must be a number" }); return;
  }
  if (typeof title !== "string" || !title.trim()) {
    res.status(400).json({ error: "title is required" }); return;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    res.status(400).json({ error: "data must be an object" }); return;
  }
  // Migration 051 — task priority. Optional; the column defaults to 'medium'.
  if (priority !== undefined && !isPriority(priority)) {
    res.status(400).json({ error: `priority must be one of: ${PRIORITIES.join(", ")}` }); return;
  }
  // Step 27: document_type_id is required. Validates that the picked id is an
  // active row in this tenant's content_taxonomy.
  if (typeof document_type_id !== "number" || !Number.isFinite(document_type_id)) {
    res.status(400).json({ error: "document_type_id is required" }); return;
  }
  const ct = await req.tenantDb!.get<{ id: number; is_active: number; content_type_flag: string | null }>(
    "SELECT id, is_active, content_type_flag FROM content_taxonomy WHERE id = ?",
    [document_type_id],
  );
  if (!ct) {
    res.status(400).json({ error: "document_type_id is invalid" }); return;
  }
  if (ct.is_active !== 1) {
    res.status(400).json({ error: "document_type_id is inactive" }); return;
  }
  // CMS-73 — the OBJECT type carries the content-type nature, and the document
  // takes it from there, so a promotional-only user cannot start a document on
  // the "Non-Promotional Material" object type (the non-promotional medical
  // approval lifecycle). A NULL flag means the object type is unclassified: promotional.
  const objectType = await req.tenantDb!.get<{ content_type_flag: string | null }>(
    "SELECT content_type_flag FROM object_types WHERE id = ?",
    [object_type_id],
  );
  if (!objectType) {
    res.status(400).json({ error: "object_type_id is invalid" }); return;
  }
  const objectFlag = objectType.content_type_flag;
  // The content type is the one of the material type the author picked. The document type never changes it.
  const creatorScope = await getContentTypeScopeForUser(req.tenantDb!, req.session.userId!);
  const derived_content_type = contentTypeOfMaterial(objectFlag, creatorScope);

  // CMS-210: the Content Type (object_type_id) carries an explicit,
  // admin-configured list of Document Types it may be paired with — checked
  // instead of the old promotional/non_promotional flag match, which let any
  // unclassified Content Type through unrestricted.
  const linked = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM object_type_document_types WHERE object_type_id = ? AND document_type_id = ?",
    [object_type_id, document_type_id],
  );
  if (!linked) {
    res.status(400).json({
      error: "document_type_not_allowed_for_content_type",
      detail: "This document type is not configured for the selected content type.",
    });
    return;
  }

  // Content-type access: refuse to create a document the author would not then
  // be permitted to read.
  if (creatorScope !== null) {
    if (!creatorScope.includes(derived_content_type)) {
      res.status(403).json({ error: "content_type_not_permitted" });
      return;
    }
  }

  try {
    const result = await createDocument(rawDb, req.tenantId!, req.session.userId!, {
      objectTypeId: object_type_id,
      title: title.trim(),
      data: data as Record<string, unknown>,
      lifecycleId: typeof lifecycle_id === "number" ? lifecycle_id : undefined,
      // Blocker 5: required metadata is enforced here, not only in the wizard.
      enforceRequiredFields: true,
      document_type_id,
      uploadBatchId: batchId,
    });
    await req.tenantDb!.run(
      "UPDATE documents SET document_type_id = ?, content_type = ? WHERE id = ?",
      [document_type_id, derived_content_type, result.documentId],
    );
    if (isPriority(priority)) {
      await req.tenantDb!.run(
        "UPDATE documents SET priority = ? WHERE id = ?", [priority, result.documentId],
      );
    }
    // M12: Upload multiple marks the document as waiting for its file, so a
    // cancelled or failed upload can be discarded (POST /:id/discard) and an
    // abandoned one is cleaned up (services/abandonedUploads.ts). Cleared when
    // the file attaches. Never set for any other create.
    if (pending_upload === true) {
      await req.tenantDb!.run(
        "UPDATE documents SET pending_upload = true WHERE id = ?", [result.documentId],
      );
    }
    if (division_id != null && Number.isFinite(Number(division_id))) {
      const div = await req.tenantDb!.get<{ id: number; status: string }>(
        "SELECT id, status FROM divisions WHERE id = ?", [Number(division_id)],
      );
      if (div && div.status === "active") {
        await req.tenantDb!.run("UPDATE documents SET division_id = ? WHERE id = ?", [div.id, result.documentId]);
      }
    }
    // Method of Delivery — optional array of method ids. Each id validated against tenant table.
    if (Array.isArray(method_ids) && method_ids.length > 0) {
      for (const mid of method_ids) {
        const midNum = Number(mid);
        if (!Number.isFinite(midNum)) continue;
        const m = await req.tenantDb!.get<{ id: number; status: string }>(
          "SELECT id, status FROM methods_of_delivery WHERE id = ?", [midNum],
        );
        if (m && m.status === "active") {
          await req.tenantDb!.run(
            `INSERT INTO document_methods_of_delivery (document_id, method_id)
             VALUES (?, ?) ON CONFLICT (document_id, method_id) DO NOTHING`,
            [result.documentId, m.id],
          );
        }
      }
    }
    const row = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [result.documentId]);
    void writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "document.create",
      tenantId: req.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(result.documentId),
      entityLabel: row ? `${row.document_number} — ${row.title}` : String(result.documentId),
      targetType: "document",
      targetId: result.documentId,
      after: row
        ? {
            document_id: row.id,
            document_number: row.document_number,
            title: row.title,
            stage_id: row.current_stage_id,
            object_type_id: row.object_type_id,
            ...(batchId !== undefined ? { upload_batch_id: batchId } : {}),
          }
        : { document_id: result.documentId },
      fieldChanges: row
        ? [{ field: "document", old: null, new: `${row.document_number} — ${row.title}` }]
        : undefined,
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);
    // Tenant-wide invalidation: new doc may appear in other docs' cross-ref sections.
    invalidateWhereUsedCache(req.tenantId!);
    void onDocumentEvent(rawDb, req.tenantId!, result.documentId, "created");
    void logActivity(rawDb, {
      tenantId: req.tenantId!,
      eventType: "document_created",
      actorUserId: req.session.userId!,
      documentId: result.documentId,
      documentTitle: row ? `${row.document_number} — ${row.title}` : null,
      eventData: { object_type_id: row?.object_type_id ?? null },
    });
    res.status(201).json(row);
  } catch (e) {
    if (e instanceof RequiredFieldsMissingError) { sendRequiredFieldsMissing(res, e); return; }
    if (e instanceof RelationalReferenceValidationError) {
      res.status(400).json({ status: 400, message: e.message, error: e.message });
      return;
    }
    res.status(400).json({ error: (e as Error).message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/discard — tracker M12
//
// The compensating step of Upload multiple: when a file's upload is cancelled
// or fails after its document was created, the page discards that document so
// no empty Draft is left in the queues. Deliberately NOT a general delete:
// only the creator, only within DISCARD_WINDOW_HOURS, only a document created
// by Upload multiple (pending_upload) that is still an unused shell — first
// stage, initial version only, no file, no transition, no binder, no legal
// hold, no comments/claims/etc. (services/abandonedUploads.ts). Audited.
//
// 200 { discarded: true } | 404 not found | 403 not_creator |
// 409 { error: "not_discardable", reason } for every other refusal.
// ---------------------------------------------------------------------------
router.post("/:id/discard", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  const result = await discardPendingUpload(req.tenantId!, id, {
    userId: req.session.userId!,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  if (result.discarded) {
    invalidateWhereUsedCache(req.tenantId!);
    res.json({ discarded: true, document_id: id }); return;
  }
  // Not the creator's: answered exactly like a missing document, so this
  // route reveals nothing about documents the caller did not create.
  if (result.reason === "not_found" || result.reason === "not_creator") {
    res.status(404).json({ error: "not_found" }); return;
  }
  res.status(409).json({ error: "not_discardable", reason: result.reason });
});

// ---------------------------------------------------------------------------
// GET /api/documents — the paged, filtered, sorted list (and typed search)
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const tdb = req.tenantDb!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(tdb, userId);
  // One paged, server-filtered list (beta blocker B3).
  //
  // This endpoint once SELECTed every document and called canRead() on each
  // (CMS-68 replaced that with one SQL visibility predicate), and until B3 the
  // Library still fetched the WHOLE visible set unpaged whenever a sidebar
  // filter was on, then filtered in the browser — 8.5-12 s and ~19 MB per
  // request at 6.3k documents. Every filter, the typed search, the binder
  // scope and the column sort now run in SQL through the same WHERE builder the
  // full-text search, "select all N matching" and binder auto-filing use
  // (services/documentSearch.ts), and the response is always one page:
  // `{ documents, total, page, per_page }` (+ `facets`/`query` for a search).
  // There is no unpaged form any more; per_page is capped at MAX_PAGE_SIZE.
  const filters = parseDocumentListFilters(req.query as Record<string, unknown>);
  const page = filters.page!;
  const perPage = filters.pageSize!;
  const q = filters.q ?? "";
  const wantFacets = q !== "" || req.query.facets === "1" || req.query.facets === "true";

  const vis = await resolveVisibility(tdb, userId, userRoleIds);

  let visible: DocumentRow[];
  let total: number;
  let facets: DocumentFacets | undefined;
  const relevance = new Map<number, { rank: number; snippet: string | null }>();

  const loadRows = async (ids: number[]): Promise<DocumentRow[]> => {
    const byId = new Map<number, DocumentRow>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = await tdb.all<DocumentRow>(
        `SELECT d.* FROM documents d WHERE d.id IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      );
      for (const r of rows) byId.set(Number(r.id), r);
    }
    return ids.map((id) => byId.get(id)).filter((r): r is DocumentRow => r !== undefined);
  };

  if (vis.usePredicate) {
    const listed = await listDocumentPage(rawDb, req.tenantId!, vis, filters, { facets: wantFacets });
    total = listed.total;
    facets = listed.facets;
    for (const r of listed.rows) relevance.set(r.id, { rank: r.rank, snippet: r.snippet });
    visible = await loadRows(listed.rows.map((r) => r.id));
  } else {
    // F1 — External Designers see ONLY documents they are explicitly involved
    // with. That rule is per-document and does not reduce to a predicate, so
    // they keep the authorise-then-slice path — over the candidates the SAME
    // filters and sort select, so a filter can only ever shrink what a
    // designer sees, never widen it.
    const candidates = await loadRows(await listCandidateDocumentIds(rawDb, req.tenantId!, userId, filters));
    const allowed: DocumentRow[] = [];
    for (const d of candidates) {
      if (!(await canRead(tdb, userRoleIds, d, userId))) continue;
      if (!(await externalDesignerCanAccess(tdb, userRoleIds, d, userId))) continue;
      allowed.push(d);
    }
    total = allowed.length;
    visible = allowed.slice((page - 1) * perPage, page * perPage);
  }

  if (q) {
    // Search analytics (Roadmap #124). Fire-and-forget: a metric must never be
    // able to fail or delay a search. Logged with the count THIS user saw —
    // "exists but they cannot see it" is a finding the gap report needs.
    void logSearchQuery(rawDb, req.tenantId!, userId, q, total);
  }

  const enriched = await enrichDocumentListRows(tdb, visible);
  res.json({
    documents: q
      ? enriched.map((d) => ({ ...d, rank: relevance.get(d.id)?.rank ?? 0, snippet: relevance.get(d.id)?.snippet ?? null }))
      : enriched,
    total,
    page,
    per_page: perPage,
    ...(facets ? { facets } : {}),
    ...(q ? { query: q } : {}),
  });
});

/**
 * Decorate one page of documents for the list UI: denormalised display names,
 * stage colour / SLA, metadata chips, delivery methods, translations,
 * thumbnails and publishing state. All original DocumentRow fields are
 * preserved unchanged.
 *
 * Set-based: every lookup is one batched query for the whole page (or one
 * small tenant-wide reference table), never a query per row — the per-row
 * brand / molecule / stage / state / object-type / creator / stage-entry
 * SELECTs this used to run were ~8 queries per document.
 */
async function enrichDocumentListRows(tdb: TenantDb, visible: DocumentRow[]) {
  if (visible.length === 0) return [];
  const docIds = visible.map((d) => d.id);
  const docIdPh = docIds.map(() => "?").join(",");
  const distinct = (xs: Array<number | null | undefined>): number[] =>
    Array.from(new Set(xs.filter((x): x is number => x != null)));
  const byIds = async <T extends { id: number }>(sql: (ph: string) => string, ids: number[]): Promise<Map<number, T>> => {
    const m = new Map<number, T>();
    if (ids.length === 0) return m;
    const rows = await tdb.all<T>(sql(ids.map(() => "?").join(",")), ids);
    for (const r of rows) m.set(Number(r.id), r);
    return m;
  };

  type StageMini = {
    id: number; name: string; slug: string; color: string | null;
    sla_days: number | null; issues_approval_code: number;
  };
  type StateMini = { stage_id: number; id: number; name: string; slug: string; color: string };

  const stageIds = distinct(visible.map((d) => d.current_stage_id));
  const otIds = distinct(visible.map((d) => d.object_type_id));
  const [
    brandById, moleculeById, stageById, otById, userById, skuById, ctById, divisionById, productById,
  ] = await Promise.all([
    byIds<{ id: number; name: string }>((ph) => `SELECT id, name FROM brands WHERE id IN (${ph})`, distinct(visible.map((d) => d.brand_id))),
    byIds<{ id: number; inn_name: string }>((ph) => `SELECT id, inn_name FROM molecules WHERE id IN (${ph})`, distinct(visible.map((d) => d.molecule_id))),
    byIds<StageMini>((ph) => `SELECT id, name, slug, color, sla_days, issues_approval_code FROM stages WHERE id IN (${ph})`, stageIds),
    byIds<{ id: number; name: string; slug: string }>((ph) => `SELECT id, name, slug FROM object_types WHERE id IN (${ph})`, otIds),
    byIds<{ id: number; name: string | null; email: string }>((ph) => `SELECT id, name, email FROM users WHERE id IN (${ph})`, distinct(visible.map((d) => d.created_by))),
    // Step 23: pre-Step-23 docs have sku_id=NULL and render "—".
    byIds<{ id: number; code: string; label: string }>((ph) => `SELECT id, code, label FROM skus WHERE id IN (${ph})`, distinct(visible.map((d) => d.sku_id))),
    byIds<{ id: number; type_code: string; type_label: string; category: string | null }>(
      (ph) => `SELECT id, type_code, type_label, category FROM content_taxonomy WHERE id IN (${ph})`,
      distinct(visible.map((d) => d.document_type_id)),
    ),
    byIds<{ id: number; name: string }>((ph) => `SELECT id, name FROM divisions WHERE id IN (${ph})`, distinct(visible.map((d) => (d as { division_id?: number | null }).division_id))),
    // Migration 155: documents without a product (older ones, or without a Product field and a product-less SKU) render "—".
    byIds<{ id: number; name: string; code: string; sku_variant: string | null }>(
      (ph) => `SELECT id, name, code, sku_variant FROM products WHERE id IN (${ph})`,
      distinct(visible.map((d) => (d as { product_id?: number | null }).product_id)),
    ),
  ]);

  // Active document state behind each stage.
  const stateByStageId = new Map<number, StateMini>();
  if (stageIds.length > 0) {
    const rows = await tdb.all<StateMini>(
      `SELECT s.id AS stage_id, ds.id, ds.name, ds.slug, ds.color
         FROM document_states ds
         JOIN stages s ON s.document_state_id = ds.id
        WHERE s.id IN (${stageIds.map(() => "?").join(",")}) AND ds.status = 'active'`,
      stageIds,
    );
    for (const r of rows) stateByStageId.set(Number(r.stage_id), r);
  }

  // Latest transition that landed on each document's current stage =
  // entered_at; falls back to document.created_at for the initial stage.
  const enteredAtByDocId = new Map<number, string>();
  {
    const rows = await tdb.all<{ document_id: number; to_stage_id: number; performed_at: string | null }>(
      `SELECT document_id, to_stage_id, MAX(performed_at) AS performed_at
         FROM document_transitions
        WHERE document_id IN (${docIdPh}) AND parallel_assignment_id IS NULL
        GROUP BY document_id, to_stage_id`,
      docIds,
    );
    const stageOf = new Map(visible.map((d) => [d.id, d.current_stage_id]));
    for (const r of rows) {
      if (r.performed_at && stageOf.get(Number(r.document_id)) === Number(r.to_stage_id)) {
        enteredAtByDocId.set(Number(r.document_id), r.performed_at);
      }
    }
  }

  // Step 20: metadata chips (indication-disease, audience, language) per
  // object type — one query for every object type on the page.
  type ChipFieldMeta = {
    slug: string; name: string; field_type: string;
    optionLabel: Map<string, string>; // value → label
  };
  const indLabelByCode = new Map<string, string>();
  for (const r of await tdb.all<{ code: string; label: string }>("SELECT code, label FROM indications WHERE is_active = 1")) {
    indLabelByCode.set(r.code, r.label);
  }
  const chipsByOt = new Map<number, ChipFieldMeta[]>();
  if (otIds.length > 0) {
    const fdRows = await tdb.all<{ object_type_id: number; slug: string; name: string; field_type: string; config_json: string }>(
      `SELECT object_type_id, slug, name, field_type, config_json FROM field_definitions
        WHERE object_type_id IN (${otIds.map(() => "?").join(",")})
          AND slug IN ('indication-disease','audience','language')
        ORDER BY object_type_id ASC, order_index ASC`,
      otIds,
    );
    for (const f of fdRows) {
      const optionLabel = new Map<string, string>();
      if (f.field_type === "indication_picker") {
        for (const [code, label] of indLabelByCode) optionLabel.set(code, label);
      } else {
        try {
          const cfg = JSON.parse(f.config_json || "{}") as { options?: Array<{ value: unknown; label: unknown }> };
          for (const o of cfg.options ?? []) optionLabel.set(String(o.value), String(o.label ?? o.value));
        } catch { /* ignore malformed */ }
      }
      const arr = chipsByOt.get(Number(f.object_type_id)) ?? [];
      arr.push({ slug: f.slug, name: f.name, field_type: f.field_type, optionLabel });
      chipsByOt.set(Number(f.object_type_id), arr);
    }
  }

  // data_json for every current version on the page.
  const dataByVersionId = new Map<number, Record<string, unknown>>();
  {
    const versionIds = distinct(visible.map((d) => d.current_version_id));
    if (versionIds.length > 0) {
      const rows = await tdb.all<{ id: number; data_json: string }>(
        `SELECT id, data_json FROM document_versions WHERE id IN (${versionIds.map(() => "?").join(",")})`,
        versionIds,
      );
      for (const r of rows) {
        let parsed: unknown;
        try { parsed = JSON.parse(r.data_json ?? "{}"); } catch { parsed = {}; }
        // Reject non-plain-object payloads (e.g. "null", arrays, primitives)
        // before indexing — they'd throw on `data[c.slug]`.
        const safe = (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          ? parsed as Record<string, unknown>
          : {};
        dataByVersionId.set(Number(r.id), safe);
      }
    }
  }

  // Methods of delivery for every document on the page.
  const docMethodsMap = new Map<number, Array<{ id: number; name: string; slug: string }>>();
  {
    const methodRows = await tdb.all<{ document_id: number; method_id: number; name: string; slug: string }>(
      `SELECT dmod.document_id, dmod.method_id, m.name, m.slug
         FROM document_methods_of_delivery dmod
         JOIN methods_of_delivery m ON m.id = dmod.method_id
        WHERE dmod.document_id IN (${docIdPh})
        ORDER BY m.name`,
      docIds,
    );
    for (const r of methodRows) {
      const arr = docMethodsMap.get(r.document_id) ?? [];
      arr.push({ id: r.method_id, name: r.name, slug: r.slug });
      docMethodsMap.set(r.document_id, arr);
    }
  }

  // Step 33: tenant-wide name lookups (small reference tables).
  const countryNameByCode = new Map<string, string>();
  for (const r of await tdb.all<{ country_code: string; country_name: string | null }>(
    "SELECT country_code, country_name FROM countries_in_scope",
  )) {
    // Keyed by canonical code (M13): a document stored as "IN" finds "IND"'s name.
    const k = canonicalCountryCode(r.country_code) ?? r.country_code;
    if (!countryNameByCode.has(k) || r.country_code === k) countryNameByCode.set(k, r.country_name ?? r.country_code);
  }
  const therapyAreaNameById = new Map<number, string>();
  for (const r of await tdb.all<{ id: number; name: string }>("SELECT id, name FROM therapy_areas")) {
    therapyAreaNameById.set(r.id, r.name);
  }
  const languageNameBySlug = new Map<string, string>();
  try {
    for (const r of await tdb.all<{ slug: string; name: string }>("SELECT slug, name FROM languages")) {
      languageNameBySlug.set(r.slug, r.name);
    }
  } catch { /* languages table may not exist on older tenants — degrade gracefully */ }

  // Stage-SLA calendars: resolve each document's own country to a calendar
  // id, the same way findCalendarIdForDocument does per-document. Independent
  // of expiry_calendar_id, which is only populated once a document is
  // approved, so stage SLA (relevant for documents NOT yet approved) needs its
  // own resolution.
  const countryCalendarByCode = new Map<string, number>();
  for (const r of await tdb.all<{ id: number; country_code: string }>(
    "SELECT id, country_code FROM country_calendars",
  )) countryCalendarByCode.set(canonicalCountryCode(r.country_code) ?? r.country_code, r.id);
  function resolveStageCalendarId(d: { target_country?: string | null; countries_json?: string | null }): number | null {
    let code = d.target_country ?? null;
    if (!code) {
      try {
        const codes = JSON.parse(d.countries_json ?? "[]") as string[];
        code = codes[0] ?? null;
      } catch { /* ignore */ }
    }
    return code ? (countryCalendarByCode.get(canonicalCountryCode(code) ?? code) ?? null) : null;
  }

  // Step 16: expiry + stage-SLA calendar holidays, one query for every
  // calendar the page needs.
  const holidaysByCalendarId = new Map<number, Set<string>>();
  {
    const calIds = Array.from(new Set([
      ...visible
        .map((d) => (d as unknown as { expiry_calendar_id?: number | null }).expiry_calendar_id)
        .filter((x): x is number => x != null),
      ...visible
        .map((d) => resolveStageCalendarId(d as unknown as { target_country?: string | null; countries_json?: string | null }))
        .filter((x): x is number => x != null),
    ]));
    if (calIds.length > 0) {
      const hRows = await tdb.all<{ country_calendar_id: number; holiday_date: string }>(
        `SELECT country_calendar_id, holiday_date FROM country_holidays WHERE country_calendar_id IN (${calIds.map(() => "?").join(",")})`,
        calIds,
      );
      for (const h of hRows) {
        const s = holidaysByCalendarId.get(h.country_calendar_id) ?? new Set<string>();
        s.add(h.holiday_date.slice(0, 10));
        holidaysByCalendarId.set(h.country_calendar_id, s);
      }
    }
  }

  // Thumbnail: newest previewable asset per document (latest version within
  // its asset family). Prefer images, then video, then PDFs. The file route
  // enforces canRead on the parent document, so exposing the id here is safe.
  const thumbByDocId = new Map<number, { id: number; mime: string }>();
  {
    const thumbRows = await tdb.all<{ document_id: number; id: number; mime_type: string }>(
      `SELECT a.document_id, a.id, a.mime_type FROM assets a
        WHERE a.document_id IN (${docIdPh})
          AND (a.mime_type LIKE 'image/%'
               OR a.mime_type LIKE 'video/%'
               OR a.mime_type = 'application/pdf')
          AND a.asset_version = (
            SELECT MAX(v.asset_version) FROM assets v
             WHERE COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
        ORDER BY a.id ASC`,
      docIds,
    );
    // Ascending id order → later rows can replace earlier ones by priority:
    // image > video > pdf. Never demote a better kind.
    const rank = (mime: string) =>
      mime.startsWith("image/") ? 3 : mime.startsWith("video/") ? 2 : 1;
    for (const r of thumbRows) {
      const existing = thumbByDocId.get(r.document_id);
      if (existing && rank(existing.mime) > rank(r.mime_type)) continue;
      thumbByDocId.set(r.document_id, { id: r.id, mime: r.mime_type });
    }
  }

  // Publishing state (migration 091) — one batch rollup for the page.
  // publishingStateForDocuments is the SAME function the document's own
  // Publications tab agrees with, so the two can never contradict each other.
  const publishingByDocId: Map<number, DocumentPublishingState> =
    await publishingStateForDocuments(tdb, docIds);

  // Translation Management: per-doc translation-language count (source
  // documents) and source reference (translated documents).
  const translationCountByDocId = new Map<number, number>();
  const translatedFromByDocId = new Map<number, { document_id: number; document_number: string }>();
  {
    const countRows = await tdb.all<{ source_document_id: number; n: number }>(
      `SELECT source_document_id, COUNT(*) AS n FROM document_translations WHERE source_document_id IN (${docIdPh}) GROUP BY source_document_id`,
      docIds,
    );
    for (const r of countRows) translationCountByDocId.set(r.source_document_id, r.n);

    const sourceRows = await tdb.all<{ translated_document_id: number; source_document_id: number; source_document_number: string }>(
      `SELECT dt.translated_document_id, dt.source_document_id, src.document_number AS source_document_number
         FROM document_translations dt
         JOIN documents src ON src.id = dt.source_document_id
        WHERE dt.translated_document_id IN (${docIdPh})`,
      docIds,
    );
    for (const r of sourceRows) {
      translatedFromByDocId.set(r.translated_document_id, { document_id: r.source_document_id, document_number: r.source_document_number });
    }
  }

  const now = new Date();
  return visible.map((d) => {
    const brand = d.brand_id != null ? brandById.get(d.brand_id) : undefined;
    const molecule = d.molecule_id != null ? moleculeById.get(d.molecule_id) : undefined;
    const stage = stageById.get(d.current_stage_id);
    const docState = stateByStageId.get(d.current_stage_id);
    const ot = otById.get(d.object_type_id);
    const creator = userById.get(d.created_by);
    const documentType = d.document_type_id != null ? ctById.get(d.document_type_id) ?? null : null;
    const skuMini = d.sku_id != null ? skuById.get(d.sku_id) ?? null : null;
    const productId = (d as { product_id?: number | null }).product_id;
    const productMini = productId != null ? productById.get(productId) ?? null : null;
    const divisionId = (d as { division_id?: number | null }).division_id;
    const divisionName = divisionId != null ? (divisionById.get(divisionId)?.name ?? null) : null;

    // Step 20: metadata chips from the current version's data_json.
    const chips = chipsByOt.get(d.object_type_id) ?? [];
    const data: Record<string, unknown> = d.current_version_id != null
      ? (dataByVersionId.get(d.current_version_id) ?? {})
      : {};
    type MetaChip = { slug: string; name: string; field_type: string; values: Array<{ value: string; label: string }> };
    const metadata_chips: MetaChip[] = chips.map((c) => {
      const raw = data[c.slug];
      const vals = raw == null
        ? []
        : Array.isArray(raw)
        ? raw.map((v) => String(v))
        : [String(raw)];
      return {
        slug: c.slug, name: c.name, field_type: c.field_type,
        values: vals.map((v) => ({ value: v, label: c.optionLabel.get(v) ?? v })),
      };
    });

    // Step 33: countries_json / therapy_areas_json / languages_json → labelled arrays.
    let countryCodes: string[] = [];
    try { countryCodes = JSON.parse(d.countries_json ?? "[]") as string[]; } catch { /* ignore */ }
    const countries = (Array.isArray(countryCodes) ? countryCodes : []).map((c) => ({ code: c, name: countryNameByCode.get(canonicalCountryCode(c) ?? c) ?? c }));

    let therapyAreaIds: number[] = [];
    try { therapyAreaIds = JSON.parse(d.therapy_areas_json ?? "[]") as number[]; } catch { /* ignore */ }
    const therapy_areas = (Array.isArray(therapyAreaIds) ? therapyAreaIds : []).map((id) => ({ id, name: therapyAreaNameById.get(id) ?? String(id) }));

    let langSlugs: string[] = [];
    try { langSlugs = JSON.parse(d.languages_json ?? "[]") as string[]; } catch { /* ignore */ }
    const languages = (Array.isArray(langSlugs) ? langSlugs : []).map((s) => ({ slug: s, name: languageNameBySlug.get(s) ?? s }));

    // Step 16: working days remaining to expiry.
    const dExpiry = d as unknown as { expires_at?: string | null; expiry_calendar_id?: number | null; approved_at?: string | null };
    const expiresAt = dExpiry.expires_at ?? null;
    const expiryCalId = dExpiry.expiry_calendar_id ?? null;
    const expiryHolidays = expiryCalId ? (holidaysByCalendarId.get(expiryCalId) ?? new Set<string>()) : new Set<string>();
    const workingDaysRemaining = expiresAt
      ? computeWorkingDaysRemaining(now, new Date(expiresAt), expiryHolidays)
      : null;

    // SLA remaining: stage sla_days only. A null stage sla_days means no SLA
    // for this document (renders "—" in the UI). The lifecycle default_sla_days
    // is an admin-side default for new stages and is NOT a runtime fallback.
    // Uses the document's own country calendar so configured public holidays
    // count as non-working days here too.
    const effectiveSla = stage?.sla_days ?? null;
    const stageEnteredAt = enteredAtByDocId.get(d.id) ?? d.created_at;
    let slaDaysRemaining: number | null = null;
    let slaBreached = false;
    if (effectiveSla !== null && stageEnteredAt) {
      const stageCalId = resolveStageCalendarId(d as unknown as { target_country?: string | null; countries_json?: string | null });
      const stageHolidays = stageCalId ? (holidaysByCalendarId.get(stageCalId) ?? new Set<string>()) : new Set<string>();
      const elapsed = computeWorkingDaysRemaining(new Date(stageEnteredAt), now, stageHolidays);
      slaDaysRemaining = effectiveSla - elapsed;
      slaBreached = slaDaysRemaining < 0;
    }

    return {
      ...d,
      brand_name: brand?.name ?? null,
      molecule_name: molecule?.inn_name ?? null,
      therapy_area_name: d.therapy_area_id != null ? (therapyAreaNameById.get(d.therapy_area_id) ?? null) : null,
      object_type_name: ot?.name ?? null,
      object_type_slug: ot?.slug ?? null,
      current_stage_name: stage?.name ?? null,
      current_stage_color: stage?.color ?? null,
      current_stage_sla_days: stage?.sla_days ?? null,
      current_stage_entered_at: stageEnteredAt,
      document_state_id: docState?.id ?? null,
      document_state_name: docState?.name ?? null,
      document_state_slug: docState?.slug ?? null,
      document_state_color: docState?.color ?? null,
      created_by_name: creator?.name ?? creator?.email ?? null,
      sku_code: skuMini?.code ?? null,
      sku_label: skuMini?.label ?? null,
      product_id: productId ?? null,
      product_name: productMini?.name ?? null,
      product_code: productMini?.code ?? null,
      product_sku_variant: productMini?.sku_variant ?? null,
      document_type_code: documentType?.type_code ?? null,
      document_type_label: documentType?.type_label ?? null,
      document_type_category: documentType?.category ?? null,
      division_name: divisionName,
      methods_of_delivery: docMethodsMap.get(d.id) ?? [],
      countries,
      therapy_areas,
      languages,
      metadata_chips,
      expires_at: expiresAt,
      approved_at: dExpiry.approved_at ?? null,
      working_days_remaining: workingDaysRemaining,
      sla_days_remaining: slaDaysRemaining,
      sla_breached: slaBreached,
      thumbnail_asset_id: thumbByDocId.get(d.id)?.id ?? null,
      thumbnail_mime_type: thumbByDocId.get(d.id)?.mime ?? null,
      translation_count: translationCountByDocId.get(d.id) ?? 0,
      translated_from: translatedFromByDocId.get(d.id) ?? null,
      publishing: publishingIndicator(
        publishingByDocId.get(d.id) ?? null,
        stage?.issues_approval_code === 1,
      ),
    };
  });
}

/**
 * F6 — the tenant's change-type → review-route policy, for the amendment
 * dialog. A plain list read: it says what WILL happen for each type, which is
 * what the requester needs to see before they write a reason.
 *
 * MUST stay above the "/:id" detail route below. Express matches in
 * registration order, so a literal segment declared after "/:id" is
 * unreachable — "amendment-routing-rules" would be parsed as a document id and
 * answered with invalid_id.
 */
router.get("/amendment-routing-rules", async (req: Request, res: Response) => {
  res.json({ rules: await listRoutingRules(req.tenantDb!) });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id — detail
// ---------------------------------------------------------------------------
router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  // Compute admin bypass vs. normal read separately so the client can
  // surface an "Admin View" badge when access was granted only via Path 0.
  const isAdmin = await isTenantAdmin(req.tenantDb!, userRoleIds);
  const normalRead = await canReadNormal(req.tenantDb!, userRoleIds, doc, userId);
  if (!isAdmin && !normalRead) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  // CMS-115: a withdrawn document's detail view is locked to tenant-admins
  // only — supersedes normalRead (creator/stage-owner/etc no longer see it).
  if (!isAdmin && await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  const viaAdminBypass = isAdmin && !normalRead;

  // F1 — External Designers may only open documents they are explicitly
  // assigned to / involved with (no direct-URL access to anything else).
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner &&
      !(await externalDesignerCanAccess(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const version = doc.current_version_id
    ? await req.tenantDb!.get<DocumentVersionRow>(
        "SELECT * FROM document_versions WHERE id = ?",
        [doc.current_version_id],
      )
    : null;
  const stage = await req.tenantDb!.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);

  // canEdit deliberately does NOT honor the admin bypass — admin = oversight,
  // not godmode. Tenant admins still must have an explicit transition grant
  // on the current stage to take actions.
  const editable = stage ? await canEdit(req.tenantDb!, userRoleIds, stage) : false;

  // Step 18c — surface the document-level content lock so the client can
  // hide write affordances (Assets tab Upload button, Claims tab Add, etc.)
  // even when canEdit=true (canEdit answers "can transition", not "can
  // modify content"). See services/document.ts:isDocumentLocked.
  const isLocked = await isDocumentLocked(req.tenantDb!, doc);

  // Collaboration gate for annotations + Link Claim (creator / stage owner /
  // add_comment / canEdit). Surfaced so the asset viewer can hide tools that
  // would otherwise 403 on save.
  const annotatable = await canAnnotateDocument(req.tenantDb!, doc, userId, userRoleIds);

  // Step 27: include the standard content-type denorm so the detail page
  // can render the "Content Type" row in the Product & Material section.
  const documentType = doc.document_type_id
    ? await req.tenantDb!.get<{
        id: number; type_code: string; type_label: string;
        description: string | null; category: string | null;
      }>(
        "SELECT id, type_code, type_label, description, category FROM content_taxonomy WHERE id = ?",
        [doc.document_type_id],
      )
    : null;

  // Step 16: compute working days remaining + calendar identity for expiry banner tooltip.
  let workingDaysRemaining: number | null = null;
  let expiryCalendarName: string | null = null;
  let expiryHolidayCount: number | null = null;
  if (doc.expires_at) {
    try {
      const calId = doc.expiry_calendar_id ?? null;
      const holidays = calId ? await getHolidaysForCalendar(req.tenantDb!, calId) : new Set<string>();
      workingDaysRemaining = computeWorkingDaysRemaining(new Date(), new Date(doc.expires_at), holidays);
      if (calId) {
        const calRow = await req.tenantDb!.get<{ name: string }>(
          "SELECT name FROM country_calendars WHERE id = ?",
          [calId],
        );
        expiryCalendarName = calRow?.name ?? null;
        const hRow = await req.tenantDb!.get<{ cnt: number }>(
          "SELECT COUNT(*) as cnt FROM country_holidays WHERE country_calendar_id = ?",
          [calId],
        );
        expiryHolidayCount = hRow?.cnt ?? null;
      }
    } catch { /* degrade gracefully */ }
  }

  // SLA remaining for this document (matches list-endpoint computation).
  // Stage sla_days only — lifecycle default is admin-side only, not a runtime fallback.
  // Uses the document's own country calendar (same resolution as expiry, via
  // findCalendarIdForDocument) so configured public holidays count as
  // non-working days here too — previously always used an empty holiday set.
  let slaDaysRemaining: number | null = null;
  let slaBreached = false;
  try {
    const effectiveSla = stage?.sla_days ?? null;
    if (effectiveSla !== null) {
      const stageEntryRow = await req.tenantDb!.get<{ performed_at: string }>(
        `SELECT MAX(performed_at) AS performed_at FROM document_transitions
         WHERE document_id = ? AND to_stage_id = ? AND parallel_assignment_id IS NULL`,
        [doc.id, doc.current_stage_id],
      );
      const stageEnteredAt = stageEntryRow?.performed_at ?? doc.created_at;
      if (stageEnteredAt) {
        const stageCalId = await findCalendarIdForDocument(req.tenantDb!, doc.id);
        const stageHolidays = stageCalId ? await getHolidaysForCalendar(req.tenantDb!, stageCalId) : new Set<string>();
        const elapsed = computeWorkingDaysRemaining(new Date(stageEnteredAt), new Date(), stageHolidays);
        slaDaysRemaining = effectiveSla - elapsed;
        slaBreached = slaDaysRemaining < 0;
      }
    }
  } catch { /* degrade gracefully */ }

  // F1 — External Designers get a minimal, metadata-stripped payload: title,
  // document number, stage name (for context), lock state. All taxonomy /
  // brand / molecule / country / expiry / SLA / approval metadata is removed
  // server-side (not just hidden in the UI).
  if (designerCtx.isExternalDesigner) {
    res.json({
      restricted: true,
      document: {
        id: doc.id,
        document_number: doc.document_number,
        title: doc.title,
        current_stage_id: doc.current_stage_id,
        created_by: doc.created_by,
        created_at: doc.created_at,
        is_locked: isLocked,
      },
      currentVersion: null,
      currentStage: stage ? { id: stage.id, name: stage.name, slug: stage.slug } : null,
      canEdit: editable,
      canAnnotate: false,
      isLocked,
      viaAdminBypass: false,
      documentType: null,
      workingDaysRemaining: null,
      expiryCalendarName: null,
      expiryHolidayCount: null,
      slaDaysRemaining: null,
      slaBreached: false,
    });
    return;
  }

  const assignedUserName = doc.assigned_user_id != null
    ? (await req.tenantDb!.get<{ name: string }>(
        "SELECT name FROM users WHERE id = ?", [doc.assigned_user_id],
      ))?.name ?? null
    : null;

  // Regulated versioning: current effective (latest steady-state) + working
  // (latest draft) version pointers, surfaced alongside the current version.
  const effectiveRow = await req.tenantDb!.get<{ id: number; major_version: number; minor_version: number; created_at: string }>(
    `SELECT id, major_version, minor_version, created_at FROM document_versions
      WHERE document_id = ? AND version_status = 'steady_state'
      ORDER BY version_number DESC LIMIT 1`,
    [doc.id],
  );
  const workingRow = await req.tenantDb!.get<{ id: number; major_version: number; minor_version: number; version_number: number; created_at: string }>(
    `SELECT id, major_version, minor_version, version_number, created_at FROM document_versions
      WHERE document_id = ? AND version_status = 'draft'
      ORDER BY version_number DESC LIMIT 1`,
    [doc.id],
  );
  const workingIsLatest = workingRow != null && (
    !effectiveRow || (version && workingRow.version_number >= version.version_number)
  );

  // CMS-141: "New Version" only makes sense once a reviewer has kicked the
  // document back for revision — never on the pristine initial Draft, and
  // never while it's actively moving forward through review. The transition
  // that put the document on its current stage is the last document_transitions
  // row (to_stage_id always matches current_stage_id); no row at all means
  // it's still the original, never-submitted Draft.
  const lastTransition = await req.tenantDb!.get<{ action_type: string }>(
    `SELECT t.action_type FROM document_transitions dt
       JOIN transitions t ON t.id = dt.transition_id
      WHERE dt.document_id = ? AND dt.parallel_assignment_id IS NULL
      ORDER BY dt.performed_at DESC, dt.id DESC LIMIT 1`,
    [doc.id],
  );
  const wasSentBack = lastTransition?.action_type === "send_back";

  // Migration 048 — parallel multi-reviewer gate. Null unless the document is
  // sitting at a stage with parallel_approvers_required > 1.
  const parallelReview = stage ? await getParallelReviewStatus(req.tenantDb!, doc.id, stage) : null;

  // Legal hold — surfaced so the detail page can render the freeze banner and
  // gray out every action, instead of letting the user discover it by getting
  // a 423 back from a button they were invited to click.
  const holdRow = await activeHoldForItem(rawDb, req.tenantId!, "document", doc.id);
  const legalHold = holdRow
    ? {
        id: holdRow.id,
        name: holdRow.name,
        reason: holdRow.reason,
        placed_at: holdRow.placed_at,
        placed_by_name:
          (await req.tenantDb!.get<{ name: string; email: string }>(
            "SELECT name, email FROM users WHERE id = ?",
            [holdRow.placed_by],
          ))?.name ?? null,
      }
    : null;

  // Migration 049 — the open amendment, if any. Drives the amber
  // "AMENDMENT IN PROGRESS" banner and the before/after diff view.
  const openAmendment = await getOpenAmendment(req.tenantDb!, doc.id);
  const amendmentBaseData = openAmendment?.base_version_id != null
    ? (await req.tenantDb!.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?",
        [openAmendment.base_version_id],
      ))?.data_json ?? null
    : null;

  res.json({
    parallel_review: parallelReview,
    legal_hold: legalHold,
    open_amendment: openAmendment
      ? {
          id: openAmendment.id,
          amendment_type: openAmendment.amendment_type,
          reason: openAmendment.reason,
          requires_full_review: openAmendment.requires_full_review,
          requested_by: openAmendment.requested_by,
          requested_at: openAmendment.requested_at,
          previous_approval_code: openAmendment.previous_approval_code,
          child_document_id: openAmendment.child_document_id,
          base_data: amendmentBaseData ? JSON.parse(amendmentBaseData) : null,
        }
      : null,
    document: { ...doc, is_locked: isLocked, assigned_user_name: assignedUserName },
    currentVersion: version
      ? { ...version, data: JSON.parse(version.data_json), version_label: `${version.major_version ?? 0}.${version.minor_version ?? 0}` }
      : null,
    effectiveVersion: effectiveRow
      ? { id: effectiveRow.id, version_label: `${effectiveRow.major_version}.${effectiveRow.minor_version}`, created_at: effectiveRow.created_at }
      : null,
    workingVersion: workingIsLatest && workingRow
      ? { id: workingRow.id, version_label: `${workingRow.major_version}.${workingRow.minor_version}`, created_at: workingRow.created_at }
      : null,
    currentStage: stage,
    canEdit: editable,
    canAnnotate: annotatable,
    isLocked,
    viaAdminBypass,
    documentType,
    workingDaysRemaining,
    expiryCalendarName,
    expiryHolidayCount,
    slaDaysRemaining,
    slaBreached,
    wasSentBack,
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/documents/:id — update data (creates new version)
// ---------------------------------------------------------------------------
router.patch("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  // Brand-scope DAC: a scoped user can never mutate a document outside the
  // brands their role grants — mirror the read-path gate before any write.
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await blockedByLegalHold(req, res, id)) return;
  const stage = await req.tenantDb!.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) { res.status(500).json({ error: "stage_missing" }); return; }

  const { data, division_id, category_id, change_reason, priority } = req.body ?? {};
  const hasDivision = division_id !== undefined;
  const hasCategory = category_id !== undefined;
  const hasData = data !== undefined;
  const hasPriority = priority !== undefined;
  if (hasPriority && !isPriority(priority)) {
    res.status(400).json({ error: `priority must be one of: ${PRIORITIES.join(", ")}` }); return;
  }
  if (!hasData && !hasDivision && !hasCategory && !hasPriority) {
    res.status(400).json({ error: "no_fields" }); return;
  }
  // Priority is scheduling metadata, not regulated content: it does not create
  // a new document version and is not blocked by the approval content-lock —
  // an approved document waiting on distribution can still be re-prioritised.
  // A legal hold DOES block it (checked above), and the caller still needs
  // read access to the document (checked above).
  if (hasPriority) {
    const current = await req.tenantDb!.get<{ priority: string }>(
      "SELECT priority FROM documents WHERE id = ?", [id],
    );
    if (current?.priority !== priority) {
      await req.tenantDb!.run("UPDATE documents SET priority = ? WHERE id = ?", [priority, id]);
      writeAudit(rawDb, {
        actorId: userId,
        actorType: "user",
        action: "document.priority_change",
        tenantId: req.tenantId,
        module: "documents",
        entityType: "document",
        entityId: String(id),
        entityLabel: `${doc.document_number} — ${doc.title}`,
        targetType: "document",
        targetId: id,
        before: { priority: current?.priority ?? null },
        after: { priority },
        changedFields: ["priority"],
        fieldChanges: [{ field: "priority", old: current?.priority ?? null, new: priority as string }],
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      }).catch(() => undefined);
    }
    if (!hasData && !hasDivision) { res.json({ ok: true, priority }); return; }
  }
  // Division reassignment is administrative metadata, not content. A
  // division-ONLY request from a Tenant Admin bypasses the content-lock and
  // stage-edit gates (admins manage division scoping across all documents).
  // Any request touching `data` still goes through the full content gates.
  const divisionOnlyAsAdmin =
    hasDivision && !hasData && (await isTenantAdmin(req.tenantDb!, userRoleIds));
  if (!divisionOnlyAsAdmin) {
    // Step 18c — content-lock supersedes everything for data edits.
    if (await isDocumentLocked(req.tenantDb!, doc)) {
      res.status(403).json({ error: "document_locked" }); return;
    }
    if (hasData) {
      // CMS-91: editing document data (Product Hierarchy -- the only UI
      // surface that sends `data` here) is Draft-stage-and-creator-only.
      // No canEdit/admin fallback: once the document leaves Draft, or for
      // anyone but the creator, this is a hard no -- matches the "Edit
      // product hierarchy" button's own visibility rule on the client.
      //
      // Migration 049 adds one narrow exception: while a MINOR AMENDMENT is
      // open, whoever is entitled to amend may edit the approved document.
      // That window is what the amendment IS, it is bounded by an explicit
      // open/complete pair, and completion diffs the data and re-issues the
      // approval code — so the edit is fully accounted for.
      const openAmendment = await getOpenAmendment(req.tenantDb!, id);
      const inMinorAmendmentWindow =
        openAmendment != null &&
        !openAmendment.requires_full_review &&
        (await canAmend(req, doc, userRoleIds));
      if (!inMinorAmendmentWindow && (stage.order_index !== 0 || doc.created_by !== userId)) {
        res.status(403).json({ error: "forbidden" }); return;
      }
      // Creator-bypass (matches Step 12A asset canWrite semantics): the doc owner
      // can edit their own in-flight document even when their role has no transition
      // grant on the current stage. Gated by isDocumentLocked above so this never
      // re-opens the Step 18c leak on approved docs.
    } else if (doc.created_by !== userId && !(await canEdit(req.tenantDb!, userRoleIds, stage))) {
      res.status(403).json({ error: "forbidden" }); return;
    }
  }
  if (hasData && (typeof data !== "object" || data === null || Array.isArray(data))) {
    res.status(400).json({ error: "data must be an object" }); return;
  }

  // Division reassignment (gap-fill for division-based visibility): settable
  // post-creation by anyone who can edit the document. NULL = shared Common.
  if (hasDivision) {
    if (division_id !== null) {
      const divIdNum = Number(division_id);
      if (!Number.isFinite(divIdNum)) {
        res.status(400).json({ error: "invalid_division_id" }); return;
      }
      const div = await req.tenantDb!.get<{ id: number; status: string }>(
        "SELECT id, status FROM divisions WHERE id = ?", [divIdNum],
      );
      if (!div || div.status !== "active") {
        res.status(400).json({ error: "invalid_division_id" }); return;
      }
    }
    const newDivisionId = division_id === null ? null : Number(division_id);
    if (newDivisionId !== doc.division_id) {
      await req.tenantDb!.run("UPDATE documents SET division_id = ? WHERE id = ?", [newDivisionId, id]);
      writeAudit(rawDb, {
        actorId: userId,
        actorType: "user",
        action: "document.division_change",
        tenantId: req.tenantId,
        module: "documents",
        entityType: "document",
        entityId: String(id),
        entityLabel: `${doc.document_number} — ${doc.title}`,
        targetType: "document",
        targetId: id,
        before: { division_id: doc.division_id },
        after: { division_id: newDivisionId, document_number: doc.document_number },
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      });
    }
    if (!hasData && !hasCategory) { res.json({ ok: true, division_id: newDivisionId }); return; }
  }

  // Category reassignment (Roadmap #12). Same gate as division: anyone who can
  // edit the document. NULL clears it.
  //
  // Note this can REMOVE the editor's own access, when they are category-scoped
  // and move a document out of their scope. That is deliberate and matches how
  // division reassignment already behaves — the alternative, refusing a move
  // that would hide the document from its mover, would make it impossible for a
  // scoped user to hand material over to a more restricted category, which is
  // the main thing this feature exists to do. canRead was already checked
  // above, so the move is authorised at the moment it is made.
  if (hasCategory) {
    if (category_id !== null) {
      const catIdNum = Number(category_id);
      if (!Number.isFinite(catIdNum)) {
        res.status(400).json({ error: "invalid_category_id" }); return;
      }
      const cat = await req.tenantDb!.get<{ id: number }>(
        "SELECT id FROM document_categories WHERE id = ?", [catIdNum],
      );
      if (!cat) {
        res.status(400).json({ error: "invalid_category_id" }); return;
      }
    }
    const newCategoryId = category_id === null ? null : Number(category_id);
    if (newCategoryId !== doc.category_id) {
      await req.tenantDb!.run("UPDATE documents SET category_id = ? WHERE id = ?", [newCategoryId, id]);
      writeAudit(rawDb, {
        actorId: userId,
        actorType: "user",
        action: "document.category_change",
        tenantId: req.tenantId,
        module: "documents",
        entityType: "document",
        entityId: String(id),
        entityLabel: `${doc.document_number} — ${doc.title}`,
        targetType: "document",
        targetId: id,
        before: { category_id: doc.category_id },
        after: { category_id: newCategoryId, document_number: doc.document_number },
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      });
    }
    if (!hasData) { res.json({ ok: true, category_id: newCategoryId }); return; }
  }

  try {
    // Fix 5: snapshot the pre-edit data for the audit trail.
    const beforeVersion = doc.current_version_id != null
      ? await req.tenantDb!.get<{ data_json: string }>(
          "SELECT data_json FROM document_versions WHERE id = ?",
          [doc.current_version_id],
        )
      : undefined;
    if (typeof change_reason !== "string" || !change_reason.trim()) {
      res.status(400).json({
        error: "change_reason_required",
        fields: ["change_reason"],
        message: "A change reason is required when editing document data.",
      }); return;
    }
    const result = await updateDocumentData(rawDb, req.tenantId!, userId, id, data as Record<string, unknown>, change_reason);
    writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      action: "document.data_edit",
      tenantId: req.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(id),
      entityLabel: `${doc.document_number} — ${doc.title}`,
      targetType: "document",
      targetId: id,
      before: beforeVersion ? JSON.parse(beforeVersion.data_json) : null,
      after: { document_number: doc.document_number, data },
      fieldChanges: [{ field: "product_hierarchy", old: "(previous)", new: "(updated)" }],
      reason: change_reason.trim(),
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    invalidateWhereUsedCache(req.tenantId!, id);
    // Country / content-type / brand can all have moved — every innovation
    // engine keyed on document metadata needs to re-run.
    void onDocumentEvent(rawDb, req.tenantId!, id, "metadata_changed");
    res.json(result);
  } catch (e) {
    if (e instanceof RequiredFieldsMissingError) { sendRequiredFieldsMissing(res, e); return; }
    if (e instanceof RelationalReferenceValidationError) {
      res.status(400).json({ status: 400, message: e.message, error: e.message });
      return;
    }
    res.status(400).json({ error: (e as Error).message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/parallel-status — parallel_review_assignments for the
// document's CURRENT stage and CURRENT round (migration 048). Read-only;
// returns { is_parallel: false } when the stage is a normal single-actor one.
// ---------------------------------------------------------------------------
router.get("/:id/parallel-status", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const stage = await req.tenantDb!.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) { res.status(500).json({ error: "stage_missing" }); return; }
  const status = await getParallelReviewStatus(req.tenantDb!, doc.id, stage);
  if (!status) {
    res.json({ is_parallel: false, stage_id: stage.id, assignments: [] });
    return;
  }
  // Whether THIS user still owes a decision — drives the "Submit Review" vs
  // "waiting" affordance on the detail page.
  const myPending = status.assignments.some(
    (a) => a.status === "pending" && userRoleIds.includes(a.role_id),
  );
  res.json({ ...status, my_decision_pending: myPending });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/available-transitions
// ---------------------------------------------------------------------------
router.get("/:id/available-transitions", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const list = await listAvailableTransitions(req.tenantDb!, userId, id);
  res.json(list);
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/transition-conditions — F7
//
// Why a transition is or is not offered. Separate from available-transitions
// because that endpoint answers "what can I do?" and this one answers "why
// can't I do the other thing?", which a reviewer looking at a document with
// fewer buttons than they expected genuinely needs.
// ---------------------------------------------------------------------------
router.get("/:id/transition-conditions", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  res.json({ transitions: await explainTransitionConditions(req.tenantDb!, id) });
});

// ---------------------------------------------------------------------------
// Data classification — F17
//
// GET  /:id/classification  — the current value plus a SUGGESTION and its reasons
// PATCH /:id/classification — apply a value
//
// Two calls rather than one auto-setting call, deliberately. A promotional piece
// silently marked 'public' by a heuristic is a disclosure risk; the same value
// applied by a person who saw the reasoning is a decision with a name against
// it. Nothing in the suggestion path writes the column.
// ---------------------------------------------------------------------------
router.get("/:id/classification", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const suggestion = await suggestClassification(req.tenantDb!, id);
  res.json({ ...suggestion, allowed: CLASSIFICATIONS });
});

router.patch("/:id/classification", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  // Same gate as any other metadata edit on the document: canEdit against the
  // document's CURRENT STAGE, or tenant-admin.
  const stage = await req.tenantDb!.get<StageRow>(
    "SELECT * FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  const mayEdit = stage ? await canEdit(req.tenantDb!, userRoleIds, stage) : false;
  if (!mayEdit && !(await isTenantAdmin(req.tenantDb!, userRoleIds))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const value = (req.body ?? {}).classification;
  if (!isValidClassification(value)) {
    res.status(400).json({
      error: "invalid_classification",
      message: `classification must be one of: ${CLASSIFICATIONS.join(", ")}`,
    });
    return;
  }

  const before = (doc as DocumentRow & { classification?: string }).classification ?? "internal";
  await req.tenantDb!.run("UPDATE documents SET classification = ? WHERE id = ?", [value, id]);
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.classification_change",
    tenantId: req.tenantId ?? null,
    module: "documents",
    entityType: "document",
    entityId: String(id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: id,
    before: { classification: before },
    after: { classification: value },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui",
  }).catch(() => undefined);
  res.json({ classification: value });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/ai-audit — F13
//
// Every AI interaction touching this document: the generation that produced it,
// plus every pre-check, review summary and chat turn run against it afterwards.
//
// Gated on canRead rather than tenant-admin, unlike the admin-wide log: someone
// who may read the document may know what an AI was asked about it. The row
// bodies (system prompts, which hold claim/PI text) stay behind the tenant-admin
// endpoint — this one returns the metadata list.
// ---------------------------------------------------------------------------
router.get("/:id/ai-audit", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  res.json({
    entries: await listAiAuditForDocument(rawDb, req.tenantId!, id),
    ai_generated: !!(doc as DocumentRow & { ai_generated?: boolean }).ai_generated,
    ai_generation_surface:
      (doc as DocumentRow & { ai_generation_surface?: string | null }).ai_generation_surface ?? null,
  });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/transition-candidates?transition_id=…
// Eligible assignees for the transition's TARGET stage: active holders of the
// target stage's owner_role_id within brand DAC scope, with active-delegation
// info. Returns [] when the target stage has no owner role.
// ---------------------------------------------------------------------------
router.get("/:id/transition-candidates", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const transitionId = Number(req.query.transition_id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!Number.isFinite(transitionId)) {
    res.status(400).json({ error: "transition_id is required" }); return;
  }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const transition = await req.tenantDb!.get<{ id: number; from_stage_id: number; to_stage_id: number; action_type: string; required_role_id: number | null }>(
    "SELECT id, from_stage_id, to_stage_id, action_type, required_role_id FROM transitions WHERE id = ?",
    [transitionId],
  );
  if (!transition || transition.from_stage_id !== doc.current_stage_id) {
    res.status(400).json({ error: "invalid_transition" }); return;
  }

  // Authorization: candidate lists contain internal user names/emails +
  // delegation metadata, so canRead alone is not enough. The caller must be
  // able to actually PERFORM this transition (own roles or borrowed via an
  // active delegation) — mirroring the check inside performTransition.
  const fromStage = await req.tenantDb!.get<{ id: number; owner_role_id: number | null }>(
    "SELECT id, owner_role_id FROM stages WHERE id = ?",
    [transition.from_stage_id],
  );
  if (!fromStage) { res.status(400).json({ error: "invalid_transition" }); return; }
  if (!(await canTransition({ tdb: req.tenantDb!, userRoleIds, fromStage, transition }))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const toStage = await req.tenantDb!.get<{ owner_role_id: number | null }>(
    "SELECT owner_role_id FROM stages WHERE id = ?",
    [transition.to_stage_id],
  );
  if (!toStage) { res.status(400).json({ error: "invalid_transition" }); return; }

  const candidates = await listTransitionCandidates(req.tenantDb!, doc, toStage.owner_role_id);
  res.json({
    action_type: transition.action_type,
    candidates,
    // The reviewer the dialog starts from (the only one, or who had this stage last for this brand); still changeable.
    suggested_id: await suggestTransitionAssignee(req.tenantDb!, transition.to_stage_id, doc.brand_id, candidates),
  });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/reassign-candidates
//
// Users eligible to take over the document AT ITS CURRENT STAGE — the list the
// "Reassign" action needs. Distinct from /transition-candidates, which answers
// "who should own it AFTER this transition" and therefore requires a
// transition_id. Both resolve their list through the same
// listTransitionCandidates() helper, so brand-DAC scope and delegation
// handling stay in one place.
// ---------------------------------------------------------------------------
router.get("/:id/reassign-candidates", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const stage = await req.tenantDb!.get<{ owner_role_id: number | null }>(
    "SELECT owner_role_id FROM stages WHERE id = ?",
    [doc.current_stage_id],
  );
  const candidates = stage
    ? await listTransitionCandidates(req.tenantDb!, doc, stage.owner_role_id)
    : [];
  res.json({
    candidates: candidates.filter((c) => c.id !== doc.assigned_user_id),
  });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/transition-precheck?transition_id=X — cheap,
// read-only replay of the SAME content gates performTransition enforces
// (CMS-164), so the frontend can reject an incomplete Draft the instant the
// user clicks a transition button, before the confirm dialog even opens —
// previously the check only ran after Confirm Transition was clicked deep
// inside the dialog, on the actual write.
// Mirrors performTransition's exact precedence: the admin-configured
// mid-pipeline gate (toStage.requires_assets/claims_before_entry) is
// checked first, since that's the one performTransition itself would throw
// first; the initial-stage (Draft) rule only applies when that one passes.
// ---------------------------------------------------------------------------
router.get("/:id/transition-precheck", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const transitionId = Number(req.query.transition_id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!Number.isFinite(transitionId)) {
    res.status(400).json({ error: "transition_id is required" }); return;
  }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const transition = await req.tenantDb!.get<{ id: number; from_stage_id: number; to_stage_id: number; action_type: string }>(
    "SELECT id, from_stage_id, to_stage_id, action_type FROM transitions WHERE id = ?",
    [transitionId],
  );
  if (!transition || transition.from_stage_id !== doc.current_stage_id) {
    res.status(400).json({ error: "invalid_transition" }); return;
  }
  const fromStage = await req.tenantDb!.get<{
    order_index: number; requires_mlr_checklist_complete: number;
    is_medical_review: number; is_legal_review: number; is_regulatory_review: number;
  }>(
    `SELECT order_index, requires_mlr_checklist_complete, is_medical_review, is_legal_review, is_regulatory_review
       FROM stages WHERE id = ?`, [transition.from_stage_id],
  );
  const toStage = await req.tenantDb!.get<{ requires_assets_before_entry: number; requires_claims_before_entry: number }>(
    "SELECT requires_assets_before_entry, requires_claims_before_entry FROM stages WHERE id = ?",
    [transition.to_stage_id],
  );
  if (!fromStage || !toStage) { res.status(400).json({ error: "invalid_transition" }); return; }

  // CMS-289: same rule performTransition enforces; empty when the gate is off or satisfied.
  const mlr_unchecked = fromStage.requires_mlr_checklist_complete === 1 && transition.action_type !== "send_back"
    ? await mlrGateUnchecked(req.tenantDb!, id, fromStage)
    : [];

  const assetFamilyCount = async () => (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(DISTINCT COALESCE(root_asset_id, id)) AS n FROM assets WHERE document_id = ?", [id],
  ))?.n ?? 0;
  const claimCount = async () => (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM document_claims WHERE document_id = ?", [id],
  ))?.n ?? 0;

  if (toStage.requires_assets_before_entry === 1 || toStage.requires_claims_before_entry === 1) {
    const missing_assets = toStage.requires_assets_before_entry === 1 && (await assetFamilyCount()) === 0;
    const missing_claims = toStage.requires_claims_before_entry === 1 && (await claimCount()) === 0;
    res.json({ missing_assets, missing_claims, mlr_unchecked });
    return;
  }
  if (fromStage.order_index === 0) {
    // CMS-178: the claim requirement only applies to promotional documents —
    // mirrors performTransition's own doc.content_type === "promotional" gate.
    res.json({
      missing_assets: (await assetFamilyCount()) !== 1,
      missing_claims: doc.content_type === "promotional" && (await claimCount()) === 0,
      mlr_unchecked,
    });
    return;
  }
  res.json({ missing_assets: false, missing_claims: false, mlr_unchecked });
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/transitions — perform transition
// (also accessible as /:id/transition, the spec's singular form)
//
// Body shape:
//   { transition_id, comment?, esignature?: { password, meaning, statement_text, intent } }
//   ("signing" is accepted as a legacy alias for "esignature".)
//
// When esignature is present we re-verify the session user's password
// (Part 11 §11.200 identity component) BEFORE entering the transition tx,
// so a wrong password never moves the document or writes any rows.
// ---------------------------------------------------------------------------
async function handlePerformTransition(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  // Brand-scope DAC: block transitions on documents outside the user's brand
  // scope before any work happens — performTransition only re-checks role grants,
  // not brand visibility, so the gate must live here.
  const txnDoc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!txnDoc) { res.status(404).json({ error: "not_found" }); return; }
  const txnUserId = req.session.userId!;
  const { effectiveRoleIds: txnRoleIds } = await resolveEffectiveRoles(req.tenantDb!, txnUserId);
  if (!(await canRead(req.tenantDb!, txnRoleIds, txnDoc, txnUserId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const body = (req.body ?? {}) as {
    transition_id?: unknown;
    comment?: unknown;
    assigned_user_id?: unknown;
    notification_user_ids?: unknown;
    esignature?: { password?: unknown; meaning?: unknown; statement_text?: unknown; intent?: unknown };
    signing?: { password?: unknown; meaning?: unknown; statement_text?: unknown; intent?: unknown };
  };
  const transition_id = body.transition_id;
  if (typeof transition_id !== "number" || !Number.isFinite(transition_id)) {
    res.status(400).json({ error: "transition_id is required" }); return;
  }
  const esig = body.esignature ?? body.signing;

  // Pre-flight password check (only when an eSignature payload is supplied).
  // Uses the SAME shared rate-limited verifier as /auth/verify-password so
  // this endpoint cannot be used as a brute-force oracle.
  if (esig) {
    const password = typeof esig.password === "string" ? esig.password : "";
    const outcome = await verifySessionPassword(
      rawDb,
      req.session.id,
      req.session.userId!,
      req.tenantId!,
      password,
    );
    if (!outcome.ok) { res.status(outcome.status).json({ error: outcome.error }); return; }
  }

  const signingCtx = esig
    ? {
        meaning: String(esig.meaning ?? "general"),
        statementText: String(esig.statement_text ?? ""),
        intent: (esig.intent ?? "approve") as "approve" | "reject" | "acknowledge",
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      }
    : undefined;

  try {
    const result = await performTransition(rawDb, req.tenantId!, req.session.userId!, {
      documentId: id,
      transitionId: transition_id,
      comment: typeof body.comment === "string" ? body.comment : undefined,
      signing: signingCtx,
      assignedUserId:
        typeof body.assigned_user_id === "number" && Number.isFinite(body.assigned_user_id)
          ? body.assigned_user_id
          : null,
      notificationUserIds: Array.isArray(body.notification_user_ids)
        ? body.notification_user_ids.filter((recipientId): recipientId is number =>
          typeof recipientId === "number" && Number.isFinite(recipientId),
        )
        : undefined,    
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });

    // Post-commit, best-effort watermarking. The transition has already
    // succeeded; watermark failures are logged and stored per-asset, never
    // bubble back to the client as a transition error. See
    // services/assetWatermarkRunner.ts for the rationale.
    if (result.approvalCode) {
      const toStage = await req.tenantDb!.get<{ applies_watermark: number }>(
        "SELECT applies_watermark FROM stages WHERE id = ?",
        [result.toStageId],
      );
      if (toStage?.applies_watermark === 1) {
        const code = await req.tenantDb!.get<{ code: string; issued_at: string; expiry_date: string | null }>(
          "SELECT code, issued_at, expiry_date FROM approval_codes WHERE id = ?",
          [result.approvalCodeId!],
        );
        if (code) {
          const docExpiry = await req.tenantDb!.get<{ expires_at: string | null }>(
            "SELECT expires_at FROM documents WHERE id = ?",
            [id],
          );
          try {
            await watermarkDocumentAssets(req.tenantId!, id, {
              approvalCode: code.code,
              issuedAt: code.issued_at,
              expiryDate: code.expiry_date ?? docExpiry?.expires_at ?? null,
            });
          } catch (e) {
            // Already logged per-asset; this catch only fires on a runner-level
            // failure (e.g. DB read of asset list). Still non-fatal.
            req.log?.error({ err: (e as Error).message }, "watermark runner failed");
          }
        }
      }

      // Roadmap #87 — embed the approval code, brand and country into the
      // approved PDF's own document properties.
      //
      // AFTER the watermark block on purpose, and awaited-watermark-then-this
      // rather than in parallel: the watermark pass loads the ORIGINAL asset
      // and re-saves it to watermarked_file_path, so metadata written first
      // would not reach the file that actually gets distributed.
      // embedApprovalMetadata resolves the distributed copy for exactly that
      // reason (see resolvePdfPath).
      //
      // FIRE-AND-FORGET, matching the `void writeAudit(...)` /
      // `void logActivity(...)` convention used throughout this file. The
      // transition committed inside performTransition before this line ran, so
      // nothing here can roll it back — and the .catch() is belt-and-braces
      // over a function that already contracts never to reject, so a metadata
      // problem can never surface as a failed approval.
      void embedApprovalMetadata(req.tenantId!, id, result.approvalCode).catch((e) =>
        req.log?.error(
          { err: (e as Error).message, documentId: id },
          "pdf metadata embed failed",
        ),
      );
    }

    // Expiry (approved_at / expires_at / calendar / notification reset) is now
    // written INSIDE the performTransition transaction (services/document.ts,
    // step 4b) so approval, approval code, and expiry commit atomically — a
    // document can never end up approved with a NULL expires_at.
    if (result.approvalCode) {
      // Step 17: Supersede trigger — if this newly-approved document has a
      // parent_document_id (i.e. it was created via Restart Approval Workflow),
      // mark the parent as Superseded by writing superseded_at = now.
      // Best-effort: a failure here is logged but never blocks the response.
      try {
        const justApprovedDoc = await req.tenantDb!.get<{ parent_document_id: number | null }>(
          "SELECT parent_document_id FROM documents WHERE id = ?",
          [id],
        );
        if (justApprovedDoc?.parent_document_id != null) {
          await req.tenantDb!.run(
            "UPDATE documents SET superseded_at = ? WHERE id = ? AND superseded_at IS NULL",
            [new Date().toISOString(), justApprovedDoc.parent_document_id],
          );
        }
      } catch (e) {
        req.log?.error({ err: (e as Error).message }, "restart: failed to write superseded_at on parent");
      }
    }

    // -----------------------------------------------------------------------
    // Step 15 — fire-and-forget email notifications (Scope A)
    //   - forward / send_back -> notify role-holders for to/from stage
    //   - approval_issued      -> notify creator + signing reviewer
    // setImmediate so any disk/render error never bubbles back to the client.
    // -----------------------------------------------------------------------
    setImmediate(() => {
      void (async () => {
        try {
          // Who is told, and what: the shared rule (also used by the bulk
          // transition digest). Null for a parallel-review decision that did
          // not move the document — announcing a transition then would send
          // the next stage's role-holders to a document still in review.
          const tdb = req.tenantDb!;

          const transition = await tdb.get<{
            id: number; from_stage_id: number; to_stage_id: number; action_type: string;
          }>("SELECT id, from_stage_id, to_stage_id, action_type FROM transitions WHERE id = ?", [transition_id]);
          if (!transition) return;
          const doc = await tdb.get<{
            id: number; document_number: string; title: string; created_by: number | null;
            assigned_user_id: number | null;
            brand_id: number | null; division_id: number | null;
            content_type: "promotional" | "non_promotional";
          }>(
            `SELECT id, document_number, title, created_by, assigned_user_id,
                    brand_id, division_id, content_type
               FROM documents WHERE id = ?`,
            [id],
          );
          if (!doc) return;
          const fromStage = await tdb.get<{ name: string; owner_role_id: number | null }>(
            "SELECT name, owner_role_id FROM stages WHERE id = ?", [transition.from_stage_id]);
          const toStage = await tdb.get<{ name: string; owner_role_id: number | null }>(
            "SELECT name, owner_role_id FROM stages WHERE id = ?", [transition.to_stage_id]);
          if (!fromStage || !toStage) return;
          const actor = await userById(tdb, req.session.userId!);

          const baseCtx: NotificationContext = {
            document_number: doc.document_number,
            document_title: doc.title,
            from_stage: fromStage.name,
            to_stage: toStage.name,
            current_stage: toStage.name,
            actor_name: actor?.name ?? actor?.email ?? "A reviewer",
            comment: typeof body.comment === "string" && body.comment.trim() ? body.comment.trim() : undefined,
            document_url: buildDocumentUrl(doc.id),
          };

          const isSendBack = transition.action_type === "send_back";
          const stageEvent: EventType = isSendBack
            ? "stage_transition_sendback"
            : "stage_transition_forward";

          // Stage-transition notification. Named people (assignee, the
          // person who last worked the stage, the creator) are notified
          // directly; a role-wide fan-out is only the fallback, and it is
          // narrowed to users within the document's brand / division /
          // content-type scope so other divisions never receive it.
          let stageRecipients: number[];
          if (isSendBack) {
            const worker = await lastStageWorker(tdb, doc.id, transition.to_stage_id);
            const named = worker != null
              ? [worker]
              : await scopedRoleRecipients(tdb, doc, toStage.owner_role_id);
            stageRecipients = dedupeRecipientIds([...named, doc.created_by ?? null])
              .filter((uid) => uid !== req.session.userId);
          } else {
            stageRecipients = result.notificationUserIds.length > 0
              ? result.notificationUserIds
              : doc.assigned_user_id
                ? [doc.assigned_user_id]
                : await scopedRoleRecipients(tdb, doc, toStage.owner_role_id);
          }

          if (stageRecipients.length > 0) {
            void sendNotification({
              tenant_id: req.tenantId!,
              event_type: stageEvent,
              document_id: doc.id,
              recipient_user_ids: stageRecipients,
              context: baseCtx,
            }).catch((err) => req.log?.error({ err: (err as Error).message }, "stage notification dispatch failed"));
          }

          // Approval-issued notification (independent of stage event)
          if (result.approvalCode) {
            const code = await tdb.get<{ code: string; issued_at: string; expiry_date: string | null }>(
              "SELECT code, issued_at, expiry_date FROM approval_codes WHERE id = ?",
              [result.approvalCodeId!],
            );
            const docExpiry = await tdb.get<{ expires_at: string | null }>(
              "SELECT expires_at FROM documents WHERE id = ?",
              [doc.id],
            );
            const approvalRecipients = dedupeRecipientIds([
              doc.created_by ?? null,
              req.session.userId!, // the signing reviewer
            ]);
            if (approvalRecipients.length > 0) {
              void sendNotification({
                tenant_id: req.tenantId!,
                event_type: "approval_issued",
                document_id: doc.id,
                recipient_user_ids: approvalRecipients,
                context: {
                  ...baseCtx,
                  approval_code: code?.code ?? result.approvalCode,
                  approval_issued_at: code?.issued_at ?? undefined,
                  expiry_date: code?.expiry_date ?? docExpiry?.expires_at ?? undefined,
                },
              }).catch((err) => req.log?.error({ err: (err as Error).message }, "approval notification dispatch failed"));
            }
          }
        } catch (e) {
          req.log?.error({ err: (e as Error).message }, "notification dispatch failed");
        }
      })();
    });

    invalidateWhereUsedCache(req.tenantId!, id);
    void onDocumentEvent(rawDb, req.tenantId!, id, "transitioned");

    // AI Feature 2 — optional automatic pre-review on entry to a review stage.
    // Fire-and-forget, same discipline as onDocumentEvent above: it is off by
    // default per tenant, it no-ops without an API key, and it can never
    // delay or fail the transition the reviewer just performed. A partial
    // parallel outcome is not a stage move, so it does not trigger one.
    if (result.parallel?.status !== "partial") {
      void maybeRunAutoPrecheck(rawDb, req.tenantId!, id, result.toStageId, req.session.userId!);
      // AI Feature 5 — the reviewer briefing is only useful if it describes the
      // version now in front of the reviewer, so it is refreshed on every stage
      // move. Same fire-and-forget contract: never blocks the transition.
      void refreshReviewSummarySafely(rawDb, req.tenantId!, id, result.toStageId);
    }

    // Mission Control activity feed (Innovation Feature 6). A partial parallel
    // outcome is NOT a stage move — the document did not go anywhere — so it
    // is not fed as one, for the same reason the notification block above
    // returns early on it.
    if (result.parallel?.status !== "partial") {
      void (async () => {
        const toStage = await req.tenantDb!.get<{ name: string; issues_approval_code: number }>(
          "SELECT name, issues_approval_code FROM stages WHERE id = ?", [result.toStageId],
        );
        // PerformTransitionResult carries only toStageId; the stage the
        // document came FROM is the one captured on txnDoc before the move.
        const fromStage = await req.tenantDb!.get<{ name: string; order_index: number }>(
          "SELECT name, order_index FROM stages WHERE id = ?", [txnDoc.current_stage_id],
        );
        const toOrder = await req.tenantDb!.get<{ order_index: number }>(
          "SELECT order_index FROM stages WHERE id = ?", [result.toStageId],
        );
        const isSendBack = fromStage != null && toOrder != null
          && toOrder.order_index < fromStage.order_index;
        const withdrawn = await isDocumentWithdrawn(req.tenantDb!, {
          current_stage_id: result.toStageId,
        });

        const eventType = withdrawn ? "document_withdrawn"
          : toStage?.issues_approval_code === 1 ? "document_approved"
          : isSendBack ? "document_rejected"
          : "document_transitioned";

        void logActivity(rawDb, {
          tenantId: req.tenantId!,
          eventType,
          actorUserId: req.session.userId!,
          documentId: id,
          documentTitle: `${txnDoc.document_number} — ${txnDoc.title}`,
          eventData: {
            from_stage: fromStage?.name ?? null,
            to_stage: toStage?.name ?? null,
            approval_code: result.approvalCode ?? null,
          },
        });

        if (result.esignatureId != null) {
          void logActivity(rawDb, {
            tenantId: req.tenantId!,
            eventType: "esignature_applied",
            actorUserId: req.session.userId!,
            documentId: id,
            documentTitle: `${txnDoc.document_number} — ${txnDoc.title}`,
            eventData: { esignature_id: result.esignatureId, stage: toStage?.name ?? null },
          });
        }
      })().catch(() => { /* the feed is decoration; never surface its errors */ });
    }

    res.status(200).json(result);
  } catch (e) {
    if (e instanceof FairBalanceViolationError) {
      res.status(400).json({
        error: "fair_balance_violation",
        message: e.message,
        violations: e.violations,
      });
      return;
    }
    // Roadmap #28: ISI/PI linkage gate. Its own error shape, alongside Fair
    // Balance's rather than folded into it, so the client can render the two
    // specific remedies (link the PI/ISI, substantiate these claims).
    if (e instanceof IsiPiLinkageError) {
      res.status(400).json({
        error: "isi_pi_linkage_violation",
        message: e.message,
        violation: e.violation,
      });
      return;
    }
    // Step 21: content-gate violation. Distinct shape so the client can render
    // the "Content Incomplete" dialog with per-check guidance.
    if (e instanceof PreTransitionValidationError) {
      res.status(400).json({
        error: "pre_transition_validation_failed",
        details: e.details,
      });
      return;
    }
    if (e instanceof AssigneeRequiredError) {
      res.status(400).json({ error: "assignee_required" }); return;
    }
    if (e instanceof InvalidAssigneeError) {
      res.status(400).json({ error: "invalid_assignee", message: e.message }); return;
    }
    if (e instanceof LegalHoldError) {
      res.status(423).json({
        error: "legal_hold",
        message: e.message,
        hold: { name: e.holdName, reason: e.holdReason },
      });
      return;
    }
    if (e instanceof TransitionConflictError) { res.status(409).json({ error: e.message }); return; }
    if (e instanceof TransitionForbiddenError) { res.status(403).json({ error: e.message }); return; }
    if (e instanceof TransitionValidationError) { res.status(400).json({ error: e.message }); return; }
    res.status(500).json({ error: (e as Error).message });
  }
}
router.post("/:id/transitions", handlePerformTransition);
router.post("/:id/transition", handlePerformTransition);

// ---------------------------------------------------------------------------
// POST /api/documents/:id/rewatermark — operator-only (tenant admin) retry of
// the watermark runner for an approved document. Fail-closed serving returns
// 409 watermark_pending for locked assets missing a watermarked file; this
// endpoint is the recovery path. Idempotent: already-stamped (locked +
// watermarked) assets are skipped by the runner.
router.post("/:id/rewatermark", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  if (await blockedByLegalHold(req, res, id)) return;

  // The document must actually be approved with an issued approval code —
  // the watermark stamp embeds the code, so there is nothing to stamp before
  // approval.
  const code = await req.tenantDb!.get<{ code: string; issued_at: string; expiry_date: string | null }>(
    `SELECT code, issued_at, expiry_date FROM approval_codes
      WHERE document_id = ? ORDER BY issued_at DESC, id DESC LIMIT 1`,
    [id],
  );
  if (!code) { res.status(409).json({ error: "document_not_approved" }); return; }

  // Clear is_locked ONLY on failed rows (locked + no watermarked file + an
  // error trail) so the runner re-attempts them; successfully stamped assets
  // stay locked and are skipped.
  await req.tenantDb!.run(
    `UPDATE assets SET is_locked = 0
      WHERE document_id = ? AND is_locked = 1
        AND watermarked_file_path IS NULL AND watermark_error IS NOT NULL`,
    [id],
  );

  try {
    const result = await watermarkDocumentAssets(req.tenantId!, id, {
      approvalCode: code.code,
      issuedAt: code.issued_at,
      expiryDate: code.expiry_date ?? doc.expires_at ?? null,
    });
    res.json({ ok: true, ...result });
  } catch (e) {
    req.log?.error({ err: (e as Error).message }, "rewatermark runner failed");
    res.status(500).json({ error: "rewatermark_failed" });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/documents/:id/pi-link — Roadmap #22
//
// Declares which Prescribing Information document this promotional material
// relies on (documents.pi_document_id, migration 068), or clears it with null.
//
// A dedicated small endpoint rather than a field on the document's `data`
// payload: `data` is the per-object-type custom field bag validated against
// field_definitions, and this is a structural FK on the documents table that
// every tenant has whether or not their admin configured a field for it. It is
// also the anchor the cascade queries, so it should not be reachable only
// through a schema an admin can delete.
//
// Gated on canEdit, not canRead: re-pointing a document at a different label is
// a content decision about that document.
// ---------------------------------------------------------------------------
router.patch("/:id/pi-link", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const stage = await req.tenantDb!.get<StageRow>(
    "SELECT * FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  if (!stage || !(await canEdit(req.tenantDb!, userRoleIds, stage))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  if (await blockedByLegalHold(req, res, id)) return;
  // Same lock the claim-link routes apply (CMS-277 D277-2).
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }

  const body = (req.body ?? {}) as { pi_document_id?: unknown };
  const raw = body.pi_document_id;
  let piDocumentId: number | null;
  if (raw === null) {
    piDocumentId = null;
  } else if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    piDocumentId = raw;
  } else {
    res.status(400).json({ error: "pi_document_id must be a positive integer or null" });
    return;
  }

  const previous = doc.pi_document_id ?? null;
  try {
    await setDocumentPiLink(req.tenantDb!, id, piDocumentId);
  } catch (e) {
    if (e instanceof PiLinkError) {
      if (e.code === "pi_brand_mismatch") {
        res.status(400).json({
          error: "The selected Prescribing Information belongs to a different brand than this document.",
          code: e.code,
        });
        return;
      }
      res.status(e.code === "pi_not_found" ? 400 : 404).json({ error: e.code });
      return;
    }
    throw e;
  }

  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.pi_link",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: id,
    before: { pi_document_id: previous },
    after: { pi_document_id: piDocumentId },
    fieldChanges: [{
      field: "pi_document_id",
      old: previous === null ? null : String(previous),
      new: piDocumentId === null ? null : String(piDocumentId),
    }],
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);

  const row = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  res.json({
    document_id: id,
    pi_document_id: piDocumentId,
    needs_re_review: row?.needs_re_review ?? 0,
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/documents/:id/disable-status — tenant-admin-only visibility
// toggle (CMS-87). Independent of stage/workflow: disabling never touches
// current_stage_id, transitions, or locks -- it only hides the document from
// every non-admin read surface (list, My Tasks, search, insights, direct
// detail access; see canReadNormal / buildVisibilityPredicate). Documents
// default to enabled; only an explicit admin action disables one.
// ---------------------------------------------------------------------------
router.patch("/:id/disable-status", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }

  const body = (req.body ?? {}) as { is_disabled?: unknown };
  if (typeof body.is_disabled !== "boolean") {
    res.status(400).json({ error: "is_disabled must be a boolean" }); return;
  }
  const nextValue = body.is_disabled ? 1 : 0;
  // Disabling a document hides it from every list — an archive in all but
  // name — so it is blocked while a legal hold is in force.
  if (nextValue === 1 && await isUnderLegalHold(rawDb, req.tenantId!, "document", id)) {
    res.status(423).json({ error: "legal_hold", message: "This document is under an active legal hold." });
    return;
  }
  if (doc.is_disabled !== nextValue) {
    await req.tenantDb!.run("UPDATE documents SET is_disabled = ? WHERE id = ?", [nextValue, id]);

    const userId = req.session.userId!;
    writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      action: nextValue === 1 ? "document.disable" : "document.enable",
      tenantId: req.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(id),
      entityLabel: `${doc.document_number} — ${doc.title}`,
      targetType: "document",
      targetId: id,
      before: { is_disabled: doc.is_disabled },
      after: { is_disabled: nextValue, document_number: doc.document_number },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch((err) => {
      req.log.warn({ err: (err as Error).message, documentId: id }, "audit write failed");
    });
  }

  const updated = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  res.json(updated);
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/related-data — aggregated reference names for the
// detail page (brand, molecule, therapy area, country, owner role, stage,
// lifecycle, creator, full stage list, stage-entered timestamps for SLA, and
// any approval code stamped on the document). One round-trip for the page.
// ---------------------------------------------------------------------------
router.get("/:id/related-data", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // F1 — metadata companion endpoints are hidden from External Designers even
  // for their assigned documents; the restricted view exposes assets and
  // annotations only. (canRead already denies unassigned docs.)
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const brand = doc.brand_id
    ? await req.tenantDb!.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id])
    : null;
  const molecule = doc.molecule_id
    ? await req.tenantDb!.get<{ inn_name: string; atc_code: string | null }>(
        "SELECT inn_name, atc_code FROM molecules WHERE id = ?", [doc.molecule_id],
      )
    : null;
  const therapy = doc.therapy_area_id
    ? await req.tenantDb!.get<{ name: string }>("SELECT name FROM therapy_areas WHERE id = ?", [doc.therapy_area_id])
    : null;
  const country = doc.target_country && countryCodeVariants(doc.target_country).length > 0
    ? await req.tenantDb!.get<{ country_code: string; country_name: string | null }>(
        // M13 — either spelling; the row under the canonical code first.
        `SELECT country_code, country_name FROM countries_in_scope
          WHERE country_code IN (${countryCodeVariants(doc.target_country).map(() => "?").join(",")})
          ORDER BY (country_code = ?) DESC, id ASC LIMIT 1`,
        [...countryCodeVariants(doc.target_country), canonicalCountryCode(doc.target_country)],
      )
    : null;
  // Step 23 / Step 26b: SKU is now multi-select. Read the full id array from
  // the current version's data_json["sku"] and bulk-fetch all sku rows;
  // legacy scalar payloads (pre-Step-26b) are coerced to a 1-element array.
  // `sku` (singular, first element) preserved for back-compat with any caller
  // still reading the old shape; `skus` is the new canonical array.
  type SkuDetail = {
    id: number; code: string; label: string;
    strength: string | null; dosage_form: string | null; pack_size: string | null;
  };
  const versionDataJson = doc.current_version_id
    ? await req.tenantDb!.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id])
    : null;
  let skuRawIds: number[] = [];
  if (versionDataJson?.data_json) {
    try {
      const parsed = JSON.parse(versionDataJson.data_json) as Record<string, unknown>;
      const raw = parsed?.["sku"];
      const arr: unknown[] = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
      skuRawIds = arr.map((x) => Number(x)).filter((n) => Number.isFinite(n));
    } catch { skuRawIds = []; }
  }
  // Fallback to denorm column when data_json absent (e.g. pre-Step-23 docs)
  if (skuRawIds.length === 0 && doc.sku_id) skuRawIds = [doc.sku_id];
  let skus: SkuDetail[] = [];
  if (skuRawIds.length > 0) {
    const placeholders = skuRawIds.map(() => "?").join(",");
    const rows = await req.tenantDb!.all<SkuDetail>(
      `SELECT id, code, label, strength, dosage_form, pack_size
         FROM skus WHERE id IN (${placeholders})`,
      skuRawIds,
    );
    // Preserve user-selected order
    const byId = new Map(rows.map((r) => [r.id, r]));
    skus = skuRawIds.map((id) => byId.get(id)).filter((x): x is SkuDetail => x != null);
  }
  const sku: SkuDetail | null = skus[0] ?? null;
  const stage = await req.tenantDb!.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  const ownerRole = stage?.owner_role_id
    ? await req.tenantDb!.get<{ name: string | null }>("SELECT name FROM roles WHERE id = ?", [stage.owner_role_id])
    : null;
  const lifecycle = await req.tenantDb!.get<{ id: number; name: string }>(
    "SELECT id, name FROM lifecycles WHERE id = ?", [doc.lifecycle_id],
  );
  const objectType = await req.tenantDb!.get<{ id: number; name: string; slug: string; id_prefix: string }>(
    "SELECT id, name, slug, id_prefix FROM object_types WHERE id = ?", [doc.object_type_id],
  );
  const creator = await req.tenantDb!.get<{ name: string | null; email: string }>(
    "SELECT name, email FROM users WHERE id = ?", [doc.created_by],
  );
  const allStages = await req.tenantDb!.all<StageRow>(
    "SELECT * FROM stages WHERE lifecycle_id = ? ORDER BY order_index ASC",
    [doc.lifecycle_id],
  );
  const stageEntries = await req.tenantDb!.all<{ to_stage_id: number; performed_at: string }>(
    `SELECT to_stage_id, MAX(performed_at) AS performed_at
       FROM document_transitions
      WHERE document_id = ? AND parallel_assignment_id IS NULL
      GROUP BY to_stage_id`,
    [id],
  );

  // stages_visited: every stage this document has ever sat in (including the
  // current one), ordered by first-arrival timestamp. Drives the stepper's
  // "visited" state so send-back flows render the higher stages as visited.
  //
  // Two simple SELECTs + JS merge: node-sql-parser's PostgreSQL dialect rejects
  // UNION / derived-table shapes (and also alias `AS at`, since AT is reserved).
  // tenantDb refuses unparseable SQL (fail-closed).
  const fromVisited = await req.tenantDb!.all<{ stage_id: number | null; ts: string }>(
    `SELECT from_stage_id AS stage_id, performed_at AS ts
       FROM document_transitions WHERE document_id = ?`,
    [id],
  );
  const toVisited = await req.tenantDb!.all<{ stage_id: number | null; ts: string }>(
    `SELECT to_stage_id AS stage_id, performed_at AS ts
       FROM document_transitions WHERE document_id = ?`,
    [id],
  );
  const firstAtByStage = new Map<number, string>();
  for (const r of [...fromVisited, ...toVisited]) {
    if (r.stage_id == null) continue;
    const prev = firstAtByStage.get(r.stage_id);
    if (prev == null || r.ts < prev) firstAtByStage.set(r.stage_id, r.ts);
  }
  const visitedRows = [...firstAtByStage.entries()]
    .map(([stage_id, first_at]) => ({ stage_id, first_at }))
    .sort((a, b) => (a.first_at < b.first_at ? -1 : a.first_at > b.first_at ? 1 : 0));
  const visitedSet = new Set<number>(visitedRows.map((r) => r.stage_id));
  visitedSet.add(doc.current_stage_id);
  const stages_visited = Array.from(visitedSet);

  // stages_rejected_from: stages whose ONLY visits were as the origin of a
  // send-back (a transition whose destination has a lower order_index than the
  // origin). The stepper paints these amber/X to avoid the misleading green
  // checkmark that would otherwise suggest the stage was passed/approved.
  // If a stage was *also* eventually moved forward from, it's no longer
  // "currently rejected" — exclude it so the green check returns.
  const backwardRows = await req.tenantDb!.all<{ stage_id: number }>(
    `SELECT DISTINCT dt.from_stage_id AS stage_id
       FROM document_transitions dt
       JOIN stages sf ON sf.id = dt.from_stage_id
       JOIN stages st ON st.id = dt.to_stage_id
      WHERE dt.document_id = ?
        AND st.order_index < sf.order_index`,
    [id],
  );
  const forwardRows = await req.tenantDb!.all<{ stage_id: number }>(
    `SELECT DISTINCT dt.from_stage_id AS stage_id
       FROM document_transitions dt
       JOIN stages sf ON sf.id = dt.from_stage_id
       JOIN stages st ON st.id = dt.to_stage_id
      WHERE dt.document_id = ?
        AND st.order_index > sf.order_index`,
    [id],
  );
  const forwardSet = new Set(forwardRows.map((r) => r.stage_id));
  const stages_rejected_from = backwardRows
    .map((r) => r.stage_id)
    .filter((sid) => !forwardSet.has(sid) && sid !== doc.current_stage_id);
  const approvalCode = await req.tenantDb!.get<{ code: string; issued_at: string; expiry_date: string | null }>(
    `SELECT code, issued_at, expiry_date FROM approval_codes
      WHERE document_id = ? ORDER BY issued_at DESC LIMIT 1`,
    [id],
  );
  // CMS-92: master-data document state (Draft/In Review/Approved/...), mapped
  // from the current stage via stages.document_state_id — distinct from the
  // workflow stage name, same lookup the documents list already uses.
  const docState = await req.tenantDb!.get<{ id: number; name: string; slug: string; color: string }>(
    `SELECT ds.id, ds.name, ds.slug, ds.color
       FROM document_states ds
       JOIN stages s ON s.document_state_id = ds.id
      WHERE s.id = ? AND ds.status = 'active'`,
    [doc.current_stage_id],
  );

  res.json({
    brand_name: brand?.name ?? null,
    molecule_name: molecule
      ? (molecule.atc_code ? `${molecule.inn_name} (${molecule.atc_code})` : molecule.inn_name)
      : null,
    therapy_area_name: therapy?.name ?? null,
    country_code: country?.country_code ?? doc.target_country ?? null,
    country_name: country?.country_name ?? null,
    sku: sku ?? null,
    skus,
    owner_role_name: ownerRole?.name ?? null,
    current_stage: stage,
    document_state: docState ?? null,
    lifecycle,
    object_type: objectType,
    creator_name: creator?.name ?? creator?.email ?? null,
    stages: allStages,
    stages_visited,
    stages_rejected_from,
    stage_entered_at: stageEntries.reduce<Record<number, string>>((acc, r) => {
      acc[r.to_stage_id] = r.performed_at; return acc;
    }, {}),
    approval_code: approvalCode
      ? {
          ...approvalCode,
          // Prefer code.expiry_date; fall back to document auto-computed expiry
          // so approved content always shows the 1-year expiry.
          expiry_date: approvalCode.expiry_date ?? doc.expires_at ?? null,
        }
      : null,
  });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/esignatures — list signatures for the detail page
// ---------------------------------------------------------------------------
router.get("/:id/esignatures", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // F1 — metadata companion endpoints are hidden from External Designers even
  // for their assigned documents; the restricted view exposes assets and
  // annotations only. (canRead already denies unassigned docs.)
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const rows = await req.tenantDb!.all(
    `SELECT id, signer_name_snapshot, signer_email_snapshot, meaning, statement_text,
            binding_hash, intent, ip_address, user_agent, signed_at
       FROM esignatures WHERE document_id = ? ORDER BY signed_at ASC`,
    [id],
  );
  res.json(rows);
});

// ---------------------------------------------------------------------------
// GET/POST /api/documents/:id/comments — document-level comments with @mentions
// ---------------------------------------------------------------------------
router.get("/:id/comments", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  // External designers get the restricted view (detail+assets+annotations only).
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const rows = await req.tenantDb!.all(
    `SELECT c.id, c.user_id, c.body, c.mentions_json, c.created_at,
            (SELECT COALESCE(NULLIF(TRIM(u.display_name), ''), u.name) FROM users u WHERE u.id = c.user_id) AS author_name,
            (SELECT u.email FROM users u WHERE u.id = c.user_id) AS author_email
       FROM document_comments c
      WHERE c.document_id = ?
      ORDER BY c.created_at ASC, c.id ASC`,
    [id],
  );
  res.json(rows);
});

router.post("/:id/comments", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }

  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const body = (req.body ?? {}) as { body?: unknown };
  const text = typeof body.body === "string" ? body.body.trim() : "";
  if (!text) { res.status(400).json({ error: "body is required" }); return; }
  if (text.length > 5000) { res.status(400).json({ error: "body too long (max 5000 chars)" }); return; }

  // Mentions are server-authoritative: derived exclusively from @[Name](id)
  // tokens present in the body. A client-supplied mentions[] array is ignored,
  // so no one can trigger notifications to users not visibly mentioned.
  const mentionIds = [...new Set(
    [...text.matchAll(/@\[[^\]]+\]\((\d+)\)/g)].map((m) => Number(m[1])).filter((n) => Number.isFinite(n) && n > 0),
  )];
  if (mentionIds.length > 20) { res.status(400).json({ error: "too many mentions (max 20)" }); return; }

  // Validate every mentioned user is an active user in this tenant.
  let validMentions: number[] = [];
  if (mentionIds.length > 0) {
    const placeholders = mentionIds.map(() => "?").join(",");
    const found = await req.tenantDb!.all<{ id: number }>(
      `SELECT id FROM users WHERE id IN (${placeholders}) AND status = 'active'`,
      mentionIds,
    );
    const foundIds = new Set(found.map((r) => r.id));
    const missing = mentionIds.filter((m) => !foundIds.has(m));
    if (missing.length > 0) {
      res.status(400).json({ error: "mentions contain unknown or inactive users" }); return;
    }
    validMentions = mentionIds;
  }

  const result = await req.tenantDb!.run(
    "INSERT INTO document_comments (document_id, user_id, body, mentions_json) VALUES (?, ?, ?, ?)",
    [id, req.session.userId!, text, JSON.stringify(validMentions)],
  );
  const commentId = Number(result.lastInsertRowid);
  void writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "document.comment",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: id,
    after: { document_id: id, comment_id: commentId, body: text.slice(0, 500) },
    fieldChanges: [{ field: "comment", old: null, new: text.slice(0, 200) }],
    reason: "comment added",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);
  const row = await req.tenantDb!.get(
    `SELECT c.id, c.user_id, c.body, c.mentions_json, c.created_at,
            (SELECT COALESCE(NULLIF(TRIM(u.display_name), ''), u.name) FROM users u WHERE u.id = c.user_id) AS author_name,
            (SELECT u.email FROM users u WHERE u.id = c.user_id) AS author_email
       FROM document_comments c WHERE c.id = ?`,
    [commentId],
  );

  // Post-commit, best-effort notifications to mentioned users (never the author).
  const notifyIds = validMentions.filter((m) => m !== req.session.userId);
  if (notifyIds.length > 0) {
    const author = await req.tenantDb!.get<{ name: string | null; email: string }>(
      "SELECT COALESCE(NULLIF(TRIM(display_name), ''), name) AS name, email FROM users WHERE id = ?",
      [req.session.userId!],
    );
    const actorName = author?.name ?? author?.email ?? "A colleague";
    // Strip @[Name](id) markup down to @Name for the email body.
    const plainBody = text.replace(/@\[([^\]]+)\]\(\d+\)/g, "@$1");
    // In-app bell hint is created inside sendNotification for each recipient.
    void sendNotification({
      tenant_id: req.session.tenantId!,
      event_type: "comment_mention",
      document_id: id,
      recipient_user_ids: notifyIds,
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        actor_name: actorName,
        comment_body: plainBody.slice(0, 500),
      },
    }).catch(() => { /* best effort */ });
  }

  void logActivity(rawDb, {
    tenantId: req.tenantId!,
    eventType: "comment_added",
    actorUserId: req.session.userId!,
    documentId: id,
    documentTitle: `${doc.document_number} — ${doc.title}`,
    // Mention markup (@[Name](id)) is flattened so the feed reads as prose.
    eventData: { excerpt: text.replace(/@\[([^\]]+)\]\(\d+\)/g, "@$1").slice(0, 200) },
  });
  res.status(201).json(row);
});

// ---------------------------------------------------------------------------
// GET/POST/DELETE /api/documents/:id/claims  (Step 13)
// ---------------------------------------------------------------------------
// Claim linking core — shared by POST /:id/claims and POST /:id/claim-anchors.
type PairedSafetyRow = { safety_claim_id: number; claim_text: string; approval_status: string };
interface ClaimLinkResult {
  autoLinked: { safety_claim_id: number; claim_text: string }[];
  skippedAlreadyLinked: { safety_claim_id: number; claim_text: string }[];
  skippedNotApproved: { safety_claim_id: number; claim_text: string }[];
}
class ClaimAlreadyLinkedError extends Error {}

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  return err?.code === "23505" || /UNIQUE|duplicate key/i.test(err?.message ?? "");
}

/**
 * Insert the document_claims link, mirror library-level PI-section
 * substantiation to document scope, and auto-link approved paired safety
 * claims (Fair Balance). Throws ClaimAlreadyLinkedError on a duplicate
 * primary link.
 */
async function linkClaimToDocument(
  req: Request,
  documentId: number,
  claimId: number,
  pairedSafety: PairedSafetyRow[],
): Promise<ClaimLinkResult> {
  try {
    await req.tenantDb!.run(
      "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)",
      [documentId, claimId, req.session.userId!],
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw new ClaimAlreadyLinkedError();
    throw e;
  }

  // Mirror library-level PI-section links as document-scoped rows (best-effort).
  try {
    await req.tenantDb!.run(
      `INSERT INTO claim_pi_sections (claim_id, pi_section_id, document_id, page_reference)
       SELECT claim_id, pi_section_id, ?, page_reference
         FROM claim_pi_sections
        WHERE claim_id = ? AND document_id IS NULL
       ON CONFLICT DO NOTHING`,
      [documentId, claimId],
    );
  } catch { /* non-fatal */ }

  const autoLinked: { safety_claim_id: number; claim_text: string }[] = [];
  const skippedAlreadyLinked: { safety_claim_id: number; claim_text: string }[] = [];
  const skippedNotApproved: { safety_claim_id: number; claim_text: string }[] = [];
  for (const p of pairedSafety) {
    if (p.approval_status !== "approved") {
      skippedNotApproved.push({ safety_claim_id: p.safety_claim_id, claim_text: p.claim_text });
      continue;
    }
    try {
      await req.tenantDb!.run(
        "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)",
        [documentId, p.safety_claim_id, req.session.userId!],
      );
      autoLinked.push({ safety_claim_id: p.safety_claim_id, claim_text: p.claim_text });
    } catch (e) {
      if (isUniqueViolation(e)) {
        skippedAlreadyLinked.push({ safety_claim_id: p.safety_claim_id, claim_text: p.claim_text });
        continue;
      }
      throw e;
    }
  }
  return { autoLinked, skippedAlreadyLinked, skippedNotApproved };
}

async function lookupPairedSafety(req: Request, claimId: number): Promise<PairedSafetyRow[]> {
  return req.tenantDb!.all<PairedSafetyRow>(
    `SELECT cp.safety_claim_id, c.claim_text, c.approval_status
       FROM claim_pairings cp
       JOIN claims c ON c.id = cp.safety_claim_id
      WHERE cp.efficacy_claim_id = ?`,
    [claimId],
  );
}

router.get("/:id/claims", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // F1 — metadata companion endpoints are hidden from External Designers even
  // for their assigned documents; the restricted view exposes assets and
  // annotations only. (canRead already denies unassigned docs.)
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const rows = await req.tenantDb!.all(
    `SELECT dc.id AS link_id, dc.claim_id, dc.added_at,
            (SELECT name FROM users u WHERE u.id = dc.added_by) AS added_by_name,
            c.claim_text, c.claim_type, c.approval_status, c.expires_at,
            (SELECT name FROM brands b WHERE b.id = c.brand_id) AS brand_name,
            (SELECT inn_name FROM molecules m WHERE m.id = c.molecule_id) AS molecule_name
       FROM document_claims dc
       JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?
      ORDER BY dc.added_at DESC`,
    [id],
  );
  res.json(rows);
});

router.post("/:id/claims", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { claim_id?: unknown };
  const claim_id = Number(body.claim_id);
  if (!Number.isFinite(claim_id)) { res.status(400).json({ error: "claim_id required" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (await blockedByLegalHold(req, res, id)) return;
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  if (!(await canModifyDocumentClaims(req.tenantDb!, doc, userId, userRoleIds))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const claim = await req.tenantDb!.get<{ id: number; approval_status: string }>(
    "SELECT id, approval_status FROM claims WHERE id = ?", [claim_id],
  );
  if (!claim) { res.status(404).json({ error: "claim_not_found" }); return; }
  if (claim.approval_status !== "approved") {
    res.status(400).json({ error: `Only approved claims can be linked (status: ${claim.approval_status})` });
    return;
  }

  // Look up any safety claims paired to this efficacy claim — we will
  // auto-link them in the same request so the user gets one-click Fair
  // Balance compliance instead of having to re-pick each safety pair.
  const pairedSafety = await lookupPairedSafety(req, claim_id);

  let linkResult: ClaimLinkResult;
  try {
    linkResult = await linkClaimToDocument(req, id, claim_id, pairedSafety);
  } catch (e) {
    if (e instanceof ClaimAlreadyLinkedError) {
      res.status(409).json({ error: "claim_already_linked" }); return;
    }
    throw e;
  }
  const { autoLinked, skippedAlreadyLinked, skippedNotApproved } = linkResult;

  invalidateWhereUsedCache(req.tenantId!, id);
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.claim_link",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: id,
    after: {
      document_number: doc.document_number,
      claim_id,
      auto_linked: autoLinked.map((s) => s.safety_claim_id),
    },
    fieldChanges: [{ field: "claim", old: null, new: claim_id }],
    reason: "claim linked",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);
  void onDocumentEvent(rawDb, req.tenantId!, id, "claims_changed");
  void logActivity(rawDb, {
    tenantId: req.tenantId!,
    eventType: "claim_linked",
    actorUserId: userId,
    documentId: id,
    documentTitle: `${doc.document_number} — ${doc.title}`,
    eventData: { claim_id, auto_linked: autoLinked.length },
  });
  res.status(201).json({
    ok: true,
    document_id: id,
    claim_id,
    // Back-compat: paired_safety_claims kept as full pairing list so any
    // older client still renders something sensible.
    paired_safety_claims: pairedSafety.map((p) => ({ safety_claim_id: p.safety_claim_id, claim_text: p.claim_text })),
    auto_linked_safety_claims: autoLinked,
    skipped_already_linked_safety_claims: skippedAlreadyLinked,
    skipped_not_approved_safety_claims: skippedNotApproved,
  });
});

router.delete("/:id/claims/:claimId", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const claimId = Number(req.params.claimId);
  if (!Number.isFinite(id) || !Number.isFinite(claimId)) { res.status(400).json({ error: "invalid_id" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (await blockedByLegalHold(req, res, id)) return;
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  if (!(await canModifyDocumentClaims(req.tenantDb!, doc, userId, userRoleIds))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const r = await req.tenantDb!.run(
    "DELETE FROM document_claims WHERE document_id = ? AND claim_id = ?",
    [id, claimId],
  );
  if (r.changes === 0) { res.status(404).json({ error: "link_not_found" }); return; }
  // CMS-275: drop the per-document PI mirror rows linkClaimToDocument wrote for
  // THIS document + claim. Library-level rows (document_id NULL) and other
  // documents' mirrors are untouched.
  await req.tenantDb!.run(
    "DELETE FROM claim_pi_sections WHERE document_id = ? AND claim_id = ?",
    [id, claimId],
  );
  await reopenSuggestionOnUnlink(req.tenantDb!, id, claimId);
  invalidateWhereUsedCache(req.tenantId!, id);
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.claim_unlink",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: id,
    before: { claim_id: claimId, document_number: doc.document_number },
    after: { claim_id: null, document_number: doc.document_number },
    fieldChanges: [{ field: "claim", old: claimId, new: null }],
    reason: "claim unlinked",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);
  void onDocumentEvent(rawDb, req.tenantId!, id, "claims_changed");
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Compliance risk score (Innovation Feature 1)
//
// GET  /api/documents/:id/risk-score           — stored score + breakdown
// POST /api/documents/:id/risk-score/recompute — force a fresh computation
//
// Both are gated by the normal document read policy: a risk score is document
// metadata and must never be visible to someone who cannot see the document.
// ---------------------------------------------------------------------------
router.get("/:id/risk-score", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  let stored = await getStoredRiskScore(req.tenantDb!, id);
  // First read of a document that predates this feature (or whose recompute
  // hook failed): compute it once, on demand, rather than showing a blank.
  if (stored && stored.score == null) {
    stored = await recomputeAndStoreRiskScore(rawDb, id, req.tenantId!);
  }
  res.json(stored ?? { score: null, level: null, breakdown: {}, computed_at: null });
});

// ---------------------------------------------------------------------------
// Smart content reuse (Innovation Feature 5)
//
// GET  /api/documents/:id/reuse-suggestions
// POST /api/documents/:id/reuse-suggestions/:suggestedId/accept
// POST /api/documents/:id/reuse-suggestions/:suggestedId/dismiss
//
// Suggestions only ever reference APPROVED documents, and the read gate is the
// normal document read policy applied to the SUBJECT document. The suggested
// documents themselves are additionally filtered through canRead so a reuse
// hint can never surface a document outside the user's brand scope.
// ---------------------------------------------------------------------------
router.get("/:id/reuse-suggestions", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const refresh = req.query.refresh === "1" || req.query.refresh === "true";
  let suggestions = refresh
    ? await findReusableContent(rawDb, id, req.tenantId!)
    : await getStoredSuggestions(req.tenantDb!, id);
  if (!refresh && suggestions.length === 0) {
    suggestions = await findReusableContent(rawDb, id, req.tenantId!);
  }

  // Brand-scope filter on the SUGGESTED documents: a suggestion is a preview
  // of another document's identity and must respect the same read policy.
  const visible: typeof suggestions = [];
  for (const s of suggestions) {
    const target = await req.tenantDb!.get<DocumentRow>(
      "SELECT * FROM documents WHERE id = ?", [s.suggested_document_id],
    );
    if (!target) continue;
    if (!(await canRead(req.tenantDb!, userRoleIds, target, userId))) continue;
    visible.push(s);
  }
  res.json({ document_id: id, suggestions: visible });
});

router.post("/:id/reuse-suggestions/:suggestedId/accept", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const suggestedId = Number(req.params.suggestedId);
  if (!Number.isFinite(id) || !Number.isFinite(suggestedId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  // Copying claims mutates the document, so it takes the claim-modification
  // gate — the same one POST /:id/claims uses — rather than mere read access.
  const copyClaims = Boolean((req.body ?? {}).copy_claims);
  if (copyClaims) {
    if (await isDocumentLocked(req.tenantDb!, doc)) {
      res.status(403).json({ error: "document_locked" }); return;
    }
    if (!(await canModifyDocumentClaims(req.tenantDb!, doc, userId, userRoleIds))) {
      res.status(403).json({ error: "forbidden" }); return;
    }
  }
  // The suggested document must itself be readable by this user.
  const target = await req.tenantDb!.get<DocumentRow>(
    "SELECT * FROM documents WHERE id = ?", [suggestedId],
  );
  if (!target || !(await canRead(req.tenantDb!, userRoleIds, target, userId))) {
    res.status(404).json({ error: "not_found" }); return;
  }

  try {
    const result = await acceptSuggestion(rawDb, req.tenantId!, id, suggestedId, userId, { copyClaims });
    if (result.claims_copied > 0) {
      invalidateWhereUsedCache(req.tenantId!, id);
      void onDocumentEvent(rawDb, req.tenantId!, id, "claims_changed");
    }
    void writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      action: "document.reuse_accepted",
      tenantId: req.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(id),
      entityLabel: `${doc.document_number} — ${doc.title}`,
      targetType: "document",
      targetId: id,
      after: result,
      reason: "content reuse suggestion accepted",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);
    res.json(result);
  } catch (e) {
    if (e instanceof ReuseSuggestionError) { res.status(404).json({ error: e.message }); return; }
    throw e;
  }
});

router.post("/:id/reuse-suggestions/:suggestedId/dismiss", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const suggestedId = Number(req.params.suggestedId);
  if (!Number.isFinite(id) || !Number.isFinite(suggestedId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  try {
    await dismissSuggestion(req.tenantDb!, id, suggestedId);
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof ReuseSuggestionError) { res.status(404).json({ error: e.message }); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/sla-prediction (Innovation Feature 3)
//
// Returns the stored nightly prediction, or computes one on the spot when the
// batch has not yet covered this document (a document created today). Pass
// ?refresh=1 to force a fresh run. Gated by the normal document read policy.
// ---------------------------------------------------------------------------
router.get("/:id/sla-prediction", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const refresh = req.query.refresh === "1" || req.query.refresh === "true";
  if (!refresh) {
    const stored = await getLatestPrediction(req.tenantDb!, id);
    if (stored) { res.json({ ...stored, source: "stored" }); return; }
  }
  const fresh = await predictSLAOutcome(rawDb, id, req.tenantId!);
  // Persist so the Insights forecast widget sees it before the next batch.
  void storePrediction(rawDb, req.tenantId!, fresh).catch((e) =>
    req.log?.warn({ err: (e as Error).message, documentId: id }, "sla-forecast: store failed"),
  );
  res.json({ ...fresh, source: "computed" });
});

router.post("/:id/risk-score/recompute", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  res.json(await recomputeAndStoreRiskScore(rawDb, id, req.tenantId!));
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/history
// ---------------------------------------------------------------------------
router.get("/:id/history", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // F1 — metadata companion endpoints are hidden from External Designers even
  // for their assigned documents; the restricted view exposes assets and
  // annotations only. (canRead already denies unassigned docs.)
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // NB: approval_codes is intentionally fetched via a scalar subquery, not a
  // LEFT JOIN. The tenantDb walker injects `ac.tenant_id = ?` into the
  // top-level WHERE for every tenant-scoped table in FROM/JOIN, which
  // silently turns a LEFT JOIN into effective INNER JOIN semantics (rows
  // with NULL FK get filtered out). Scalar subqueries get their tenant
  // predicate scoped to the subquery's own WHERE — exactly what we want.
  // Same pitfall + fix as Step 12A assets/annotations.
  const rows = await req.tenantDb!.all(
    `SELECT dt.*, t.action_label, fs.name AS from_stage_name, ts.name AS to_stage_name,
            u.name AS performed_by_name,
            (SELECT ac.code FROM approval_codes ac WHERE ac.id = dt.approval_code_id) AS approval_code,
            (SELECT du.name FROM users du
               JOIN delegations dg ON dg.delegator_user_id = du.id
              WHERE dg.id = dt.performed_via_delegation_id) AS acting_for_name,
            (SELECT asu.name FROM users asu WHERE asu.id = dt.assigned_user_id) AS assigned_to_name
       FROM document_transitions dt
       JOIN transitions t  ON t.id  = dt.transition_id
       JOIN stages      fs ON fs.id = dt.from_stage_id
       JOIN stages      ts ON ts.id = dt.to_stage_id
       JOIN users       u  ON u.id  = dt.performed_by
      WHERE dt.document_id = ?
      ORDER BY dt.performed_at ASC`,
    [id],
  );
  res.json(rows);
});

// ---------------------------------------------------------------------------
// GET /:id/audit-log
// CMS-83: system_audit_log rows relevant to this document -- its own events
// (target_type='document'), its assets' upload/delete/download events, and
// its download-request create/approve/deny events. Same permission gate as
// /history (canRead + not an external designer). row_hash/prev_hash are
// returned so the UI can show the tamper-evidence chain link, not just the
// event itself.
//
// The asset branch matches on document_id inside before_json/after_json
// (every asset.* audit entry carries it), NOT a join back to the assets
// table -- asset deletion is a hard DELETE, so a table join would silently
// lose that asset's entire history (including the delete event itself) the
// moment it's gone. The JSON payload is the durable record; the live table
// isn't.
// ---------------------------------------------------------------------------
router.get("/:id/audit-log", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const rows = await listDocumentAuditTrail(req.tenantDb!, req.session.tenantId!, id);
  res.json(rows);
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/download-requests
// Create a source-file access request for the given document.
// Blocked if: tenant setting off, user is the creator, pending/approved already exists.
// ---------------------------------------------------------------------------
router.post("/:id/download-requests", async (req: Request, res: Response) => {
  const docId = Number(req.params.id);
  const userId = req.session.userId!;

  const doc = await req.tenantDb!.get<DocumentRow>(
    "SELECT * FROM documents WHERE id = ?",
    [docId],
  );
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  // Check canRead first
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }

  if (doc.created_by === userId) {
    res.status(400).json({ error: "creator_cannot_request" }); return;
  }

  const body = req.body as { reason?: string; asset_id?: number };
  const reason = (body?.reason ?? "").trim();
  if (!reason) { res.status(400).json({ error: "reason_required" }); return; }
  if (reason.length < 20) { res.status(400).json({ error: "reason_too_short" }); return; }

  // CMS-74: a request is scoped to one specific asset on the document, so
  // sibling files (and anything uploaded later) are unaffected by this grant.
  const assetId = Number(body?.asset_id);
  if (!Number.isFinite(assetId) || assetId <= 0) {
    res.status(400).json({ error: "asset_id_required" }); return;
  }
  const assetRow = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM assets WHERE id = ? AND document_id = ?",
    [assetId, docId],
  );
  if (!assetRow) { res.status(404).json({ error: "asset_not_found" }); return; }

  // Check for an existing pending or approved (non-expired) request on THIS
  // asset. A legacy document-wide row (asset_id IS NULL) also blocks a new
  // request while active — the user already has a live grant, just not one
  // this endpoint created.
  const existing = await req.tenantDb!.get<{ id: number; status: string }>(
    `SELECT id, status FROM download_requests
     WHERE document_id = ? AND requester_id = ? AND (asset_id = ? OR asset_id IS NULL)
     AND (status = 'pending' OR (
       status = 'approved'
       AND (expires_at IS NULL OR expires_at::timestamptz > now())
     ))`,
    [docId, userId, assetId],
  );
  if (existing) {
    res.status(409).json({ error: "request_exists", status: existing.status }); return;
  }

  await req.tenantDb!.run(
    `INSERT INTO download_requests (document_id, requester_id, reason, asset_id)
     VALUES (?, ?, ?, ?)`,
    [docId, userId, reason, assetId],
  );

  const lastRow = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM download_requests WHERE document_id = ? AND requester_id = ? AND asset_id = ? ORDER BY created_at DESC LIMIT 1",
    [docId, userId, assetId],
  );

  // CMS-83: audit the request creation.
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "download_request.create",
    tenantId: req.tenantId,
    targetType: "download_request",
    targetId: lastRow?.id ?? null,
    after: {
      tenant_id: req.tenantId,
      document_id: docId,
      asset_id: assetId,
      reason,
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch((err) => {
    req.log.warn({ err: (err as Error).message, requestId: lastRow?.id }, "audit write failed");
  });

  // Notify the document initiator (creator). In-app hint is created inside
  // sendNotification so the bell / sidebar badge updates for that user.
  const requester = await req.tenantDb!.get<{ name: string; email: string }>(
    "SELECT name, email FROM users WHERE id = ?",
    [userId],
  );

  await sendNotification({
    tenant_id: req.session.tenantId!,
    event_type: "download_request_received",
    document_id: docId,
    recipient_user_ids: [doc.created_by],
    context: {
      document_number: doc.document_number,
      document_title: doc.title,
      requester_name: requester?.name ?? requester?.email ?? "A user",
      reason,
    },
  }).catch(() => { /* best effort */ });

  res.status(201).json({ id: lastRow?.id, status: "pending" });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/download-requests
// Returns all download requests for a document.
// Initiator (creator) sees all requests; any other user sees only their own.
// ---------------------------------------------------------------------------
router.get("/:id/download-requests", async (req: Request, res: Response) => {
  const docId = Number(req.params.id);
  const userId = req.session.userId!;

  const doc = await req.tenantDb!.get<{ id: number; created_by: number }>(
    "SELECT id, created_by FROM documents WHERE id = ?",
    [docId],
  );
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const isInitiator = doc.created_by === userId;
  const baseSelect = `
    SELECT dr.id, dr.requester_id, u.name AS requester_name, u.email AS requester_email,
           (SELECT r.name FROM roles r
              JOIN user_roles ur ON ur.role_id = r.id
             WHERE ur.user_id = dr.requester_id LIMIT 1) AS requester_role,
           dr.reason, dr.status, dr.denial_reason,
           dr.approved_at, dr.expires_at, dr.created_at,
           a.name AS approver_name,
           dr.asset_id, ast.file_name AS asset_file_name
    FROM download_requests dr
    JOIN users u ON u.id = dr.requester_id
    LEFT JOIN users a ON a.id = dr.approver_id
    LEFT JOIN assets ast ON ast.id = dr.asset_id
    WHERE dr.document_id = ?`;

  const rows = isInitiator
    ? await req.tenantDb!.all(baseSelect + " ORDER BY dr.created_at DESC", [docId])
    : await req.tenantDb!.all(baseSelect + " AND dr.requester_id = ? ORDER BY dr.created_at DESC", [docId, userId]);

  res.json(rows);
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/download-requests/mine
// Returns the current user's most recent download request for this document.
// ---------------------------------------------------------------------------
router.get("/:id/download-requests/mine", async (req: Request, res: Response) => {
  const docId = Number(req.params.id);
  const userId = req.session.userId!;

  const doc = await req.tenantDb!.get<{ id: number }>("SELECT id FROM documents WHERE id = ?", [docId]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  // CMS-74: the caller asks about ONE asset. A legacy document-wide row
  // (asset_id IS NULL) still surfaces for any asset until it expires — that's
  // the grandfathering — but a request scoped to a different asset must not.
  const assetIdParam = Number(req.query.assetId);
  const hasAssetId = Number.isFinite(assetIdParam) && assetIdParam > 0;

  const row = await req.tenantDb!.get<{
    id: number; status: string; reason: string;
    denial_reason: string | null; approved_at: string | null;
    expires_at: string | null; created_at: string;
  }>(
    hasAssetId
      ? `SELECT id, status, reason, denial_reason, approved_at, expires_at, created_at
         FROM download_requests
         WHERE document_id = ? AND requester_id = ? AND (asset_id = ? OR asset_id IS NULL)
         ORDER BY created_at DESC LIMIT 1`
      : `SELECT id, status, reason, denial_reason, approved_at, expires_at, created_at
         FROM download_requests
         WHERE document_id = ? AND requester_id = ?
         ORDER BY created_at DESC LIMIT 1`,
    hasAssetId ? [docId, userId, assetIdParam] : [docId, userId],
  );

  res.json(row ?? null);
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/reassign — migration 051.
//
// Hands a task to a different person. Updates documents.assigned_user_id
// DIRECTLY rather than going through performTransition: assigned_user_id is a
// routing hint, never an authorization gate (canTransition does not read it),
// so a reassignment is not a workflow event and must not appear as a stage
// move in the lifecycle trail. See services/taskPriority.ts.
// ---------------------------------------------------------------------------
router.post("/:id/reassign", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  // A held document is frozen; redirecting who is expected to act on it is a
  // state change like any other.
  if (await blockedByLegalHold(req, res, id)) return;
  if (!(await canReassign(req.tenantDb!, userId))) {
    res.status(403).json({ error: "not_authorized_to_reassign" }); return;
  }

  const body = (req.body ?? {}) as { to_user_id?: unknown; reason?: unknown };
  const toUserId = Number(body.to_user_id);
  if (!Number.isFinite(toUserId)) {
    res.status(400).json({ error: "to_user_id is required" }); return;
  }

  try {
    const result = await reassignTask(
      rawDb, req.tenantId!, userId, id, toUserId,
      typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null,
    );
    res.json(result);
  } catch (e) {
    if (e instanceof TaskAssignmentError) {
      res.status(400).json({ error: "reassign_invalid", message: e.message }); return;
    }
    req.log?.error({ err: (e as Error).message }, "task reassignment failed");
    res.status(500).json({ error: (e as Error).message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/emergency-bypass — migration 049.
//
// Tenant-admin only, password re-authenticated, minimum 50-character
// justification. Waives ONLY the actor's own authorization to take the
// transition (the "the reviewer is unreachable" case this exists for). The
// legal-hold freeze, content gates, Fair Balance and — above all — the
// e-signature ↔ approval-code binding all still apply. See
// services/emergencyBypass.ts for the full contract.
// ---------------------------------------------------------------------------
router.post("/:id/emergency-bypass", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  if (await blockedByLegalHold(req, res, id)) return;

  const body = (req.body ?? {}) as {
    target_stage_id?: unknown;
    reason?: unknown;
    password?: unknown;
    assigned_user_id?: unknown;
    esignature?: { meaning?: unknown; statement_text?: unknown; intent?: unknown };
    signing?: { meaning?: unknown; statement_text?: unknown; intent?: unknown };
  };
  const targetStageId = Number(body.target_stage_id);
  if (!Number.isFinite(targetStageId)) {
    res.status(400).json({ error: "target_stage_id is required" }); return;
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < MIN_BYPASS_REASON_LENGTH) {
    res.status(400).json({
      error: "reason_too_short",
      min: MIN_BYPASS_REASON_LENGTH,
      message: `An emergency bypass justification must be at least ${MIN_BYPASS_REASON_LENGTH} characters.`,
    });
    return;
  }

  // Password re-authentication — the same shared, rate-limited verifier the
  // e-signature path uses, so this endpoint is not a brute-force oracle.
  const outcome = await verifySessionPassword(
    rawDb, req.session.id, req.session.userId!, req.tenantId!,
    typeof body.password === "string" ? body.password : "",
  );
  if (!outcome.ok) { res.status(outcome.status).json({ error: outcome.error }); return; }

  const esig = body.esignature ?? body.signing;
  const signingCtx = esig
    ? {
        meaning: String(esig.meaning ?? "general"),
        statementText: String(esig.statement_text ?? ""),
        intent: (esig.intent ?? "approve") as "approve" | "reject" | "acknowledge",
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      }
    : undefined;

  try {
    const result = await performEmergencyBypass(rawDb, req.tenantId!, req.session.userId!, {
      documentId: id,
      targetStageId,
      reason,
      signing: signingCtx,
      assignedUserId:
        typeof body.assigned_user_id === "number" && Number.isFinite(body.assigned_user_id)
          ? body.assigned_user_id
          : null,
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });

    // Notify: every tenant admin, the document owner, and the role-holders the
    // bypass skipped past (so the person whose review was jumped finds out).
    setImmediate(() => {
      void (async () => {
        try {
          const tdb = req.tenantDb!;
          const actor = await userById(tdb, req.session.userId!);
          const admins = await tdb.all<{ id: number }>(
            `SELECT u.id FROM users u
               JOIN user_roles ur ON ur.user_id = u.id
               JOIN roles r ON r.id = ur.role_id
              WHERE r.slug = 'tenant-admin' AND u.status = 'active'`,
          );
          const skipped = await usersInRole(tdb, result.bypassed_role_id);
          const toStageName = (await tdb.get<{ name: string }>(
            "SELECT name FROM stages WHERE id = ?", [result.toStageId],
          ))?.name ?? "";
          const recipients = dedupeRecipientIds([
            ...admins.map((a) => a.id),
            ...skipped.map((u) => u.id),
            doc.created_by,
          ]);
          if (recipients.length === 0) return;
          await sendNotification({
            tenant_id: req.tenantId!,
            event_type: "stage_transition_forward",
            document_id: id,
            recipient_user_ids: recipients,
            context: {
              document_number: doc.document_number,
              document_title: doc.title,
              from_stage: result.bypassed_stage_name,
              to_stage: toStageName,
              current_stage: toStageName,
              actor_name: actor?.name ?? actor?.email ?? "A tenant administrator",
              comment: `EMERGENCY BYPASS: ${reason}`,
              document_url: buildDocumentUrl(id),
            },
          });
        } catch (e) {
          req.log?.error({ err: (e as Error).message }, "emergency bypass notification failed");
        }
      })();
    });

    invalidateWhereUsedCache(req.tenantId!, id);
    res.status(200).json(result);
  } catch (e) {
    if (e instanceof BypassValidationError) {
      res.status(400).json({ error: "bypass_invalid", message: e.message }); return;
    }
    if (e instanceof LegalHoldError) {
      res.status(423).json({ error: "legal_hold", message: e.message }); return;
    }
    if (e instanceof PreTransitionValidationError) {
      res.status(400).json({ error: "pre_transition_validation_failed", details: e.details }); return;
    }
    if (e instanceof TransitionValidationError) {
      res.status(400).json({ error: e.message }); return;
    }
    if (e instanceof TransitionConflictError) { res.status(409).json({ error: e.message }); return; }
    req.log?.error({ err: (e as Error).message }, "emergency bypass failed");
    res.status(500).json({ error: (e as Error).message });
  }
});

// ---------------------------------------------------------------------------
// Lightweight amendment path (migration 049).
//   GET    /api/documents/:id/amendments
//   POST   /api/documents/:id/amend
//   POST   /api/documents/:id/amend/:amendmentId/complete
//   DELETE /api/documents/:id/amend/:amendmentId
// ---------------------------------------------------------------------------

/** Same eligibility rule as Restart Approval Workflow, plus tenant-admin. */
async function canAmend(req: Request, doc: DocumentRow, userRoleIds: number[]): Promise<boolean> {
  const userId = req.session.userId!;
  if (doc.created_by === userId) return true;
  if (await isTenantAdmin(req.tenantDb!, userRoleIds)) return true;
  if (userRoleIds.length === 0) return false;
  const ph = userRoleIds.map(() => "?").join(",");
  const r = await req.tenantDb!.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM roles WHERE id IN (${ph}) AND slug = 'brand-manager'`,
    userRoleIds,
  );
  return (r?.n ?? 0) > 0;
}

router.get("/:id/amendments", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  res.json(await listAmendments(req.tenantDb!, id));
});

router.post("/:id/amend", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (!(await canAmend(req, doc, userRoleIds))) {
    res.status(403).json({ error: "not_initiator_or_brand_manager" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }

  const body = (req.body ?? {}) as {
    amendment_type?: unknown; reason?: unknown; requires_full_review?: unknown;
  };
  try {
    const result = await requestAmendment(rawDb, req.tenantId!, userId, {
      documentId: id,
      amendmentType: String(body.amendment_type ?? ""),
      reason: typeof body.reason === "string" ? body.reason : "",
      requiresFullReview: body.requires_full_review === true,
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    invalidateWhereUsedCache(req.tenantId!);
    res.status(201).json(result);
  } catch (e) {
    if (e instanceof AmendmentLegalHoldError) {
      res.status(423).json({ error: "legal_hold", message: e.message }); return;
    }
    if (e instanceof AmendmentValidationError) {
      res.status(400).json({ error: "amendment_invalid", message: e.message }); return;
    }
    req.log?.error({ err: (e as Error).message }, "amendment request failed");
    res.status(500).json({ error: (e as Error).message });
  }
});

router.post("/:id/amend/:amendmentId/complete", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const amendmentId = Number(req.params.amendmentId);
  if (!Number.isFinite(id) || !Number.isFinite(amendmentId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const body = (req.body ?? {}) as {
    password?: unknown;
    esignature?: { meaning?: unknown; statement_text?: unknown; intent?: unknown };
    signing?: { meaning?: unknown; statement_text?: unknown; intent?: unknown };
  };
  // Completing an amendment mints a new approval code, so it goes through the
  // full password re-auth + e-signature path, exactly like an approval.
  const outcome = await verifySessionPassword(
    rawDb, req.session.id, userId, req.tenantId!,
    typeof body.password === "string" ? body.password : "",
  );
  if (!outcome.ok) { res.status(outcome.status).json({ error: outcome.error }); return; }

  const esig = body.esignature ?? body.signing;
  if (!esig) { res.status(400).json({ error: "esignature_required" }); return; }

  try {
    const result = await completeAmendment(rawDb, req.tenantId!, userId, {
      documentId: id,
      amendmentId,
      signing: {
        meaning: String(esig.meaning ?? "general"),
        statementText: String(esig.statement_text ?? ""),
        intent: (esig.intent ?? "approve") as "approve" | "reject" | "acknowledge",
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });

    setImmediate(() => {
      void (async () => {
        try {
          const tdb = req.tenantDb!;
          const actor = await userById(tdb, userId);
          const recipients = dedupeRecipientIds([doc.created_by, userId]);
          if (recipients.length === 0) return;
          await sendNotification({
            tenant_id: req.tenantId!,
            event_type: "approval_issued",
            document_id: id,
            recipient_user_ids: recipients,
            context: {
              document_number: doc.document_number,
              document_title: doc.title,
              actor_name: actor?.name ?? actor?.email ?? "A reviewer",
              approval_code: result.approvalCode,
              document_url: buildDocumentUrl(id),
            },
          });
        } catch (e) {
          req.log?.error({ err: (e as Error).message }, "amendment notification failed");
        }
      })();
    });

    res.json(result);
  } catch (e) {
    if (e instanceof AmendmentLegalHoldError) {
      res.status(423).json({ error: "legal_hold", message: e.message }); return;
    }
    if (e instanceof AmendmentValidationError) {
      res.status(400).json({ error: "amendment_invalid", message: e.message }); return;
    }
    if (e instanceof TransitionValidationError) {
      res.status(400).json({ error: e.message }); return;
    }
    req.log?.error({ err: (e as Error).message }, "amendment completion failed");
    res.status(500).json({ error: (e as Error).message });
  }
});

router.delete("/:id/amend/:amendmentId", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const amendmentId = Number(req.params.amendmentId);
  if (!Number.isFinite(id) || !Number.isFinite(amendmentId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canAmend(req, doc, userRoleIds))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  try {
    await cancelAmendment(rawDb, req.tenantId!, userId, id, amendmentId);
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof AmendmentValidationError) {
      res.status(400).json({ error: "amendment_invalid", message: e.message }); return;
    }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/restart — Restart Approval Workflow (Step 17)
//
// Creates a new document (child) that re-enters the workflow from stage 1.
// The caller must be the document Initiator OR hold the brand-manager role.
// The original document must be in an Approved stage (issues_approval_code=1)
// and approved_at must be within the last 90 calendar days.
// The original document's superseded_at is set only when the child reaches
// Approved — not here. Here we create the child and notify the Initiator.
// ---------------------------------------------------------------------------
router.post("/:id/restart", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  // A restart spawns a new document and re-opens the material for editing —
  // a state change on preserved evidence, so a hold blocks it.
  if (await blockedByLegalHold(req, res, id)) return;

  // Only approved documents (current stage issues_approval_code=1) can be restarted.
  const currentStage = await req.tenantDb!.get<{ issues_approval_code: number }>(
    "SELECT issues_approval_code FROM stages WHERE id = ?",
    [doc.current_stage_id],
  );
  if (!currentStage || currentStage.issues_approval_code !== 1) {
    res.status(400).json({ error: "not_approved" }); return;
  }

  // Prevent restarting a version that has already been superseded — even if the
  // caller bypasses the UI, branching from an obsolete version is always wrong.
  if (doc.superseded_at != null) {
    res.status(400).json({ error: "already_superseded" }); return;
  }

  // 90-day window from approved_at
  if (!doc.approved_at) {
    res.status(400).json({ error: "no_approved_at" }); return;
  }
  const approvedAt = new Date(doc.approved_at);
  const daysSinceApproval = (Date.now() - approvedAt.getTime()) / (1000 * 60 * 60 * 24);
  if (daysSinceApproval > 90) {
    res.status(400).json({ error: "restart_window_closed" }); return;
  }

  // Caller must be Initiator (created_by) OR hold the brand-manager role.
  const isBrandManager = await (async () => {
    if (userRoleIds.length === 0) return false;
    const ph = userRoleIds.map(() => "?").join(",");
    const r = await req.tenantDb!.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM roles WHERE id IN (${ph}) AND slug = 'brand-manager'`,
      userRoleIds,
    );
    return (r?.n ?? 0) > 0;
  })();
  if (doc.created_by !== userId && !isBrandManager) {
    res.status(403).json({ error: "not_initiator_or_brand_manager" }); return;
  }

  // Validate reason (min 20 chars)
  const body = req.body as { reason?: unknown };
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 20) {
    res.status(400).json({ error: "reason_too_short", min: 20 }); return;
  }

  // Find the first stage of this lifecycle
  const firstStage = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM stages WHERE lifecycle_id = ? ORDER BY order_index ASC LIMIT 1",
    [doc.lifecycle_id],
  );
  if (!firstStage) { res.status(500).json({ error: "lifecycle_has_no_stages" }); return; }

  // Uses the shared, extracted implementation (services/document.ts) so the
  // amendment path and this route can never drift apart.
  const result = await restartApprovalWorkflow(
    rawDb, req.tenantId!, userId, doc, firstStage.id, reason,
  );

  const { childId, newNumber, childVersionNumber } = result;

  const fromStageName = await req.tenantDb!.get<{ name: string }>(
    "SELECT name FROM stages WHERE id = ?",
    [doc.current_stage_id],
  );
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.workflow.restart",
    tenantId: req.tenantId,
    module: "workflow",
    entityType: "document",
    entityId: String(childId),
    entityLabel: `${newNumber} — ${doc.title}`,
    targetType: "document",
    targetId: childId,
    before: {
      document_id: id,
      document_number: doc.document_number,
      stage: fromStageName?.name ?? null,
      version_number: doc.version_number,
    },
    after: {
      document_id: childId,
      document_number: newNumber,
      parent_document_id: id,
      version_number: childVersionNumber,
      reason,
    },
    changedFields: ["document_number", "version_number", "workflow"],
    fieldChanges: [
      { field: "document_number", old: doc.document_number, new: newNumber },
      { field: "version_number", old: doc.version_number, new: childVersionNumber },
      { field: "workflow", old: fromStageName?.name ?? "approved", new: "restarted" },
    ],
    reason,
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);

  // Fire-and-forget: always notify the Initiator (document creator), including
  // when the actor IS the initiator (self-initiated restart). The requirement
  // is that the initiator receives both email + in-app for every restart.
  setImmediate(() => {
    void (async () => {
      try {
        const tdb = req.tenantDb!;
        const actor = await userById(tdb, userId);
        const recipients = dedupeRecipientIds([doc.created_by]);
        void sendNotification({
          tenant_id: req.tenantId!,
          event_type: "workflow_restarted",
          document_id: childId,
          recipient_user_ids: recipients,
          context: {
            document_number: doc.document_number,
            document_title: doc.title,
            actor_name: actor?.name ?? actor?.email ?? "A reviewer",
            reason,
            new_version_number: childVersionNumber,
            document_url: buildDocumentUrl(doc.id),
            new_document_url: buildDocumentUrl(childId),
          },
        }).catch(() => { /* best effort */ });
      } catch { /* ignore */ }
    })();
  });

  // Tenant-wide invalidation: restarted doc creates a new doc that may appear
  // in other docs' cross-ref sections, and the parent's stage may also change.
  invalidateWhereUsedCache(req.tenantId!);
  res.status(201).json({
    child_document_id: childId,
    child_document_number: newNumber,
    version_number: childVersionNumber,
    parent_document_id: id,
  });
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/copy — Roadmap #21, Document Copy with Reason
//
// Thin wrapper. All of the interesting work — the authorization sequence, the
// decision to reuse content_reuse_metrics rather than parent_document_id, and
// the "copy the DATA, re-derive everything else" rule — lives in
// services/documentCopy.ts, which carries the reasoning in its header.
// ---------------------------------------------------------------------------
router.post("/:id/copy", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const { reason, title } = req.body ?? {};
  const userId = req.session.userId!;

  let result: CopyDocumentResult;
  try {
    result = await copyDocumentWithReason(rawDb, req.tenantId!, userId, {
      sourceDocumentId: id,
      reason: reason as CopyReason,
      title: typeof title === "string" ? title : undefined,
    });
  } catch (e) {
    if (e instanceof DocumentCopyError) {
      const status =
        e.code === "not_found" ? 404
          : e.code === "forbidden" || e.code === "view_only_role" || e.code === "content_type_not_permitted" ? 403
            : 400;
      res.status(status).json({ error: e.code, message: e.message });
      return;
    }
    if (e instanceof RelationalReferenceValidationError) {
      res.status(400).json({ status: 400, message: e.message, error: e.message });
      return;
    }
    res.status(400).json({ error: (e as Error).message });
    return;
  }

  const source = await req.tenantDb!.get<DocumentRow>(
    "SELECT * FROM documents WHERE id = ?", [id],
  );
  const row = await req.tenantDb!.get<DocumentRow>(
    "SELECT * FROM documents WHERE id = ?", [result.documentId],
  );

  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.copy",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(result.documentId),
    entityLabel: `${result.documentNumber} — ${row?.title ?? ""}`,
    targetType: "document",
    targetId: result.documentId,
    before: source
      ? { document_id: id, document_number: source.document_number, title: source.title }
      : { document_id: id },
    after: {
      document_id: result.documentId,
      document_number: result.documentNumber,
      title: row?.title ?? null,
      source_document_id: id,
      reuse_type: result.reuseType,
    },
    fieldChanges: [
      { field: "copied_from", old: source?.document_number ?? String(id), new: result.documentNumber },
    ],
    reason: String(reason),
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);

  // Tenant-wide invalidation: a new document may appear in other documents'
  // cross-reference sections.
  invalidateWhereUsedCache(req.tenantId!);
  void onDocumentEvent(rawDb, req.tenantId!, result.documentId, "created");
  void logActivity(rawDb, {
    tenantId: req.tenantId!,
    eventType: "document_created",
    actorUserId: userId,
    documentId: result.documentId,
    documentTitle: row ? `${row.document_number} — ${row.title}` : null,
    eventData: { copied_from_document_id: id, reuse_type: result.reuseType },
  });

  res.status(201).json({
    document: row,
    source_document_id: id,
    reuse_type: result.reuseType,
  });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/copies — the copies made FROM this document.
//
// The provenance listing for the source document's detail page. Results are
// filtered through canRead: a copy made into a brand the caller cannot see must
// not be revealed by the fact that it was copied from something they can see.
// ---------------------------------------------------------------------------
router.get("/:id/copies", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const rows = await listCopiesOf(req.tenantDb!, id);
  const visible = [];
  for (const r of rows) {
    const child = await req.tenantDb!.get<DocumentRow>(
      "SELECT * FROM documents WHERE id = ?", [r.id],
    );
    if (child && await canRead(req.tenantDb!, userRoleIds, child, userId)) visible.push(r);
  }
  res.json({ copies: visible });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/where-used — cross-reference impact footprint
//
// Returns 4 sections:
//   1. referencingDocuments  — docs that embed/link this doc (document_references)
//   2. linkedClaims          — claims linked via document_claims
//   3. metadataCrossRefs     — docs sharing SKU, Brand, or Molecule (deduplicated,
//                              SKU > Brand > Molecule priority)
//   4. therapyAreaCrossRefs  — docs sharing at least one therapy area
//
// Brand DAC is applied to every result set — only docs the caller can read
// appear in any section. Results are cached server-side for 15 minutes
// (in-memory, keyed by tenantId:documentId:userId; cleared on restart).
//
// ?format=csv streams all 4 sections as a single CSV attachment.
// ---------------------------------------------------------------------------

interface WhereUsedDocRow {
  id: number;
  document_number: string;
  title: string;
  brand_name: string | null;
  current_stage_name: string | null;
  match_type?: string;
}

interface WhereUsedClaimRow {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
}

interface WhereUsedResult {
  summary: { referencing: number; claims: number; metadata: number; therapyArea: number };
  referencingDocuments: WhereUsedDocRow[];
  linkedClaims: WhereUsedClaimRow[];
  metadataCrossRefs: WhereUsedDocRow[];
  therapyAreaCrossRefs: WhereUsedDocRow[];
}

// 15-minute TTL in-memory cache — cleared on server restart OR on any
// write to the document. Key: `<tenantId>:<documentId>:<userId>`.
const whereUsedCache = new Map<string, { expiresAt: number; data: WhereUsedResult }>();
const WHERE_USED_TTL_MS = 15 * 60 * 1000;

/**
 * Evict Where Used cache entries.
 * - With docId: evicts only entries for that specific document.
 * - Without docId: evicts all entries for the entire tenant (use when a write
 *   may affect cross-references across many unknown documents, e.g. on
 *   document creation or restart where the new doc could appear in other
 *   documents' metadataCrossRefs / therapyAreaCrossRefs).
 */
function invalidateWhereUsedCache(tenantId: number, docId?: number): void {
  const prefix = docId != null ? `${tenantId}:${docId}:` : `${tenantId}:`;
  for (const key of whereUsedCache.keys()) {
    if (key.startsWith(prefix)) whereUsedCache.delete(key);
  }
}

async function computeWhereUsed(
  tenantDb: TenantDb,
  docId: number,
  userId: number,
  userRoleIds: number[],
): Promise<WhereUsedResult> {
  // Helper: enrich a doc row with stage name + brand name
  async function enrichDocRow(d: { id: number; document_number: string; title: string; brand_id?: number | null; current_stage_id?: number | null }): Promise<WhereUsedDocRow> {
    const brand = d.brand_id ? await tenantDb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [d.brand_id]) : null;
    const stage = d.current_stage_id ? await tenantDb.get<{ name: string }>("SELECT name FROM stages WHERE id = ?", [d.current_stage_id]) : null;
    return {
      id: d.id,
      document_number: d.document_number,
      title: d.title,
      brand_name: brand?.name ?? null,
      current_stage_name: stage?.name ?? null,
    };
  }

  type PartialDoc = Pick<DocumentRow, "id" | "created_by" | "current_stage_id" | "brand_id" | "category_id" | "division_id" | "content_type" | "is_disabled"> & {
    document_number: string; title: string;
  };

  // Section 1: Documents referencing this one
  const refRows = await tenantDb.all<PartialDoc>(
    `SELECT d.id, d.document_number, d.title, d.brand_id, d.category_id, d.division_id, d.current_stage_id, d.created_by, d.content_type, d.is_disabled
       FROM document_references dr
       JOIN documents d ON d.id = dr.source_document_id
      WHERE dr.target_document_id = ?`,
    [docId],
  );
  const referencingDocuments: WhereUsedDocRow[] = [];
  for (const d of refRows) {
    if (await canRead(tenantDb, userRoleIds, d, userId)) referencingDocuments.push(await enrichDocRow(d));
  }

  // Section 2: Claims linked to this document via two de-duplicated paths:
  const seenClaimIds = new Set<number>();
  const linkedClaims: WhereUsedClaimRow[] = [];

  for (const r of await tenantDb.all<WhereUsedClaimRow>(
    `SELECT c.id, c.claim_text, c.claim_type, c.approval_status
       FROM document_claims dc
       JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?
      ORDER BY c.claim_type, c.id`,
    [docId],
  )) {
    if (!seenClaimIds.has(r.id)) { seenClaimIds.add(r.id); linkedClaims.push(r); }
  }

  // CMS-275: a mirror row only counts while the claim is still linked, so
  // mirror rows left behind by unlinks made before the fix are ignored.
  for (const r of await tenantDb.all<WhereUsedClaimRow>(
    `SELECT DISTINCT c.id, c.claim_text, c.claim_type, c.approval_status
       FROM claim_pi_sections cps
       JOIN claims c ON c.id = cps.claim_id
      WHERE cps.document_id = ?
        AND EXISTS (SELECT 1 FROM document_claims dc
                     WHERE dc.document_id = cps.document_id AND dc.claim_id = cps.claim_id)`,
    [docId],
  )) {
    if (!seenClaimIds.has(r.id)) { seenClaimIds.add(r.id); linkedClaims.push(r); }
  }

  if (seenClaimIds.size > 0) {
    linkedClaims.sort((a, b) => a.claim_type.localeCompare(b.claim_type) || a.id - b.id);
  }

  const thisDoc = await tenantDb.get<{ sku_id: number | null; brand_id: number | null; molecule_id: number | null; therapy_areas_json: string | null }>(
    "SELECT sku_id, brand_id, molecule_id, therapy_areas_json FROM documents WHERE id = ?",
    [docId],
  );

  const metaSeenIds = new Set<number>();
  const metadataCrossRefs: WhereUsedDocRow[] = [];

  if (thisDoc?.sku_id != null) {
    const skuMatches = await tenantDb.all<PartialDoc>(
      `SELECT id, document_number, title, brand_id, category_id, division_id, current_stage_id, created_by, content_type, is_disabled FROM documents WHERE sku_id = ? AND id != ?`,
      [thisDoc.sku_id, docId],
    );
    for (const d of skuMatches) {
      if (metaSeenIds.has(d.id)) continue;
      if (!(await canRead(tenantDb, userRoleIds, d, userId))) continue;
      metaSeenIds.add(d.id);
      metadataCrossRefs.push({ ...(await enrichDocRow(d)), match_type: "SKU" });
    }
  }

  if (thisDoc?.brand_id != null) {
    const brandMatches = await tenantDb.all<PartialDoc>(
      `SELECT id, document_number, title, brand_id, category_id, division_id, current_stage_id, created_by, content_type, is_disabled FROM documents WHERE brand_id = ? AND id != ?`,
      [thisDoc.brand_id, docId],
    );
    for (const d of brandMatches) {
      if (metaSeenIds.has(d.id)) continue;
      if (!(await canRead(tenantDb, userRoleIds, d, userId))) continue;
      metaSeenIds.add(d.id);
      metadataCrossRefs.push({ ...(await enrichDocRow(d)), match_type: "Brand" });
    }
  }

  if (thisDoc?.molecule_id != null) {
    const molMatches = await tenantDb.all<PartialDoc>(
      `SELECT id, document_number, title, brand_id, category_id, division_id, current_stage_id, created_by, content_type, is_disabled FROM documents WHERE molecule_id = ? AND id != ?`,
      [thisDoc.molecule_id, docId],
    );
    for (const d of molMatches) {
      if (metaSeenIds.has(d.id)) continue;
      if (!(await canRead(tenantDb, userRoleIds, d, userId))) continue;
      metaSeenIds.add(d.id);
      metadataCrossRefs.push({ ...(await enrichDocRow(d)), match_type: "Molecule" });
    }
  }

  const thisDocTA = await tenantDb.get<{ therapy_area_id: number | null; therapy_areas_json: string | null }>(
    "SELECT therapy_area_id, therapy_areas_json FROM documents WHERE id = ?",
    [docId],
  );
  const thisTherapyIds = new Set<number>();
  if (thisDocTA?.therapy_area_id != null) thisTherapyIds.add(thisDocTA.therapy_area_id);
  try {
    const arr = JSON.parse(thisDocTA?.therapy_areas_json ?? "[]") as number[];
    for (const id of arr) if (typeof id === "number") thisTherapyIds.add(id);
  } catch { /* ignore */ }
  const therapyAreaCrossRefs: WhereUsedDocRow[] = [];
  if (thisTherapyIds.size > 0) {
    const allDocs = await tenantDb.all<PartialDoc & { therapy_area_id: number | null; therapy_areas_json: string | null }>(
      "SELECT id, document_number, title, brand_id, category_id, division_id, current_stage_id, created_by, content_type, is_disabled, therapy_area_id, therapy_areas_json FROM documents WHERE id != ?",
      [docId],
    );
    for (const d of allDocs) {
      if (!(await canRead(tenantDb, userRoleIds, d, userId))) continue;
      const candIds = new Set<number>();
      if (d.therapy_area_id != null) candIds.add(d.therapy_area_id);
      try {
        const arr = JSON.parse(d.therapy_areas_json ?? "[]") as number[];
        for (const tid of arr) if (typeof tid === "number") candIds.add(tid);
      } catch { /* ignore */ }
      const hasOverlap = [...candIds].some((tid) => thisTherapyIds.has(tid));
      if (hasOverlap) therapyAreaCrossRefs.push(await enrichDocRow(d));
    }
  }

  return {
    summary: {
      referencing: referencingDocuments.length,
      claims: linkedClaims.length,
      metadata: metadataCrossRefs.length,
      therapyArea: therapyAreaCrossRefs.length,
    },
    referencingDocuments,
    linkedClaims,
    metadataCrossRefs,
    therapyAreaCrossRefs,
  };
}

router.get("/:id/where-used", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const format = typeof req.query.format === "string" ? req.query.format : "json";

  // Check cache (skip for CSV so we always return fresh data on explicit export)
  const cacheKey = `${req.tenantId!}:${id}:${userId}`;
  if (format !== "csv") {
    const cached = whereUsedCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.data);
      return;
    }
  }

  const result = await computeWhereUsed(req.tenantDb!, id, userId, userRoleIds);

  if (format !== "csv") {
    whereUsedCache.set(cacheKey, { expiresAt: Date.now() + WHERE_USED_TTL_MS, data: result });
    res.json(result);
    return;
  }

  // CSV export — flatten all 4 sections into one file
  const lines: string[] = [
    "Section,Type,ID,Document Number / Claim ID,Title / Claim Text,Brand,Stage / Approval Status,Match Type",
  ];
  // Always-quoted (this export's historic format) + formula-neutralised.
  const csvEscape = (v: string | null | undefined): string => csvCell(v, { alwaysQuote: true });
  for (const d of result.referencingDocuments) {
    lines.push([
      "Documents Referencing This One", "document",
      d.id, d.document_number, d.title, d.brand_name ?? "", d.current_stage_name ?? "", "",
    ].map(String).map(csvEscape).join(","));
  }
  for (const c of result.linkedClaims) {
    lines.push([
      "Claims Linked", "claim",
      c.id, `CLAIM-${c.id}`, c.claim_text.slice(0, 200), "", c.approval_status, c.claim_type,
    ].map(String).map(csvEscape).join(","));
  }
  for (const d of result.metadataCrossRefs) {
    lines.push([
      "SKU / Brand / Molecule Cross-References", "document",
      d.id, d.document_number, d.title, d.brand_name ?? "", d.current_stage_name ?? "", d.match_type ?? "",
    ].map(String).map(csvEscape).join(","));
  }
  for (const d of result.therapyAreaCrossRefs) {
    lines.push([
      "Therapy Area Cross-References", "document",
      d.id, d.document_number, d.title, d.brand_name ?? "", d.current_stage_name ?? "", "",
    ].map(String).map(csvEscape).join(","));
  }
  const csv = lines.join("\n");
  const filename = `where-used-${doc.document_number}.csv`;
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(csv);
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/revisions — major.minor version history for THIS
// document (document_versions rows, NOT the Step-17 document family). Read
// gated like the detail endpoint; no delete/mutation endpoints exist — the
// history is append-only by design.
// ---------------------------------------------------------------------------
router.get("/:id/revisions", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const rows = await req.tenantDb!.all<{
    id: number; version_number: number; major_version: number; minor_version: number;
    version_status: string; change_reason: string | null; created_by: number;
    created_at: string; created_by_name: string | null;
  }>(
    `SELECT dv.id, dv.version_number, dv.major_version, dv.minor_version,
            dv.version_status, dv.change_reason, dv.created_by, dv.created_at,
            (SELECT u.name FROM users u WHERE u.id = dv.created_by) AS created_by_name
       FROM document_versions dv
      WHERE dv.document_id = ?
      ORDER BY dv.version_number DESC`,
    [id],
  );
  res.json(rows.map((r) => ({
    ...r,
    version_label: `${r.major_version ?? 0}.${r.minor_version ?? 0}`,
    is_current: doc.current_version_id === r.id,
  })));
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/revisions/:revisionId — read-only snapshot of one
// version's data (used by the version viewer and the field-level compare).
// ---------------------------------------------------------------------------
router.get("/:id/revisions/:revisionId", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const revisionId = Number(req.params.revisionId);
  if (!Number.isFinite(id) || !Number.isFinite(revisionId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const row = await req.tenantDb!.get<DocumentVersionRow>(
    "SELECT * FROM document_versions WHERE id = ? AND document_id = ?",
    [revisionId, id],
  );
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json({
    id: row.id,
    version_number: row.version_number,
    version_label: `${row.major_version ?? 0}.${row.minor_version ?? 0}`,
    version_status: row.version_status,
    change_reason: row.change_reason,
    created_by: row.created_by,
    created_at: row.created_at,
    data: JSON.parse(row.data_json),
  });
});

// ---------------------------------------------------------------------------
// GET /api/documents/:id/versions — full version family (Step 17)
//
// Returns all documents in the same version family, ordered by version_number.
// The family is defined by traversing parent_document_id up to the root, then
// collecting all documents that share the same root ancestor.
// ---------------------------------------------------------------------------
router.get("/:id/versions", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // F1 — metadata companion endpoints are hidden from External Designers even
  // for their assigned documents; the restricted view exposes assets and
  // annotations only. (canRead already denies unassigned docs.)
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // Find the root ancestor by traversing parent_document_id chain
  let rootId = id;
  let cursor = doc;
  while (cursor.parent_document_id != null) {
    const parent = await req.tenantDb!.get<DocumentRow>(
      "SELECT * FROM documents WHERE id = ?",
      [cursor.parent_document_id],
    );
    if (!parent) break;
    rootId = parent.id;
    cursor = parent;
  }

  // Collect all descendants of the root (including root itself) using a
  // simple iterative BFS — SQLite doesn't support recursive CTEs on all
  // versions in use, so we keep it simple.
  const allInFamily: DocumentRow[] = [];
  const visited = new Set<number>();
  const queue: number[] = [rootId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const row = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [cur]);
    if (!row) continue;
    allInFamily.push(row);
    // Find all children of this document
    const children = await req.tenantDb!.all<{ id: number }>(
      "SELECT id FROM documents WHERE parent_document_id = ?",
      [cur],
    );
    for (const c of children) queue.push(c.id);
  }

  // Sort by version_number ASC
  allInFamily.sort((a, b) => a.version_number - b.version_number);

  // Enrich each row with stage name + approval code + status signals.
  // Per-row canRead gate: only expose family members the caller can actually
  // read. This prevents cross-stage metadata leakage within a family for
  // brand-scoped users who may not have access to all versions.
  const visibleFamily = [] as typeof allInFamily;
  for (const d of allInFamily) {
    if (await canRead(req.tenantDb!, userRoleIds, d, userId)) {
      visibleFamily.push(d);
    }
  }

  const enriched = await Promise.all(visibleFamily.map(async (d) => {
      const stage = await req.tenantDb!.get<{ id: number; name: string; issues_approval_code: number }>(
        "SELECT id, name, issues_approval_code FROM stages WHERE id = ?",
        [d.current_stage_id],
      );
      const approvalCode = await req.tenantDb!.get<{ code: string }>(
        "SELECT code FROM approval_codes WHERE document_id = ? ORDER BY issued_at DESC LIMIT 1",
        [d.id],
      );
      return {
        id: d.id,
        document_number: d.document_number,
        version_number: d.version_number,
        title: d.title,
        created_at: d.created_at,
        approved_at: d.approved_at,
        superseded_at: d.superseded_at,
        restart_reason: d.restart_reason,
        current_stage_id: d.current_stage_id,
        current_stage_name: stage?.name ?? null,
        approval_code: approvalCode?.code ?? null,
        is_current: d.id === id,
      };
    }));

  res.json(enriched);
});

// ---------------------------------------------------------------------------
// Claim anchors — bind an approved claim to a placemark on an asset page.
// GET/POST /api/documents/:id/claim-anchors
// DELETE /claim-anchors/:id lives in routes/assets.ts alongside annotations.
// ---------------------------------------------------------------------------

function validateAnchorGeometry(raw: unknown): string | null {
  let g: unknown = raw;
  if (typeof g === "string") {
    try { g = JSON.parse(g); } catch { return null; }
  }
  if (g == null || typeof g !== "object" || Array.isArray(g)) return null;
  const o = g as Record<string, unknown>;
  const kind = o.kind === "text" ? "text" : "rect";
  const x = Number(o.x), y = Number(o.y), w = Number(o.w), h = Number(o.h);
  for (const v of [x, y, w, h]) if (!Number.isFinite(v)) return null;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  if (w <= 0 || h <= 0 || x + w > 1.0001 || y + h > 1.0001) return null;
  const out: Record<string, unknown> = {
    kind,
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
    w: Math.min(1, w),
    h: Math.min(1, h),
  };
  if (kind === "text" && typeof o.quote === "string" && o.quote.trim()) {
    out.quote = o.quote.trim().slice(0, 500);
  }
  return JSON.stringify(out);
}

router.get("/:id/claim-anchors", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, req.session.userId!);
  if (designerCtx.isExternalDesigner) { res.status(403).json({ error: "forbidden" }); return; }

  const assetId = req.query.asset_id !== undefined ? Number(req.query.asset_id) : null;
  if (assetId !== null && !Number.isFinite(assetId)) {
    res.status(400).json({ error: "invalid_asset_id" }); return;
  }

  const rows = await req.tenantDb!.all(
    `SELECT ca.id, ca.asset_id, ca.page, ca.geometry_json, ca.claim_id,
            ca.document_claim_id, ca.created_by, ca.created_at,
            (SELECT name FROM users u WHERE u.id = ca.created_by) AS created_by_name,
            c.name AS claim_name, c.claim_text, c.claim_type, c.approval_status,
            c.version AS claim_version, c.approved_at AS claim_approved_at,
            (SELECT name FROM users u WHERE u.id = c.created_by) AS claim_author_name,
            (SELECT name FROM brands b WHERE b.id = c.brand_id) AS brand_name,
            (SELECT a.file_name FROM assets a WHERE a.id = ca.asset_id) AS asset_file_name
       FROM claim_anchors ca
       JOIN claims c ON c.id = ca.claim_id
      WHERE ca.document_id = ?
       ${assetId !== null ? "AND ca.asset_id = ?" : ""}
      ORDER BY ca.asset_id, ca.page, ca.created_at`,
    assetId !== null ? [id, assetId] : [id],
  ) as Array<Record<string, unknown> & { claim_id: number }>;

  // Reference materials ("supported by" list) per anchored claim.
  const refsByClaim = new Map<number, unknown[]>();
  if (rows.length > 0) {
    const claimIds = [...new Set(rows.map((r) => r.claim_id))];
    const refs = await req.tenantDb!.all<{
      claim_id: number; id: number; ref_type: string;
      ref_document_id: number | null; ref_pi_section_id: number | null;
      version_label: string | null; sort_order: number;
      title: string | null; document_number: string | null; section_code: string | null;
      // CMS-80: parent pi_documents.id for a pi_section ref, so the frontend
      // can link straight to that PI in the PI Documents list.
      pi_document_id: number | null;
    }>(
      `SELECT cr.claim_id, cr.id, cr.ref_type, cr.ref_document_id, cr.ref_pi_section_id,
              cr.version_label, cr.sort_order,
              CASE cr.ref_type
                WHEN 'document' THEN (SELECT d.title FROM documents d WHERE d.id = cr.ref_document_id)
                ELSE (SELECT ps.section_name FROM pi_sections ps WHERE ps.id = cr.ref_pi_section_id)
              END AS title,
              (SELECT d.document_number FROM documents d WHERE d.id = cr.ref_document_id) AS document_number,
              (SELECT ps.section_code FROM pi_sections ps WHERE ps.id = cr.ref_pi_section_id) AS section_code,
              (SELECT ps.pi_document_id FROM pi_sections ps WHERE ps.id = cr.ref_pi_section_id) AS pi_document_id
         FROM claim_references cr
        WHERE cr.claim_id IN (${claimIds.map(() => "?").join(",")})
        ORDER BY cr.sort_order, cr.id`,
      claimIds,
    );
    for (const r of refs) {
      const list = refsByClaim.get(r.claim_id) ?? [];
      list.push(r);
      refsByClaim.set(r.claim_id, list);
    }
  }

  // Substantiation: prefer document-scoped PI evidence, fall back to library rows.
  const subsByClaim = new Map<number, unknown[]>();
  if (rows.length > 0) {
    const claimIds = [...new Set(rows.map((r) => r.claim_id))];
    const subs = await req.tenantDb!.all<{
      claim_id: number; pi_section_id: number; page_reference: string | null;
      section_name: string; section_code: string | null; pi_title: string | null;
      document_id: number | null;
      // CMS-80: parent PI document id, so the frontend can link to it.
      pi_document_id: number;
    }>(
      `SELECT cps.claim_id, cps.pi_section_id, cps.page_reference, cps.document_id,
              ps.section_name, ps.section_code, ps.pi_document_id,
              (SELECT COALESCE((SELECT name FROM brands b WHERE b.id = pd.brand_id) || ' ', '') || 'PI v' || pd.version
                 FROM pi_documents pd WHERE pd.id = ps.pi_document_id) AS pi_title
         FROM claim_pi_sections cps
         JOIN pi_sections ps ON ps.id = cps.pi_section_id
        WHERE cps.claim_id IN (${claimIds.map(() => "?").join(",")})
          AND (cps.document_id = ? OR cps.document_id IS NULL)`,
      [...claimIds, id],
    );
    for (const s of subs.sort((a, b) => (b.document_id ?? 0) - (a.document_id ?? 0))) {
      const list = subsByClaim.get(s.claim_id) ?? [];
      if (!(list as Array<{ pi_section_id: number }>).some((e) => e.pi_section_id === s.pi_section_id)) {
        list.push({
          pi_section_id: s.pi_section_id,
          section_name: s.section_name,
          section_code: s.section_code,
          page_reference: s.page_reference,
          pi_title: s.pi_title,
          pi_document_id: s.pi_document_id,
        });
      }
      subsByClaim.set(s.claim_id, list);
    }
  }

  res.json(rows.map((r) => ({
    ...r,
    substantiation: subsByClaim.get(r.claim_id) ?? [],
    references: refsByClaim.get(r.claim_id) ?? [],
  })));
});

router.post("/:id/claim-anchors", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { asset_id?: unknown; page?: unknown; geometry_json?: unknown; claim_id?: unknown };
  const assetId = Number(body.asset_id);
  const claimId = Number(body.claim_id);
  const page = Number(body.page ?? 1);
  if (!Number.isFinite(assetId)) { res.status(400).json({ error: "asset_id required" }); return; }
  if (!Number.isFinite(claimId)) { res.status(400).json({ error: "claim_id required" }); return; }
  if (!Number.isInteger(page) || page < 1) { res.status(400).json({ error: "page must be integer >= 1" }); return; }
  const geometryJson = validateAnchorGeometry(body.geometry_json);
  if (!geometryJson) { res.status(400).json({ error: "invalid_geometry" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  if (await blockedByLegalHold(req, res, id)) return;
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) { res.status(403).json({ error: "forbidden" }); return; }
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  if (!(await canAnchorClaimsOnDocument(req.tenantDb!, doc, userId, userRoleIds))) {
    res.status(403).json({
      error: "forbidden",
      detail: "You do not have permission to anchor claims on this document at its current stage.",
    });
    return;
  }

  const asset = await req.tenantDb!.get<{ id: number; document_id: number }>(
    "SELECT id, document_id FROM assets WHERE id = ?", [assetId],
  );
  if (!asset || asset.document_id !== id) {
    res.status(404).json({ error: "asset_not_found" }); return;
  }

  const claim = await req.tenantDb!.get<{
    id: number; approval_status: string; brand_id: number | null; molecule_id: number | null;
  }>(
    "SELECT id, approval_status, brand_id, molecule_id FROM claims WHERE id = ?", [claimId],
  );
  if (!claim) { res.status(404).json({ error: "claim_not_found" }); return; }
  if (claim.approval_status !== "approved") {
    res.status(400).json({ error: `Only approved claims can be anchored (status: ${claim.approval_status})` });
    return;
  }
  // Brand scope only — same brand (or global/null) claims may be anchored even when
  // the claim's molecule differs from the document's. Seeded Foviscu claims are
  // bound to Nafithromycin while docs often use another Foviscu molecule; a
  // molecule match requirement made Link Claim unusable. Cross-brand still blocked.
  if (claim.brand_id != null && doc.brand_id != null && claim.brand_id !== doc.brand_id) {
    res.status(400).json({ error: "claim_out_of_scope", detail: "Claim belongs to a different brand" }); return;
  }

  // Ensure document↔claim link via full pipeline (PI mirror + Fair Balance).
  let linkInfo: ClaimLinkResult | null = null;
  try {
    linkInfo = await linkClaimToDocument(req, id, claimId, await lookupPairedSafety(req, claimId));
    invalidateWhereUsedCache(req.tenantId!, id);
  } catch (e) {
    if (!(e instanceof ClaimAlreadyLinkedError)) throw e;
  }
  const link = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM document_claims WHERE document_id = ? AND claim_id = ?", [id, claimId],
  );

  const ins = await req.tenantDb!.run(
    `INSERT INTO claim_anchors (document_id, asset_id, page, geometry_json, claim_id, document_claim_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, assetId, page, geometryJson, claimId, link?.id ?? null, userId],
  );
  const row = await req.tenantDb!.get(
    `SELECT ca.*, c.claim_text, c.claim_type, c.approval_status,
            (SELECT name FROM users u WHERE u.id = ca.created_by) AS created_by_name
       FROM claim_anchors ca JOIN claims c ON c.id = ca.claim_id
      WHERE ca.id = ?`,
    [ins.lastInsertRowid],
  );
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.claim_anchor",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "claim_anchor",
    targetId: Number(ins.lastInsertRowid),
    after: {
      document_number: doc.document_number,
      claim_id: claimId,
      asset_id: assetId,
      page,
    },
    fieldChanges: [{ field: "claim_anchor", old: null, new: claimId }],
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);
  res.status(201).json({
    ...(row as Record<string, unknown>),
    link_created: linkInfo !== null,
    auto_linked_safety_claims: linkInfo?.autoLinked ?? [],
    skipped_not_approved_safety_claims: linkInfo?.skippedNotApproved ?? [],
  });
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/auto-claim-scan — suggest claim ANCHORS.
// Read-only: extracts per-page text from PDF renditions and matches approved
// claims. Nothing is created — accepting a suggestion goes through POST
// /:id/claim-anchors. Scanning only needs read access.
//
// Roadmap #26: the scan orchestration this route used to carry inline now
// lives in services/claimSuggestions.ts's scanDocumentForClaimMatches, shared
// with the claim-LINK suggestion endpoints below. It was moved, not copied —
// one scan, two consumers, so the two flows cannot drift apart. This route's
// response shape is unchanged; it still reports per-(claim, asset, page)
// matches with anchor geometry, which is the granularity anchor placement
// needs and the link flow does not.
// ---------------------------------------------------------------------------
router.post("/:id/auto-claim-scan", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) { res.status(403).json({ error: "forbidden" }); return; }

  const body = (req.body ?? {}) as { asset_id?: unknown };
  const onlyAssetId = body.asset_id !== undefined ? Number(body.asset_id) : null;
  if (onlyAssetId !== null && !Number.isFinite(onlyAssetId)) {
    res.status(400).json({ error: "invalid_asset_id" }); return;
  }
  if (onlyAssetId !== null) {
    const exists = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM assets WHERE id = ? AND document_id = ?", [onlyAssetId, id],
    );
    if (!exists) { res.status(404).json({ error: "asset_not_found" }); return; }
  }

  const scan = await scanDocumentForClaimMatches({
    tenantId: req.tenantId!,
    tdb: req.tenantDb!,
    documentId: id,
    brandId: doc.brand_id,
    moleculeId: doc.molecule_id,
    onlyAssetId,
    onWarn: (err, assetId) =>
      req.log?.warn?.({ err, assetId }, "auto-claim-scan: extraction failed"),
  });

  const linkedClaimIds = new Set(
    (await req.tenantDb!.all<{ claim_id: number }>(
      "SELECT claim_id FROM document_claims WHERE document_id = ?", [id],
    )).map((r) => r.claim_id),
  );
  const anchored = new Set(
    (await req.tenantDb!.all<{ claim_id: number; asset_id: number; page: number }>(
      "SELECT claim_id, asset_id, page FROM claim_anchors WHERE document_id = ?", [id],
    )).map((r) => `${r.claim_id}:${r.asset_id}:${r.page}`),
  );

  res.json({
    scanned_assets: scan.scanned_file_names.length,
    scanned_file_names: scan.scanned_file_names,
    skipped_assets: scan.skipped_assets,
    claims_considered: scan.claims_considered,
    suggestions: scan.matches.map((m) => ({
      claim_id: m.claim_id,
      claim_text: m.claim_text,
      claim_type: m.claim_type,
      asset_id: m.asset_id,
      asset_file_name: m.asset_file_name,
      page: m.page,
      matched_snippet: m.matched_snippet,
      confidence: m.confidence,
      geometry: m.geometry,
      regions: m.regions,
      // Roadmap #25/#26: which wording produced the match. NULL = the claim's
      // own text; otherwise a claim_text_variations row.
      matched_variation_id: m.matched_variation_id,
      already_linked: linkedClaimIds.has(m.claim_id),
      already_anchored: anchored.has(`${m.claim_id}:${m.asset_id}:${m.page}`),
    })),
  });
});

// ---------------------------------------------------------------------------
// AI-assisted claims harvesting (Roadmap #29)
//
// POST /api/documents/:id/harvest-claims          — ask the model what claims
//                                                   this document makes
// POST /api/documents/:id/harvest-claims/accept   — create ONE draft claim
//
// A POST for the harvest rather than a GET, for two reasons: it makes a real,
// paid model call, and GETs in this codebase are cacheable reads. It creates
// nothing either way.
//
// Accepting is deliberately one claim per call rather than a batch. A reviewer
// reads and decides on each proposal individually — that is the whole point of
// the human step — and a batch endpoint would make "accept all" the path of
// least resistance for exactly the decision that must not be casual.
// ---------------------------------------------------------------------------
async function harvestClaimsEnabledForTenant(tenantId: number): Promise<boolean> {
  const tenant = await rawDb.get<{ harvest_claims_enabled: boolean }>(
    "SELECT harvest_claims_enabled FROM tenants WHERE id = ?",
    [tenantId],
  );
  return tenant?.harvest_claims_enabled === true;
}

async function requireHarvestClaimsEnabled(req: Request, res: Response): Promise<boolean> {
  if (await harvestClaimsEnabledForTenant(req.tenantId!)) return true;
  res.status(403).json({
    error: "harvest_claims_disabled",
    detail: "Harvest Claims is currently disabled. Please contact a Super Admin to enable it after completing the configuration.",
  });
  return false;
}

router.post("/:id/harvest-claims", async (req: Request, res: Response) => {
  if (!(await requireHarvestClaimsEnabled(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) { res.status(403).json({ error: "forbidden" }); return; }
  // Reading the document into a model is free of consequence, but it costs
  // money, so a view-only role does not get to spend it.
  if (await isViewOnlyRole(req.tenantDb!, userRoleIds)) {
    res.status(403).json({ error: "view_only_role" }); return;
  }
  if (await getActiveFeatureBinding(req.tenantId!, "harvest_claims")) {
    res.status(409).json({
      error: "harvest_agent_mapped",
      detail: "An agent is mapped to Harvest Claims. Reopen Harvest Claims to run the mapped workflow.",
    });
    return;
  }

  try {
    const result = await harvestClaimsFromDocument(req.tenantDb!, req.tenantId!, id, {
      includeAssets: (req.body ?? {}).include_assets !== false,
    });
    res.json(result);
  } catch (e) {
    // Exactly the shape every other AI feature returns when unconfigured —
    // a 503 with ai_unavailable, never a 500.
    if (e instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: e.message }); return;
    }
    throw e;
  }
});

router.post("/:id/harvest-claims/accept", async (req: Request, res: Response) => {
  if (!(await requireHarvestClaimsEnabled(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  // This creates a row in the CLAIMS LIBRARY, so it takes the library's own
  // write gate — the same Medical Reviewer / Tenant Admin rule
  // POST /api/admin/claims enforces, through the one shared check. Being able
  // to read a document is not authority to add to the claims library.
  if (!(await hasClaimsLibraryWriteRole(req.tenantDb!, userId))) {
    res.status(403).json({ error: "user lacks Medical Reviewer or Tenant Admin role" }); return;
  }

  const body = (req.body ?? {}) as {
    claim_text?: unknown; claim_type?: unknown;
    brand_id?: unknown; molecule_id?: unknown; indication_id?: unknown;
    pi_section_links?: unknown;
  };
  const piLinks = Array.isArray(body.pi_section_links)
    ? (body.pi_section_links as Array<{ pi_section_id: number; page_reference?: string | null }>)
        .filter((l) => Number.isFinite(Number(l?.pi_section_id)))
        .map((l) => ({ pi_section_id: Number(l.pi_section_id), page_reference: l.page_reference ?? null }))
    : [];

  try {
    const claimId = await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      return acceptHarvestedClaim(tdb, {
        claimText: String(body.claim_text ?? ""),
        claimType: String(body.claim_type ?? ""),
        // Default the scope to the source document's own brand/molecule: a
        // claim harvested from a piece of material is about that material's
        // product unless the reviewer says otherwise.
        brandId: body.brand_id === undefined ? doc.brand_id : (body.brand_id == null ? null : Number(body.brand_id)),
        moleculeId: body.molecule_id === undefined ? doc.molecule_id : (body.molecule_id == null ? null : Number(body.molecule_id)),
        indicationId: body.indication_id == null ? null : Number(body.indication_id),
        piLinks,
        sourceDocumentId: id,
      }, userId);
    });

    const claim = await req.tenantDb!.get("SELECT * FROM claims WHERE id = ?", [claimId]);
    void writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      action: "claim.harvested",
      tenantId: req.tenantId,
      module: "claims",
      entityType: "claim",
      entityId: String(claimId),
      entityLabel: String(body.claim_text ?? "").slice(0, 120),
      targetType: "document",
      targetId: id,
      after: { claim_id: claimId, source_document_id: id },
      reason: "claim created from an AI-harvested proposal (draft)",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);

    res.status(201).json(claim);
  } catch (e) {
    if (e instanceof HarvestAcceptError) { res.status(400).json({ error: e.message }); return; }
    if (e instanceof ClaimLibraryValidationError) { res.status(400).json({ error: e.message }); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/harvest-claims/create-batch
//
// Harvest extension: create the claims a reviewer ticked in ONE call, each with
// its PI-section links and safety pairings, optionally submitting them.
//
// This is deliberately NOT "accept all". Nothing is pre-selected on the client;
// the body must carry confirm_count equal to the number of claims being
// created (the same guard bulk document actions use), so a stray request cannot
// create a batch the reviewer did not count. Every claim still lands as an
// ordinary DRAFT; submitting goes through the same gates as the manual form;
// approval is untouched and stays with Medical.
//
// Per-item results (HTTP 200 even when some items fail): a batch of 25 with one
// refused efficacy claim should create the other 24 and say which one failed.
// ---------------------------------------------------------------------------
router.post("/:id/harvest-claims/create-batch", async (req: Request, res: Response) => {
  if (!(await requireHarvestClaimsEnabled(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (!(await hasClaimsLibraryWriteRole(req.tenantDb!, userId))) {
    res.status(403).json({ error: "user lacks Medical Reviewer or Tenant Admin role" }); return;
  }

  const body = (req.body ?? {}) as { items?: unknown; confirm_count?: unknown };
  const items = parseBatchItems(body.items);
  if (!Array.isArray(items)) { res.status(400).json({ error: items.error }); return; }
  if (Number(body.confirm_count) !== items.length) {
    res.status(400).json({
      error: "confirm_count_mismatch",
      detail: `confirm_count must equal the number of claims being created (${items.length}).`,
      max_batch: MAX_HARVEST_BATCH,
    });
    return;
  }

  const results = await createHarvestBatch({
    userId,
    document: { id, brand_id: doc.brand_id, molecule_id: doc.molecule_id },
    items,
    runInTx: (fn) => withTransaction(async (tx) => fn(getTenantDb(tx, req.tenantId!))),
  });

  const created = results.filter((r) => r.ok);
  for (const r of created) {
    const item = items.find((i) => i.client_id === r.client_id)!;
    void writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      action: "claim.harvested",
      tenantId: req.tenantId,
      module: "claims",
      entityType: "claim",
      entityId: String(r.claim_id),
      entityLabel: item.claim_text.slice(0, 120),
      targetType: "document",
      targetId: id,
      after: { claim_id: r.claim_id, source_document_id: id, batch_size: items.length, submitted: r.submitted === true },
      reason: "claim created from an AI-harvested proposal in a reviewed batch (draft)",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);
  }

  res.status(created.length > 0 ? 201 : 200).json({
    requested: items.length,
    created: created.length,
    failed: results.length - created.length,
    submitted: results.filter((r) => r.submitted).length,
    results,
  });
});

// ---------------------------------------------------------------------------
// Formal ISI linking (Roadmap #28)
//
// GET    /api/documents/:id/isi-links
// POST   /api/documents/:id/isi-links        { isi_document_id }
// DELETE /api/documents/:id/isi-links/:isiId
//
// Stored in document_references with reference_type = 'isi' — no new table.
// See services/isiPiLinkage.ts and pg-migrations/074 for why.
//
// The PI side of the same relationship (documents.pi_document_id) already has
// its own endpoint, PATCH /:id/pi-link, and is untouched here.
// ---------------------------------------------------------------------------
router.get("/:id/isi-links", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  res.json({ document_id: id, isi_links: await listIsiLinks(req.tenantDb!, id) });
});

/**
 * Candidate ISI documents for the picker: every readable document in this
 * tenant whose content subtype really is Important Safety Information.
 *
 * A dedicated endpoint rather than a new filter on GET /api/documents. That
 * list endpoint is the busiest read in the application, with pagination,
 * saved views, DAC scoping and a denormalisation pass over several tables;
 * adding a filter used by exactly one picker would be a change to all of it
 * for no benefit. This is a narrow query with the same read policy applied
 * per row.
 */
router.get("/:id/isi-candidates", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const rows = await req.tenantDb!.all<DocumentRow & { document_number: string; title: string }>(
    `SELECT d.*
       FROM documents d
       JOIN content_taxonomy ct ON ct.id = d.document_type_id
      WHERE ct.type_code = ? AND d.id <> ?
      ORDER BY d.document_number`,
    [ISI_CONTENT_SUBTYPE, id],
  );
  // Each candidate is itself filtered through canRead: the picker must not
  // enumerate documents outside the user's brand scope, the same rule the
  // reuse-suggestions endpoint follows for the documents it suggests.
  const visible: Array<{ id: number; document_number: string; title: string }> = [];
  for (const r of rows) {
    if (!(await canRead(req.tenantDb!, userRoleIds, r, userId))) continue;
    visible.push({ id: r.id, document_number: r.document_number, title: r.title });
  }
  res.json(visible);
});

router.post("/:id/isi-links", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  // Declaring which safety information a document carries is a content
  // decision about that document, so this takes the SAME gate stack PATCH
  // /:id/pi-link uses for the PI half of the relationship: read, then canEdit
  // on the current stage, then withdrawn, then legal hold, then the lock.
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const stage = await req.tenantDb!.get<StageRow>(
    "SELECT * FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  if (!stage || !(await canEdit(req.tenantDb!, userRoleIds, stage))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  if (await blockedByLegalHold(req, res, id)) return;
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }

  const targetId = Number((req.body ?? {}).isi_document_id);
  if (!Number.isFinite(targetId)) {
    res.status(400).json({ error: "isi_document_id is required" }); return;
  }
  try {
    await addIsiLink(req.tenantDb!, id, targetId);
  } catch (e) {
    if (e instanceof IsiLinkValidationError) { res.status(400).json({ error: e.message }); return; }
    throw e;
  }
  res.status(201).json({ document_id: id, isi_links: await listIsiLinks(req.tenantDb!, id) });
});

router.delete("/:id/isi-links/:isiId", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const isiId = Number(req.params.isiId);
  if (!Number.isFinite(id) || !Number.isFinite(isiId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const stage = await req.tenantDb!.get<StageRow>(
    "SELECT * FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  if (!stage || !(await canEdit(req.tenantDb!, userRoleIds, stage))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  if (await blockedByLegalHold(req, res, id)) return;
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  const removed = await removeIsiLink(req.tenantDb!, id, isiId);
  if (!removed) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ ok: true, document_id: id, isi_links: await listIsiLinks(req.tenantDb!, id) });
});

// ---------------------------------------------------------------------------
// Automated claims LINKING (Roadmap #26)
//
// GET  /api/documents/:id/claim-suggestions
// POST /api/documents/:id/claim-suggestions/scan
// POST /api/documents/:id/claim-suggestions/:claimId/accept
// POST /api/documents/:id/claim-suggestions/:claimId/dismiss
//
// Same interaction shape as the Smart Content Reuse suggestions above — list,
// accept, dismiss — over different data.
//
// The one deliberate addition to that shape is the separate /scan endpoint,
// and it exists for a specific reason. Auto-accept CREATES document_claims
// rows with no human action, and that mutation has real downstream
// consequences: the Fair Balance gate reads document_claims, so does the
// Where-Used index and the claim-withdrawal cascade. A user with read-only
// access listing suggestions must not be able to cause one. So the read
// endpoint reads stored suggestions and never scans, while scanning —
// including its auto-accepts — sits behind the same canModifyDocumentClaims
// gate POST /:id/claims uses. GET stays side-effect free, which is also just
// correct HTTP.
// ---------------------------------------------------------------------------

/** Shared preamble: load the document, apply the read gate, exclude External
 *  Designers (metadata companion endpoints are hidden from them everywhere
 *  else too). */
async function loadDocForClaimSuggestions(
  req: Request,
  res: Response,
): Promise<{ doc: DocumentRow; userId: number; userRoleIds: number[] } | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return null;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) { res.status(403).json({ error: "forbidden" }); return null; }
  return { doc, userId, userRoleIds };
}

/** The claim-modification gate, reused verbatim from POST /:id/claims — legal
 *  hold, document lock, then canModifyDocumentClaims. Not a second gate. */
async function guardClaimModification(
  req: Request,
  res: Response,
  doc: DocumentRow,
  userId: number,
  userRoleIds: number[],
): Promise<boolean> {
  if (await blockedByLegalHold(req, res, doc.id)) return false;
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return false;
  }
  if (!(await canModifyDocumentClaims(req.tenantDb!, doc, userId, userRoleIds))) {
    res.status(403).json({ error: "forbidden" }); return false;
  }
  return true;
}

router.get("/:id/claim-suggestions", async (req: Request, res: Response) => {
  const ctx = await loadDocForClaimSuggestions(req, res);
  if (!ctx) return;
  const suggestions = await listStoredClaimSuggestions(req.tenantDb!, ctx.doc.id);
  res.json({
    document_id: ctx.doc.id,
    auto_accept_min_confidence: AUTO_ACCEPT_MIN_CONFIDENCE,
    suggestions,
  });
});

router.post("/:id/claim-suggestions/scan", async (req: Request, res: Response) => {
  const ctx = await loadDocForClaimSuggestions(req, res);
  if (!ctx) return;
  if (!(await guardClaimModification(req, res, ctx.doc, ctx.userId, ctx.userRoleIds))) return;

  const result = await scanAndSuggest(
    req.tenantDb!,
    {
      tenantId: req.tenantId!,
      tdb: req.tenantDb!,
      documentId: ctx.doc.id,
      brandId: ctx.doc.brand_id,
      moleculeId: ctx.doc.molecule_id,
      onWarn: (err, assetId) =>
        req.log?.warn?.({ err, assetId }, "claim-suggestions scan: extraction failed"),
    },
    ctx.userId,
  );

  if (result.auto_accepted.length > 0) {
    invalidateWhereUsedCache(req.tenantId!, ctx.doc.id);
    void onDocumentEvent(rawDb, req.tenantId!, ctx.doc.id, "claims_changed");
    void writeAudit(rawDb, {
      actorId: ctx.userId,
      actorType: "user",
      action: "document.claim_auto_linked",
      tenantId: req.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(ctx.doc.id),
      entityLabel: `${ctx.doc.document_number} — ${ctx.doc.title}`,
      targetType: "document",
      targetId: ctx.doc.id,
      after: {
        auto_accepted_claim_ids: result.auto_accepted.map((a) => a.claim_id),
        threshold: AUTO_ACCEPT_MIN_CONFIDENCE,
      },
      reason: "claim auto-linked by scan at or above the auto-accept threshold",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);
  }

  res.json({
    document_id: ctx.doc.id,
    auto_accept_min_confidence: AUTO_ACCEPT_MIN_CONFIDENCE,
    scanned_assets: result.scanned_file_names.length,
    scanned_file_names: result.scanned_file_names,
    skipped_assets: result.skipped_assets,
    claims_considered: result.claims_considered,
    auto_accepted: result.auto_accepted,
    suggestions: result.suggestions,
  });
});

router.post("/:id/claim-suggestions/:claimId/accept", async (req: Request, res: Response) => {
  const ctx = await loadDocForClaimSuggestions(req, res);
  if (!ctx) return;
  const claimId = Number(req.params.claimId);
  if (!Number.isFinite(claimId)) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await guardClaimModification(req, res, ctx.doc, ctx.userId, ctx.userRoleIds))) return;

  try {
    const result = await acceptClaimSuggestion(req.tenantDb!, ctx.doc.id, claimId, ctx.userId);
    invalidateWhereUsedCache(req.tenantId!, ctx.doc.id);
    void onDocumentEvent(rawDb, req.tenantId!, ctx.doc.id, "claims_changed");
    void writeAudit(rawDb, {
      actorId: ctx.userId,
      actorType: "user",
      action: "document.claim_suggestion_accepted",
      tenantId: req.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(ctx.doc.id),
      entityLabel: `${ctx.doc.document_number} — ${ctx.doc.title}`,
      targetType: "document",
      targetId: ctx.doc.id,
      after: result,
      fieldChanges: [{ field: "claim", old: null, new: claimId }],
      reason: "claim suggestion accepted",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);
    void logActivity(rawDb, {
      tenantId: req.tenantId!,
      eventType: "claim_linked",
      actorUserId: ctx.userId,
      documentId: ctx.doc.id,
      documentTitle: `${ctx.doc.document_number} — ${ctx.doc.title}`,
      eventData: { claim_id: claimId, from_suggestion: true },
    });
    res.json(result);
  } catch (e) {
    if (e instanceof ClaimSuggestionError) {
      const status = e.message === "suggestion_not_found" || e.message === "claim_not_found" ? 404
        : e.message === "claim_not_approved" ? 400
        : 409;
      res.status(status).json({ error: e.message });
      return;
    }
    throw e;
  }
});

router.post("/:id/claim-suggestions/:claimId/dismiss", async (req: Request, res: Response) => {
  const ctx = await loadDocForClaimSuggestions(req, res);
  if (!ctx) return;
  const claimId = Number(req.params.claimId);
  if (!Number.isFinite(claimId)) { res.status(400).json({ error: "invalid_id" }); return; }
  // Same gate as accept (CMS-275 D275-2): a dismissal is permanent (a rescan
  // never brings it back), so a read-only user must not be able to make it.
  if (!(await guardClaimModification(req, res, ctx.doc, ctx.userId, ctx.userRoleIds))) return;
  try {
    await dismissClaimSuggestion(req.tenantDb!, ctx.doc.id, claimId, ctx.userId);
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof ClaimSuggestionError) {
      res.status(e.message === "suggestion_not_found" ? 404 : 409).json({ error: e.message });
      return;
    }
    throw e;
  }
});

/* ==================================================================== */
/* GET /:id/scorm-package — Roadmap #80, SCORM 1.2 export for an LMS    */
/* ==================================================================== */

/**
 * Download one approved document as a SCORM 1.2 package.
 *
 * Two gates, in this order, and the order is the point:
 *
 *   1. CAN THIS USER READ THIS DOCUMENT? The same `canReadNormal` / tenant-admin
 *      / external-designer checks `GET /:id` applies, unchanged. A SCORM export
 *      is a read of the document's content, so it cannot be a way around the
 *      read policy. `req.tenantDb` already confines every query to the caller's
 *      tenant, so a document id from another tenant simply does not resolve.
 *   2. IS THIS DOCUMENT APPROVED? Enforced inside buildScormPackage against the
 *      shared definition in services/crmDistribution.ts. Answering "not
 *      approved" only AFTER the read check means an unauthorised caller learns
 *      nothing about the approval state of a document they cannot see — 403
 *      before 400, always.
 *
 * GET rather than POST because it is a pure read that produces a file and holds
 * no state. It is audited all the same: an approved document leaving for a
 * training system is exactly the movement an MLR audit trail exists to record.
 */
router.get("/:id/scorm-package", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  const isAdmin = await isTenantAdmin(req.tenantDb!, userRoleIds);
  const normalRead = await canReadNormal(req.tenantDb!, userRoleIds, doc, userId);
  if (!isAdmin && !normalRead) { res.status(403).json({ error: "forbidden" }); return; }
  if (!isAdmin && await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner &&
      !(await externalDesignerCanAccess(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const built = await buildScormPackage(rawDb, req.tenantId!, id);
  if (!built.ok) {
    // 404 only for a document the reader could see but that vanished between
    // the two reads; everything else is a 400 naming the reason, so the UI can
    // say "watermark still rendering" rather than "export failed".
    res.status(built.error === "not_found" ? 404 : 400).json({ error: built.error });
    return;
  }

  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.scorm_export",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: id,
    after: {
      scorm_version: SCORM_VERSION,
      package_identifier: built.result.identifier,
      content_entry: built.result.contentEntry,
      bytes: built.result.buffer.length,
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });

  // fileName comes from scormPackageFileName, which runs the document number
  // through safeEntryName — so it cannot break out of the quoted value or
  // inject a header. Same rule as the annotations CSV in routes/assets.ts.
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${built.result.fileName}"`);
  res.setHeader("Content-Length", String(built.result.buffer.length));
  res.send(built.result.buffer);
});

export default router;
