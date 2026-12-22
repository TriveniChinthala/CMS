/**
 * Document bulk operations — transition, metadata update, archive.
 *
 * Design rule for this whole module, and the reason it is a thin loop rather
 * than a set of clever set-based statements:
 *
 *   EVERY bulk operation calls the SAME per-document function the single
 *   document route calls, once per document, unchanged.
 *
 * `performTransition` enforces role authorisation, the required-fields and
 * required-attachments gates, the assets/claims-before-Draft-exit rule, Fair
 * Balance validation, e-signature capture with password re-authentication, and
 * the hard guard that an approval code can never be issued without a captured
 * signature — and it writes a hash-chained audit row. A bulk endpoint that
 * re-implemented any part of that in a simplified form would be a compliance
 * regression in a regulated system, not an optimisation.
 *
 * A consequence worth stating plainly: the bulk transition request carries only
 * a comment, never an e-signature. Any document whose target stage requires a
 * signature (or issues an approval code) therefore FAILS through the normal
 * function, and that failure surfaces as a per-document entry in `errors`. That
 * is the correct behaviour — those documents must be transitioned one at a time
 * through the signing dialog.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { canonicaliseCountryValue } from "../lib/countryCodes.js";
import { writeAudit } from "./audit.js";
import { resolveEffectiveRoles } from "./delegation.js";
import { isUnderLegalHold } from "./dam/legal-hold.js";
import { FairBalanceViolationError } from "./fairBalance.js";
import { IsiPiLinkageError } from "./isiPiLinkage.js";
import { onDocumentEvent } from "./analytics/document-hooks.js";
import { RequiredFieldsMissingError } from "./requiredFields.js";
import { logger } from "../lib/logger.js";
import { resolveStageTransitionNotice } from "./notifications.js";
import { activeNotificationDigest } from "./notificationDigest.js";
import {
  AssigneeRequiredError,
  InvalidAssigneeError,
  LegalHoldError,
  PreTransitionValidationError,
  TransitionConflictError,
  TransitionForbiddenError,
  TransitionValidationError,
  canEdit,
  canRead,
  isDocumentLocked,
  isDocumentWithdrawn,
  isTenantAdmin,
  listAvailableTransitions,
  performTransition,
  updateDocumentData,
  type DocumentRow,
  type StageRow,
} from "./document.js";

/**
 * Hard ceiling for the SYNCHRONOUS service loops below (bulkTransition,
 * bulkUpdateMetadata, bulkArchive) — matches the DAM ZIP export's own cap.
 * Nothing on the HTTP surface runs these loops inside a request any more:
 * the routes queue an asynchronous bulk job instead (services/bulkJobs.ts),
 * whose ceiling is MAX_ASYNC_BULK_DOCUMENTS. The loops stay for direct
 * service callers and keep this cap.
 */
export const MAX_BULK_DOCUMENTS = 500;

/**
 * Ceiling for one asynchronous bulk job (Veeva's bulk-action limit is 1,000
 * documents). Also the cap on "select all matching" and on the cart.
 */
export const MAX_ASYNC_BULK_DOCUMENTS = 1000;

export interface BulkItemError {
  document_id: number;
  error: string;
  message?: string;
  /** HTTP status the equivalent single-document call would have returned. */
  status?: number;
}

export interface BulkResult {
  succeeded: number;
  failed: number;
  errors: BulkItemError[];
  /** Ids that completed, for the client to refresh/deselect. */
  succeeded_ids: number[];
}

export interface BulkActorContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * The per-document outcome every bulk path reports — the synchronous loops
 * fold these into BulkResult, the job runner stores them verbatim.
 */
export interface BulkItemOutcome {
  document_id: number;
  ok: boolean;
  error?: string;
  message?: string;
  /** HTTP status the equivalent single-document call would have returned. */
  status?: number;
  /** Informational note on success (e.g. "unchanged", "already_present"). */
  note?: string;
}

/**
 * Everything a per-document bulk step needs that depends only on the caller,
 * resolved once per batch rather than once per document.
 */
export interface BulkContext extends BulkActorContext {
  rawDb: Db;
  tdb: TenantDb;
  tenantId: number;
  userId: number;
  effectiveRoleIds: number[];
  isAdmin: boolean;
}

export async function buildBulkContext(
  rawDb: Db,
  tenantId: number,
  userId: number,
  actor: BulkActorContext = {},
): Promise<BulkContext> {
  const tdb = getTenantDb(rawDb, tenantId);
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const isAdmin = await isTenantAdmin(tdb, effectiveRoleIds);
  return {
    rawDb, tdb, tenantId, userId, effectiveRoleIds, isAdmin,
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null,
  };
}

function okOutcome(documentId: number, note?: string): BulkItemOutcome {
  return note ? { document_id: documentId, ok: true, note } : { document_id: documentId, ok: true };
}

function failOutcome(documentId: number, error: string, status: number, message?: string): BulkItemOutcome {
  const o: BulkItemOutcome = { document_id: documentId, ok: false, error, status };
  if (message) o.message = message;
  return o;
}

/** Fold per-document outcomes into the historic BulkResult shape. */
export function foldOutcomes(outcomes: BulkItemOutcome[]): BulkResult {
  const r = emptyResult();
  for (const o of outcomes) {
    if (o.ok) { r.succeeded += 1; r.succeeded_ids.push(o.document_id); continue; }
    r.failed += 1;
    r.errors.push({ document_id: o.document_id, error: o.error ?? "failed", status: o.status, message: o.message });
  }
  return r;
}

const LEGAL_HOLD_MESSAGE = "This document is under an active legal hold.";

function emptyResult(): BulkResult {
  return { succeeded: 0, failed: 0, errors: [], succeeded_ids: [] };
}

/** Normalise and de-duplicate an incoming id list. */
export function parseDocumentIds(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: number[] = [];
  for (const value of list) {
    const n = Number(value);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Map a thrown error to the same {code, status} the single-document route would
 * have produced, so a bulk failure reads identically to the one-at-a-time one.
 */
export function describeTransitionError(e: unknown): { error: string; message?: string; status: number } {
  if (e instanceof FairBalanceViolationError) {
    return { error: "fair_balance_violation", message: e.message, status: 400 };
  }
  // Roadmap #28 — same code and status the single-document route returns, so a
  // row blocked by the ISI/PI gate inside a batch reads identically to the same
  // document blocked on its own.
  if (e instanceof IsiPiLinkageError) {
    return { error: "isi_pi_linkage_violation", message: e.message, status: 400 };
  }
  if (e instanceof PreTransitionValidationError) {
    const d = e.details;
    const missing = [d.missing_assets ? "an asset" : null, d.missing_claims ? "a linked claim" : null]
      .filter(Boolean).join(" and ");
    return {
      error: "pre_transition_validation_failed",
      message: missing ? `Document is missing ${missing}.` : e.message,
      status: 400,
    };
  }
  // Same code and status the single-document transition route answers with.
  if (e instanceof LegalHoldError) return { error: "legal_hold", message: e.message, status: 423 };
  if (e instanceof AssigneeRequiredError) return { error: "assignee_required", status: 400 };
  if (e instanceof InvalidAssigneeError) {
    return { error: "invalid_assignee", message: e.message, status: 400 };
  }
  if (e instanceof TransitionConflictError) return { error: e.message, status: 409 };
  if (e instanceof TransitionForbiddenError) return { error: e.message, status: 403 };
  if (e instanceof TransitionValidationError) return { error: e.message, status: 400 };
  return { error: "transition_failed", message: (e as Error).message, status: 500 };
}

// ---------------------------------------------------------------------------
// a. Bulk state change
// ---------------------------------------------------------------------------

export interface BulkTransitionInput extends BulkActorContext {
  documentIds: number[];
  targetStageId: number;
  comment?: string;
  /**
   * Optional, and beyond the literal spec body — but a forward transition into
   * a stage that HAS role-holders requires an assignee (performTransition
   * throws AssigneeRequiredError otherwise), so without this every such batch
   * would fail wholesale. It is passed straight through and validated per
   * document by performTransition, which rejects anyone who is not an eligible
   * assignee for that document's target stage.
   */
  assignedUserId?: number | null;
}

/**
 * Move each document to `targetStageId` via its own real transition.
 *
 * The request names a TARGET STAGE, but `performTransition` is driven by a
 * transition id — the same stage pair can have several transitions with
 * different action types and required roles. Resolution goes through
 * `listAvailableTransitions`, which already applies `canTransition`, so the
 * transition picked is one this user is actually entitled to take. A document
 * with no such transition fails with `transition_not_available` instead of
 * being forced onto an arbitrary edge.
 */
/**
 * Read-only gate check for a transition, WITHOUT the target: the checks that
 * decide whether this caller may move this document at all. Used by
 * calculate-permissions; the real gates run again inside transitionOne /
 * performTransition, so this can never be the only line of defence.
 */
export async function precheckTransition(
  ctx: BulkContext,
  doc: DocumentRow | undefined,
): Promise<BulkItemOutcome | null> {
  if (!doc) return failOutcome(0, "not_found", 404);
  if (!(await canRead(ctx.tdb, ctx.effectiveRoleIds, doc, ctx.userId))) return failOutcome(doc.id, "forbidden", 403);
  if (await isUnderLegalHold(ctx.rawDb, ctx.tenantId, "document", doc.id)) {
    return failOutcome(doc.id, "legal_hold", 423, LEGAL_HOLD_MESSAGE);
  }
  const available = await listAvailableTransitions(ctx.tdb, ctx.userId, doc.id);
  if (available.length === 0) return failOutcome(doc.id, "transition_not_available", 403);
  return null;
}

export interface TransitionStepInput {
  targetStageId: number;
  comment?: string;
  assignedUserId?: number | null;
}

/**
 * Move ONE document to `targetStageId` through its own real transition. The
 * body of the historic bulkTransition loop, unchanged, so the synchronous loop
 * and the asynchronous job runner run exactly the same gates.
 */
export async function transitionOne(
  ctx: BulkContext,
  documentId: number,
  input: TransitionStepInput,
): Promise<BulkItemOutcome> {
  const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) return failOutcome(documentId, "not_found", 404);

  // Brand-scope DAC, exactly as handlePerformTransition does it before any
  // work happens: performTransition re-checks role grants, never brand
  // visibility, so the gate has to live on this side of the call.
  if (!(await canRead(ctx.tdb, ctx.effectiveRoleIds, doc, ctx.userId))) return failOutcome(documentId, "forbidden", 403);

  if (doc.current_stage_id === input.targetStageId) return failOutcome(documentId, "already_in_target_stage", 409);

  let transitionId: number;
  try {
    const available = await listAvailableTransitions(ctx.tdb, ctx.userId, documentId);
    const match = available.find((a) => a.transition.to_stage_id === input.targetStageId);
    if (!match) return failOutcome(documentId, "transition_not_available", 403);
    transitionId = match.transition.id;
  } catch (e) {
    return failOutcome(documentId, "transition_lookup_failed", 500, (e as Error).message);
  }

  try {
    // The real engine. No signing context is supplied and none is invented:
    // a stage that requires an e-signature legitimately rejects this call.
    const result = await performTransition(ctx.rawDb, ctx.tenantId, ctx.userId, {
      documentId,
      transitionId,
      comment: input.comment,
      assignedUserId: input.assignedUserId ?? null,
      ipAddress: ctx.ipAddress ?? null,
      userAgent: ctx.userAgent ?? null,
    });
    // Inside a bulk job, the stage notice the single-document route would
    // send goes into the job's digest instead — same recipients, one summary
    // per person when the job ends (tracker M7). A bulk transition never
    // issues an approval code (no signature), so there is no approval notice.
    const digest = activeNotificationDigest();
    if (digest) {
      try {
        const notice = await resolveStageTransitionNotice(ctx.tdb, {
          documentId, transitionId, documentTransitionId: result.documentTransitionId,
          parallel: result.parallel, actorId: ctx.userId, comment: input.comment,
        });
        if (notice && notice.recipientIds.length > 0) {
          digest.add({
            kind: notice.event === "stage_transition_sendback" ? "stage_sendback" : "stage_forward",
            document_id: documentId,
            document_number: notice.doc.document_number,
            title: notice.doc.title,
            detail: notice.toStageName,
            link_url: null,
            recipient_ids: notice.recipientIds,
          });
        }
      } catch (e) {
        logger.error({ err: (e as Error).message, documentId }, "bulk transition: notice not collected");
      }
    }
    return okOutcome(documentId);
  } catch (e) {
    const described = describeTransitionError(e);
    return failOutcome(documentId, described.error, described.status, described.message);
  }
}

/** Batch-level audit row for a bulk transition (per-document rows are written
 *  by performTransition itself). */
export async function auditBulkTransition(
  ctx: BulkContext,
  input: TransitionStepInput & { requested: number; succeeded: number; failed: number; jobId?: number },
): Promise<void> {
  await writeAudit(ctx.rawDb, {
    actorId: ctx.userId,
    actorType: "user",
    action: "document.bulk_transition",
    tenantId: ctx.tenantId,
    module: "documents",
    targetType: "document",
    targetId: null,
    after: {
      requested: input.requested,
      target_stage_id: input.targetStageId,
      succeeded: input.succeeded,
      failed: input.failed,
      ...(input.jobId != null ? { bulk_job_id: input.jobId } : {}),
    },
    ipAddress: ctx.ipAddress ?? null,
    userAgent: ctx.userAgent ?? null,
    source: "api",
  }).catch(() => undefined);
}

export async function bulkTransition(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: BulkTransitionInput,
): Promise<BulkResult> {
  const ctx = await buildBulkContext(rawDb, tenantId, userId, input);
  const outcomes: BulkItemOutcome[] = [];
  for (const documentId of input.documentIds) {
    outcomes.push(await transitionOne(ctx, documentId, input));
  }
  const result = foldOutcomes(outcomes);
  await auditBulkTransition(ctx, {
    ...input, requested: input.documentIds.length, succeeded: result.succeeded, failed: result.failed,
  });
  return result;
}

// ---------------------------------------------------------------------------
// b. Bulk metadata update
// ---------------------------------------------------------------------------

/**
 * The field allowlist. It is deliberately the SAME one the single-document
 * `PATCH /api/documents/:id` accepts — that handler takes `data` (the dynamic
 * per-object-type field payload, validated against field_definitions by
 * updateDocumentData) and `division_id`, and nothing else.
 *
 * Accepting an arbitrary `{ field: value }` map onto a raw UPDATE, which is
 * what the feature spec's wording suggests, would let a caller overwrite
 * tenant_id, lifecycle_id, current_stage_id, id or any other structurally
 * load-bearing column. Anything outside this list is rejected for the whole
 * request before a single row is touched.
 */
export const BULK_UPDATABLE_FIELDS = ["data", "data_patch", "division_id", "change_reason"] as const;

/**
 * `data_patch` (Veeva "Edit Fields" parity) — a MERGE into each document's
 * current data rather than a replacement of it:
 *
 *   { set: { <field slug>: <value>, … }, clear: [<field slug>, …] }
 *
 * Each document's current version data is read, the named keys are set or
 * removed, every other key is carried over untouched, and the merged object
 * goes through the SAME updateDocumentData path the single-document PATCH
 * uses (new minor version, denormalised columns refreshed, relational
 * reference validation). Draft-stage + creator-only + mandatory change_reason
 * are unchanged. A field the document's content type does not define fails
 * that document — a patch never invents keys.
 */
export interface DataPatch {
  set: Record<string, unknown>;
  clear: string[];
}

/**
 * Field types that can NOT be bulk-edited: the ones the create form cannot
 * fill at all, and the dependent pickers whose option list is filtered by
 * another field on the same document (SKU by brand, indication by molecule) —
 * the Veeva "fields with dependencies" exclusion. Setting one of those to the
 * same value across documents with different parents would be wrong for most
 * of them, so it is refused up front instead of failing row by row.
 */
export const NON_BULK_EDITABLE_FIELD_TYPES = new Set([
  "claim_reference", "pi_section_picker", "file_upload", "lookup",
  "sku_picker", "indication_picker", "product_picker",
]);

export interface BulkUpdateInput extends BulkActorContext {
  documentIds: number[];
  updates: Record<string, unknown>;
}

export class BulkUpdateRejectedError extends Error {
  constructor(public readonly fields: string[], message = "unsupported_fields") {
    super(message);
    this.name = "BulkUpdateRejectedError";
  }
}

/** A validated, batch-level update — prepared ONCE, applied per document. */
export interface PreparedBulkUpdate {
  hasData: boolean;
  data: Record<string, unknown> | null;
  dataPatch: DataPatch | null;
  hasDivision: boolean;
  divisionId: number | null;
  changeReason: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validate the whole update before a single row is touched. Anything outside
 * the allowlist, a malformed patch, a missing change_reason, or an invalid
 * division rejects the request outright.
 */
export async function prepareBulkUpdate(
  tdb: TenantDb,
  updates: Record<string, unknown>,
): Promise<PreparedBulkUpdate> {
  const hasData = "data" in (updates ?? {});
  const hasPatch = "data_patch" in (updates ?? {});
  const changeReason = typeof updates?.change_reason === "string" ? updates.change_reason.trim() : "";
  // Its own code, checked FIRST: change_reason IS a supported field, it is
  // just missing — reporting it under unsupported_fields (e.g. when the
  // reason was sent as `reason`) sent callers looking for a typo (B5 / L2).
  if ((hasData || hasPatch) && !changeReason) {
    throw new BulkUpdateRejectedError(["change_reason"], "change_reason_required");
  }

  const unsupported = Object.keys(updates ?? {}).filter(
    (k) => !(BULK_UPDATABLE_FIELDS as readonly string[]).includes(k),
  );
  if (unsupported.length > 0) throw new BulkUpdateRejectedError(unsupported);

  const hasDivision = "division_id" in updates;
  if (!hasData && !hasPatch && !hasDivision) throw new BulkUpdateRejectedError([]);
  // Replace-everything and merge in one request would be ambiguous.
  if (hasData && hasPatch) throw new BulkUpdateRejectedError(["data", "data_patch"], "data_and_data_patch");

  const data = updates.data;
  if (hasData && !isPlainObject(data)) throw new BulkUpdateRejectedError(["data"]);

  let dataPatch: DataPatch | null = null;
  if (hasPatch) {
    const raw = updates.data_patch;
    if (!isPlainObject(raw)) throw new BulkUpdateRejectedError(["data_patch"]);
    const set = raw.set === undefined ? {} : raw.set;
    const clear = raw.clear === undefined ? [] : raw.clear;
    if (!isPlainObject(set) || !Array.isArray(clear) || !clear.every((c) => typeof c === "string" && c.trim() !== "")) {
      throw new BulkUpdateRejectedError(["data_patch"]);
    }
    const clearKeys = Array.from(new Set((clear as string[]).map((c) => c.trim())));
    const setKeys = Object.keys(set);
    if (setKeys.length === 0 && clearKeys.length === 0) throw new BulkUpdateRejectedError(["data_patch"], "empty_data_patch");
    if (setKeys.some((k) => clearKeys.includes(k))) {
      throw new BulkUpdateRejectedError(["data_patch"], "field_both_set_and_cleared");
    }
    dataPatch = { set, clear: clearKeys };
  }

  // Validate the division once, not once per document — it is the same value
  // for the whole batch and an invalid one should fail the request outright.
  let divisionId: number | null = null;
  if (hasDivision) {
    const raw = updates.division_id;
    if (raw !== null) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) throw new BulkUpdateRejectedError(["division_id"]);
      const div = await tdb.get<{ id: number; status: string }>(
        "SELECT id, status FROM divisions WHERE id = ?", [n],
      );
      if (!div || div.status !== "active") throw new BulkUpdateRejectedError(["division_id"]);
      divisionId = n;
    }
  }

  return {
    hasData: hasData || hasPatch,
    data: hasData ? (data as Record<string, unknown>) : null,
    dataPatch,
    hasDivision,
    divisionId,
    changeReason,
  };
}

async function applyDivisionUpdate(
  ctx: BulkContext,
  doc: DocumentRow,
  divisionId: number | null,
): Promise<void> {
  if (divisionId === doc.division_id) return;
  await ctx.tdb.run("UPDATE documents SET division_id = ? WHERE id = ?", [divisionId, doc.id]);
  await writeAudit(ctx.rawDb, {
    actorId: ctx.userId,
    actorType: "user",
    action: "document.division_change",
    tenantId: ctx.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(doc.id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: doc.id,
    before: { division_id: doc.division_id },
    after: { division_id: divisionId, document_number: doc.document_number },
    ipAddress: ctx.ipAddress ?? null,
    userAgent: ctx.userAgent ?? null,
    source: "api",
  }).catch(() => undefined);
}

/**
 * The PATCH /:id gate ladder for one document, in the same order, without
 * writing anything. Returns null when the update may proceed.
 */
export async function precheckUpdate(
  ctx: BulkContext,
  doc: DocumentRow | undefined,
  update: Pick<PreparedBulkUpdate, "hasData" | "hasDivision">,
): Promise<BulkItemOutcome | null> {
  if (!doc) return failOutcome(0, "not_found", 404);
  if (!(await canRead(ctx.tdb, ctx.effectiveRoleIds, doc, ctx.userId))) return failOutcome(doc.id, "forbidden", 403);
  // The single-document PATCH answers 423 for a held document before any
  // other write gate; the bulk path now does the same (it previously relied
  // on the content lock alone, which a Draft under hold does not have).
  if (await isUnderLegalHold(ctx.rawDb, ctx.tenantId, "document", doc.id)) {
    return failOutcome(doc.id, "legal_hold", 423, LEGAL_HOLD_MESSAGE);
  }
  const stage = await ctx.tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return failOutcome(doc.id, "stage_missing", 500);

  const divisionOnlyAsAdmin = update.hasDivision && !update.hasData && ctx.isAdmin;
  if (!divisionOnlyAsAdmin) {
    if (await isDocumentLocked(ctx.tdb, doc)) return failOutcome(doc.id, "document_locked", 403);
    if (update.hasData) {
      // CMS-91: editing document data is Draft-stage-and-creator-only. No
      // admin fallback in the single-document path, and none here either.
      if (stage.order_index !== 0) {
        return failOutcome(doc.id, "forbidden", 403, "Document data can only be edited while the document is in its Draft stage.");
      }
      if (doc.created_by !== ctx.userId) {
        return failOutcome(doc.id, "forbidden", 403, "Only the document's creator can edit its data.");
      }
    } else if (doc.created_by !== ctx.userId && !(await canEdit(ctx.tdb, ctx.effectiveRoleIds, stage))) {
      return failOutcome(doc.id, "forbidden", 403);
    }
  }
  return null;
}

const COUNTRY_FIELD_TYPES: ReadonlySet<string> = new Set(["country_picker", "country_multi_picker"]);

/** Apply a data_patch to a document's current data. Pure. */
export function mergeDataPatch(
  current: Record<string, unknown>,
  patch: DataPatch,
): { merged: Record<string, unknown>; changed: string[] } {
  const merged: Record<string, unknown> = { ...current };
  const changed: string[] = [];
  for (const [k, v] of Object.entries(patch.set)) {
    if (JSON.stringify(current[k]) !== JSON.stringify(v)) changed.push(k);
    merged[k] = v;
  }
  for (const k of patch.clear) {
    if (k in merged) {
      const v = merged[k];
      const empty = v == null || v === "" || (Array.isArray(v) && v.length === 0);
      if (!empty) changed.push(k);
      delete merged[k];
    }
  }
  return { merged, changed };
}

/** Apply a prepared update to ONE document through the single-document path. */
export async function updateOne(
  ctx: BulkContext,
  documentId: number,
  update: PreparedBulkUpdate,
): Promise<BulkItemOutcome> {
  const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) return failOutcome(documentId, "not_found", 404);
  const gate = await precheckUpdate(ctx, doc, update);
  if (gate) return { ...gate, document_id: documentId };

  try {
    if (update.hasDivision) await applyDivisionUpdate(ctx, doc, update.divisionId);
    if (!update.hasData) return okOutcome(documentId);

    const beforeVersion = doc.current_version_id != null
      ? await ctx.tdb.get<{ data_json: string }>(
          "SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id],
        )
      : undefined;
    let before: Record<string, unknown> = {};
    try {
      const parsed = beforeVersion ? JSON.parse(beforeVersion.data_json) : {};
      if (isPlainObject(parsed)) before = parsed;
    } catch { before = {}; }

    let nextData: Record<string, unknown>;
    let changedFields: string[];
    if (update.dataPatch) {
      // Only keys the document's own content type defines, and only ones that
      // may be bulk-edited — a patch never invents or overwrites structure.
      const fds = await ctx.tdb.all<{ slug: string; field_type: string }>(
        "SELECT slug, field_type FROM field_definitions WHERE object_type_id = ?", [doc.object_type_id],
      );
      const bySlug = new Map(fds.map((f) => [f.slug, f.field_type]));
      const keys = [...Object.keys(update.dataPatch.set), ...update.dataPatch.clear];
      const unknown = keys.filter((k) => !bySlug.has(k));
      if (unknown.length > 0) {
        return failOutcome(documentId, "field_not_on_content_type", 400,
          `This document's content type has no field ${unknown.map((k) => `"${k}"`).join(", ")}.`);
      }
      const locked = keys.filter((k) => NON_BULK_EDITABLE_FIELD_TYPES.has(bySlug.get(k)!));
      if (locked.length > 0) {
        return failOutcome(documentId, "field_not_bulk_editable", 400,
          `Field ${locked.map((k) => `"${k}"`).join(", ")} cannot be edited in bulk.`);
      }
      // M13 — country values in either ISO spelling are compared and stored canonical.
      const set = Object.fromEntries(Object.entries(update.dataPatch.set).map(([k, v]) => [
        k, COUNTRY_FIELD_TYPES.has(bySlug.get(k)!) ? canonicaliseCountryValue(v) : v,
      ]));
      const { merged, changed } = mergeDataPatch(before, { ...update.dataPatch, set });
      if (changed.length === 0) return okOutcome(documentId, "unchanged");
      nextData = merged;
      changedFields = changed;
    } else {
      nextData = update.data!;
      changedFields = ["product_hierarchy"];
    }

    await updateDocumentData(
      ctx.rawDb, ctx.tenantId, ctx.userId, documentId, nextData, update.changeReason,
    );
    await writeAudit(ctx.rawDb, {
      actorId: ctx.userId,
      actorType: "user",
      action: "document.data_edit",
      tenantId: ctx.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(documentId),
      entityLabel: `${doc.document_number} — ${doc.title}`,
      targetType: "document",
      targetId: documentId,
      before,
      after: { document_number: doc.document_number, data: nextData },
      fieldChanges: update.dataPatch
        ? changedFields.map((f) => ({
            field: f,
            old: before[f] === undefined ? null : JSON.stringify(before[f]),
            new: nextData[f] === undefined ? null : JSON.stringify(nextData[f]),
          }))
        : [{ field: "product_hierarchy", old: "(previous)", new: "(updated)" }],
      reason: update.changeReason,
      ipAddress: ctx.ipAddress ?? null,
      userAgent: ctx.userAgent ?? null,
      source: "api",
    }).catch(() => undefined);
    // The single PATCH route re-runs the metadata-keyed engines after a data
    // edit; so does the bulk path.
    void onDocumentEvent(ctx.rawDb, ctx.tenantId, documentId, "metadata_changed");
    return okOutcome(documentId);
  } catch (e) {
    // Blocker 5: updateDocumentData refuses to empty a required field that
    // has a value (no-worsening rule, services/requiredFields.ts).
    if (e instanceof RequiredFieldsMissingError) {
      return failOutcome(documentId, e.code, 400, e.message);
    }
    return failOutcome(documentId, "update_failed", 400, (e as Error).message);
  }
}

export async function bulkUpdateMetadata(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: BulkUpdateInput,
): Promise<BulkResult> {
  const tdb = getTenantDb(rawDb, tenantId);
  const update = await prepareBulkUpdate(tdb, input.updates ?? {});
  const ctx = await buildBulkContext(rawDb, tenantId, userId, input);
  const outcomes: BulkItemOutcome[] = [];
  for (const documentId of input.documentIds) outcomes.push(await updateOne(ctx, documentId, update));
  return foldOutcomes(outcomes);
}

// ---------------------------------------------------------------------------
// d. Bulk archive (soft-disable)
//
// There is no document delete and no "Archived" lifecycle state in this
// codebase — the seeded document_states are Draft / In Review / Approved /
// Rejected for Distribution / Withdrawn, and stages map onto those. The only
// existing "make it go away" mechanism on a document is the `is_disabled` flag
// (migration 015), toggled by PATCH /api/documents/:id/disable-status, which
// hides the document from every non-admin read surface without touching the
// stage, transitions or locks.
//
// Bulk archive is therefore that same flag set in bulk, through the same gates,
// rather than a new lifecycle state the rest of the app would not understand.
// ---------------------------------------------------------------------------

export interface BulkArchiveInput extends BulkActorContext {
  documentIds: number[];
  /** false un-archives (re-enables), mirroring the single-document toggle. */
  archive?: boolean;
}

/** Gate check for (un)archiving one document, without writing. */
export async function precheckArchive(
  ctx: BulkContext,
  doc: DocumentRow | undefined,
  archive: boolean,
): Promise<BulkItemOutcome | null> {
  if (!doc) return failOutcome(0, "not_found", 404);
  // The route is tenant-admin only (requireTenantAdmin), mirroring the
  // single-document disable toggle; the job runner re-checks it here.
  if (!ctx.isAdmin) return failOutcome(doc.id, "forbidden", 403, "Only a tenant admin can archive documents.");
  if (await isDocumentWithdrawn(ctx.tdb, doc)) return failOutcome(doc.id, "withdrawn", 403);
  // Legal hold. Archiving hides a document from every list — an archive in
  // all but name — so a preservation order must block it, the same 423 the
  // single-document disable path and the DAM asset delete path return.
  // isUnderLegalHold fails CLOSED, so a database hiccup can never be the
  // reason a preserved record gets hidden.
  if (archive && (await isUnderLegalHold(ctx.rawDb, ctx.tenantId, "document", doc.id))) {
    return failOutcome(doc.id, "legal_hold", 423, LEGAL_HOLD_MESSAGE);
  }
  return null;
}

export async function archiveOne(
  ctx: BulkContext,
  documentId: number,
  archive: boolean,
): Promise<BulkItemOutcome> {
  const nextValue = archive ? 1 : 0;
  const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) return failOutcome(documentId, "not_found", 404);
  const gate = await precheckArchive(ctx, doc, archive);
  if (gate) return { ...gate, document_id: documentId };

  if (doc.is_disabled !== nextValue) {
    await ctx.tdb.run("UPDATE documents SET is_disabled = ? WHERE id = ?", [nextValue, documentId]);
    await writeAudit(ctx.rawDb, {
      actorId: ctx.userId,
      actorType: "user",
      action: nextValue === 1 ? "document.disable" : "document.enable",
      tenantId: ctx.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(documentId),
      entityLabel: `${doc.document_number} — ${doc.title}`,
      targetType: "document",
      targetId: documentId,
      before: { is_disabled: doc.is_disabled },
      after: { is_disabled: nextValue, document_number: doc.document_number },
      reason: nextValue === 1 ? "bulk archive" : "bulk restore",
      ipAddress: ctx.ipAddress ?? null,
      userAgent: ctx.userAgent ?? null,
      source: "api",
    }).catch(() => undefined);
  }
  return okOutcome(documentId);
}

export async function bulkArchive(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: BulkArchiveInput,
): Promise<BulkResult> {
  const archive = input.archive !== false;
  const ctx = await buildBulkContext(rawDb, tenantId, userId, input);
  // The synchronous loop has always been reachable only behind
  // requireTenantAdmin; keep its historic contract for direct callers.
  ctx.isAdmin = true;
  const outcomes: BulkItemOutcome[] = [];
  for (const documentId of input.documentIds) outcomes.push(await archiveOne(ctx, documentId, archive));
  return foldOutcomes(outcomes);
}
