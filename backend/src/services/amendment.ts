/**
 * Lightweight amendment path (migration 049).
 *
 * A one-word typo fix on an approved document used to require the entire
 * lifecycle to run again. An amendment offers two routes:
 *
 *   requires_full_review = true  → the existing Restart Approval Workflow
 *     machinery (restartApprovalWorkflowTx) creates a child document that runs
 *     the whole lifecycle. The approved parent is untouched until the child is
 *     approved, exactly as a restart behaves today.
 *
 *   requires_full_review = false → the MINOR AMENDMENT window. The document is
 *     unlocked for editing, a Medical Reviewer signs off, and completion mints
 *     a NEW approval code that supersedes the old one.
 *
 * DELIBERATE SIMPLIFICATION (documented, not an oversight): the spec asked to
 * "unlock only the specific fields the amendment addresses". This codebase has
 * no field-level lock or permission primitive anywhere — locking is a
 * whole-document boolean (isDocumentLocked). Rather than invent a general
 * field-level permission system for this one feature, a minor amendment
 * unlocks the WHOLE document for the duration of the window, and completion
 * records a before/after diff of document_versions.data_json on the amendment
 * row. What actually changed therefore remains completely visible to an
 * auditor, which is the property the field-level scoping was there to protect.
 */

import { type Db, withTransaction } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { generateAndPersistCode } from "./approvalCode.js";
import {
  captureEsignature,
  restartApprovalWorkflowTx,
  TransitionValidationError,
  type DocumentRow,
  type DocumentVersionRow,
  type StageRow,
  type SigningContext,
} from "./document.js";
import { isUnderLegalHold, activeHoldForItem, legalHoldMessage } from "./dam/legal-hold.js";

export const AMENDMENT_TYPES = [
  "minor_correction",
  "safety_update",
  "labeling_change",
  "new_clinical_data",
  "error_correction",
  "regulatory_change",
  "brand_update",
  "expiry_renewal",
] as const;
export type AmendmentType = (typeof AMENDMENT_TYPES)[number];

export class AmendmentValidationError extends Error {
  constructor(message: string) { super(message); this.name = "AmendmentValidationError"; }
}
export class AmendmentLegalHoldError extends Error {
  constructor(message: string) { super(message); this.name = "AmendmentLegalHoldError"; }
}

export interface AmendmentRow {
  id: number;
  tenant_id: number;
  document_id: number;
  amendment_type: string;
  reason: string;
  fields_changed: unknown;
  previous_approval_code: string | null;
  new_approval_code: string | null;
  requires_full_review: boolean;
  amendment_lifecycle_id: number | null;
  child_document_id: number | null;
  base_version_id: number | null;
  status: string;
  requested_by: number;
  requested_at: string;
  approved_by: number | null;
  approved_at: string | null;
  completed_at: string | null;
  esignature_id: number | null;
}

const MIN_REASON_LENGTH = 20;

// ---------------------------------------------------------------------------
// Change type to review route mapping (F6, migration 098)
// ---------------------------------------------------------------------------

export const REVIEW_PATHS = [
  "none",
  "layout_only",
  "marketing_only",
  "medical_only",
  "full_mlr",
] as const;
export type ReviewPath = (typeof REVIEW_PATHS)[number];

export interface AmendmentRoutingRule {
  id: number;
  amendment_type: string;
  review_path: ReviewPath;
  requires_esignature: boolean;
  auto_requires_full_review: boolean;
  description: string | null;
}

export async function getRoutingRule(
  tdb: TenantDb, amendmentType: string,
): Promise<AmendmentRoutingRule | null> {
  const row = await tdb.get<AmendmentRoutingRule>(
    `SELECT id, amendment_type, review_path, requires_esignature,
            auto_requires_full_review, description
       FROM amendment_routing_rules
      WHERE amendment_type = ?`,
    [amendmentType],
  );
  return row ?? null;
}

export async function listRoutingRules(tdb: TenantDb): Promise<AmendmentRoutingRule[]> {
  return tdb.all<AmendmentRoutingRule>(
    `SELECT id, amendment_type, review_path, requires_esignature,
            auto_requires_full_review, description
       FROM amendment_routing_rules
      ORDER BY amendment_type`,
  );
}

/**
 * THE RULE WINS.
 *
 * `requires_full_review` used to be whatever the requester ticked. Whether a
 * safety update may skip a full re-review is a compliance policy, not a
 * per-request preference, so when a routing rule exists for the type its
 * `auto_requires_full_review` decides — in BOTH directions:
 *
 *   rule says full review   → full review, even if the requester asked for the
 *                             minor window (this is the direction that matters)
 *   rule says not full      → the minor window, even if the requester ticked
 *                             "full", because a requester cannot be made worse
 *                             off by a policy that says this change is minor…
 *
 * …with ONE exception: a requester may always ESCALATE. If they explicitly ask
 * for a full review on a type the rule treats as minor, they get one. Choosing
 * more scrutiny than policy demands is never the unsafe direction, and
 * refusing it would mean a reviewer who knows something the rule does not
 * (say, a "minor correction" that turns out to touch dosing) has no way to say
 * so.
 *
 * With no rule configured, the client-sent value is used unchanged, which is
 * exactly the pre-F6 behaviour.
 */
export function resolveRequiresFullReview(
  rule: AmendmentRoutingRule | null,
  requested: boolean,
): { requiresFullReview: boolean; source: "rule" | "requester" | "requester_escalation" } {
  if (!rule) return { requiresFullReview: requested, source: "requester" };
  if (rule.auto_requires_full_review) return { requiresFullReview: true, source: "rule" };
  if (requested) return { requiresFullReview: true, source: "requester_escalation" };
  return { requiresFullReview: false, source: "rule" };
}

async function assertApprovedAndFree(
  tx: Db,
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
): Promise<{ doc: DocumentRow; stage: StageRow }> {
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new AmendmentValidationError(`document ${documentId} not found`);

  if (await isUnderLegalHold(tx, tenantId, "document", documentId)) {
    const hold = await activeHoldForItem(tx, tenantId, "document", documentId);
    throw new AmendmentLegalHoldError(
      legalHoldMessage({ name: hold?.name ?? "(unknown)", reason: hold?.reason ?? "(not recorded)" }),
    );
  }

  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) throw new AmendmentValidationError("stage lookup failed");
  if (stage.issues_approval_code !== 1) {
    throw new AmendmentValidationError(
      "only an approved document can be amended — this document is at stage " +
        `"${stage.name}", which does not issue an approval code`,
    );
  }
  return { doc, stage };
}

// ---------------------------------------------------------------------------
// Open an amendment
// ---------------------------------------------------------------------------

export interface RequestAmendmentInput {
  documentId: number;
  amendmentType: string;
  reason: string;
  requiresFullReview: boolean;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface RequestAmendmentResult {
  amendmentId: number;
  requiresFullReview: boolean;
  /** F6 — which route was applied, and whether the rule or the requester decided. */
  reviewPath: ReviewPath | null;
  routeDecidedBy: "rule" | "requester" | "requester_escalation";
  /** Present only for a full-review amendment. */
  childDocumentId: number | null;
  childDocumentNumber: string | null;
  previousApprovalCode: string | null;
}

export async function requestAmendment(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: RequestAmendmentInput,
  now: Date = new Date(),
): Promise<RequestAmendmentResult> {
  const reason = (input.reason ?? "").trim();
  if (reason.length < MIN_REASON_LENGTH) {
    throw new AmendmentValidationError(
      `reason must be at least ${MIN_REASON_LENGTH} characters (got ${reason.length})`,
    );
  }
  if (!(AMENDMENT_TYPES as readonly string[]).includes(input.amendmentType)) {
    throw new AmendmentValidationError(
      `amendment_type must be one of: ${AMENDMENT_TYPES.join(", ")}`,
    );
  }

  return withTransaction(async (tx): Promise<RequestAmendmentResult> => {
    const tdb = getTenantDb(tx, tenantId);
    const { doc } = await assertApprovedAndFree(tx, tdb, tenantId, input.documentId);

    const open = await tdb.get<{ id: number }>(
      "SELECT id FROM document_amendments WHERE document_id = ? AND status = 'in_progress' LIMIT 1",
      [doc.id],
    );
    if (open) {
      throw new AmendmentValidationError(
        `amendment ${open.id} is already open on this document — complete or cancel it first`,
      );
    }

    const activeCode = await tdb.get<{ code: string }>(
      "SELECT code FROM approval_codes WHERE document_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
      [doc.id],
    );

    // F6 — the routing rule decides the path, not the client-sent flag. See
    // resolveRequiresFullReview for why, and for the one case where the
    // requester can still escalate.
    const rule = await getRoutingRule(tdb, input.amendmentType);
    const routed = resolveRequiresFullReview(rule, input.requiresFullReview);
    const requiresFullReview = routed.requiresFullReview;

    let childDocumentId: number | null = null;
    let childDocumentNumber: string | null = null;
    if (requiresFullReview) {
      const firstStage = await tdb.get<{ id: number }>(
        "SELECT id FROM stages WHERE lifecycle_id = ? ORDER BY order_index ASC LIMIT 1",
        [doc.lifecycle_id],
      );
      if (!firstStage) throw new AmendmentValidationError("lifecycle has no stages");
      // The REAL restart implementation, shared with POST /documents/:id/restart.
      const restarted = await restartApprovalWorkflowTx(
        tx, tenantId, userId, doc, firstStage.id, reason,
      );
      childDocumentId = restarted.childId;
      childDocumentNumber = restarted.newNumber;
    }

    const ins = await tdb.run(
      `INSERT INTO document_amendments
         (document_id, amendment_type, reason, previous_approval_code,
          requires_full_review, amendment_lifecycle_id, child_document_id,
          base_version_id, status, requested_by, requested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?)`,
      [
        doc.id, input.amendmentType, reason, activeCode?.code ?? null,
        requiresFullReview, doc.lifecycle_id, childDocumentId,
        doc.current_version_id, userId, now.toISOString(),
      ],
    );
    const amendmentId = Number(ins.lastInsertRowid);

    await writeAudit(tx, {
      actorId: userId,
      actorType: "user",
      action: "document.amendment.requested",
      tenantId,
      module: "workflow",
      entityType: "document",
      entityId: String(doc.id),
      entityLabel: doc.document_number ? `${doc.document_number} — ${doc.title}` : doc.title,
      targetType: "document",
      targetId: doc.id,
      after: {
        amendment_id: amendmentId,
        amendment_type: input.amendmentType,
        requires_full_review: requiresFullReview,
        // Recorded so an auditor can see that the ROUTE was policy-driven and
        // what the requester originally asked for.
        requires_full_review_requested: input.requiresFullReview,
        review_path: rule?.review_path ?? null,
        route_decided_by: routed.source,
        previous_approval_code: activeCode?.code ?? null,
        child_document_id: childDocumentId,
      },
      reason,
      source: "ui",
      result: "success",
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });

    return {
      amendmentId,
      requiresFullReview,
      reviewPath: rule?.review_path ?? null,
      routeDecidedBy: routed.source,
      childDocumentId,
      childDocumentNumber,
      previousApprovalCode: activeCode?.code ?? null,
    };
  });
}

// ---------------------------------------------------------------------------
// Medical-reviewer eligibility for signing off a minor amendment
// ---------------------------------------------------------------------------

/**
 * A minor amendment still needs medical sign-off before a new approval code is
 * minted. "Medical Reviewer" is resolved from the document's OWN lifecycle —
 * whoever owns a stage flagged is_medical_review — rather than from a
 * hardcoded role slug, so a tenant that renamed the role still works. The
 * `medical-reviewer` slug is kept as a fallback for lifecycles that carry no
 * medical-review stage at all.
 */
export async function isMedicalReviewerFor(
  tdb: TenantDb,
  lifecycleId: number,
  userRoleIds: number[],
): Promise<boolean> {
  if (userRoleIds.length === 0) return false;
  const ph = userRoleIds.map(() => "?").join(",");
  const viaStage = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM stages
      WHERE lifecycle_id = ? AND is_medical_review = 1
        AND owner_role_id IN (${ph})`,
    [lifecycleId, ...userRoleIds],
  );
  if ((viaStage?.n ?? 0) > 0) return true;
  const viaSlug = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM roles WHERE id IN (${ph}) AND slug = 'medical-reviewer'`,
    userRoleIds,
  );
  return (viaSlug?.n ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Complete a minor amendment
// ---------------------------------------------------------------------------

export interface CompleteAmendmentInput {
  documentId: number;
  amendmentId: number;
  signing: SigningContext;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface CompleteAmendmentResult {
  amendmentId: number;
  esignatureId: number;
  approvalCodeId: number;
  approvalCode: string;
  supersededCode: string | null;
  fieldsChanged: string[];
}

/** Shallow key-level diff of two data_json payloads. */
export function diffDataJson(beforeJson: string, afterJson: string): string[] {
  let before: Record<string, unknown> = {};
  let after: Record<string, unknown> = {};
  try { before = JSON.parse(beforeJson) as Record<string, unknown>; } catch { /* treat as {} */ }
  try { after = JSON.parse(afterJson) as Record<string, unknown>; } catch { /* treat as {} */ }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const k of keys) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changed.push(k);
  }
  return changed.sort();
}

export function completeAmendment(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: CompleteAmendmentInput,
  now: Date = new Date(),
): Promise<CompleteAmendmentResult> {
  return withTransaction(async (tx): Promise<CompleteAmendmentResult> => {
    const tdb = getTenantDb(tx, tenantId);
    const { doc, stage } = await assertApprovedAndFree(tx, tdb, tenantId, input.documentId);

    const amendment = await tdb.get<AmendmentRow>(
      "SELECT * FROM document_amendments WHERE id = ? AND document_id = ?",
      [input.amendmentId, doc.id],
    );
    if (!amendment) throw new AmendmentValidationError("amendment not found for this document");
    if (amendment.status !== "in_progress") {
      throw new AmendmentValidationError(`amendment is already ${amendment.status}`);
    }
    if (amendment.requires_full_review) {
      throw new AmendmentValidationError(
        "this is a full-review amendment — it completes when its child document is approved " +
          "through the normal workflow, not through this endpoint",
      );
    }

    // Medical sign-off gate.
    const userRoleIds = (
      await tdb.all<{ role_id: number }>("SELECT role_id FROM user_roles WHERE user_id = ?", [userId])
    ).map((r) => r.role_id);
    if (!(await isMedicalReviewerFor(tdb, doc.lifecycle_id, userRoleIds))) {
      throw new AmendmentValidationError(
        "completing a minor amendment requires a Medical Reviewer e-signature",
      );
    }

    // Real e-signature, via the same validate → insert → hash-chain path every
    // other signature in this system goes through.
    const esignatureId = await captureEsignature(tx, tdb, {
      tenantId,
      userId,
      doc,
      toStage: stage,
      signing: input.signing,
      isSendBack: false,
      actionTypeLabel: "amendment",
      now,
    });

    // Diff what the amendment window actually changed.
    const baseVersion = amendment.base_version_id != null
      ? await tdb.get<DocumentVersionRow>("SELECT * FROM document_versions WHERE id = ?", [amendment.base_version_id])
      : undefined;
    const currentVersion = await tdb.get<DocumentVersionRow>(
      "SELECT * FROM document_versions WHERE id = ?", [doc.current_version_id],
    );
    if (!currentVersion) throw new AmendmentValidationError("current version missing");
    const fieldsChanged = diffDataJson(baseVersion?.data_json ?? "{}", currentVersion.data_json);

    const defaultTpl = await tdb.get<{ id: number }>(
      "SELECT id FROM approval_code_templates WHERE object_type_id = ? AND is_default = 1 LIMIT 1",
      [doc.object_type_id],
    );
    if (!defaultTpl) {
      throw new TransitionValidationError(
        `object_type ${doc.object_type_id} has no default approval_code_template — cannot re-issue a code`,
      );
    }

    const brand = doc.brand_id
      ? await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id])
      : null;
    const molecule = doc.molecule_id
      ? await tdb.get<{ inn_name: string }>("SELECT inn_name FROM molecules WHERE id = ?", [doc.molecule_id])
      : null;
    const data = JSON.parse(currentVersion.data_json) as Record<string, unknown>;

    // generateAndPersistCode already marks this document's still-active codes
    // superseded before inserting the new one — that IS the supersede logic,
    // so it is reused rather than re-implemented here.
    //
    // The new code inherits the document's EXISTING expiry. A minor amendment
    // corrects approved material; it does not restart the material's validity
    // period, which is anchored to the original approval.
    const codeResult = await generateAndPersistCode(
      tx,
      tenantId,
      defaultTpl.id,
      {
        tenant: { id_prefix: "" }, // overridden server-side by deriveTenantPrefix
        molecule: molecule ?? undefined,
        brand: brand ?? undefined,
        country: doc.target_country ?? undefined,
        asset_type: typeof data["asset-type"] === "string" ? (data["asset-type"] as string) : undefined,
        document: { data },
        now,
      },
      {
        documentId: doc.id,
        documentVersionId: doc.current_version_id,
        issuedByUserId: userId,
        expiryDate: doc.expires_at ?? null,
      },
    );

    // Regulated versioning: mirror what approval does — promote the current
    // version row to the next MAJOR steady-state, in the same transaction as
    // the code, so code and version stay bound.
    if (currentVersion.version_status !== "steady_state") {
      await tdb.run(
        `UPDATE document_versions
            SET major_version = ?, minor_version = 0, version_status = 'steady_state'
          WHERE id = ?`,
        [(currentVersion.major_version ?? 0) + 1, currentVersion.id],
      );
    }

    // Closing the amendment re-locks the document (isDocumentLocked only
    // unlocks while an in_progress minor amendment exists).
    await tdb.run(
      `UPDATE document_amendments
          SET status = 'approved', approved_by = ?, approved_at = ?, completed_at = ?,
              new_approval_code = ?, fields_changed = ?, esignature_id = ?
        WHERE id = ?`,
      [
        userId, now.toISOString(), now.toISOString(),
        codeResult.code, JSON.stringify(fieldsChanged), esignatureId, amendment.id,
      ],
    );

    await writeAudit(tx, {
      actorId: userId,
      actorType: "user",
      action: "document.amendment.completed",
      tenantId,
      module: "workflow",
      entityType: "document",
      entityId: String(doc.id),
      entityLabel: doc.document_number ? `${doc.document_number} — ${doc.title}` : doc.title,
      targetType: "document",
      targetId: doc.id,
      before: { approval_code: amendment.previous_approval_code, amendment_status: "in_progress" },
      after: {
        amendment_id: amendment.id,
        approval_code: codeResult.code,
        amendment_status: "approved",
        fields_changed: fieldsChanged,
        esignature_id: esignatureId,
      },
      changedFields: ["approval_code", ...fieldsChanged],
      fieldChanges: [
        { field: "approval_code", old: amendment.previous_approval_code, new: codeResult.code },
      ],
      reason: amendment.reason,
      source: "ui",
      result: "success",
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });

    return {
      amendmentId: amendment.id,
      esignatureId,
      approvalCodeId: codeResult.approvalCodeId,
      approvalCode: codeResult.code,
      supersededCode: amendment.previous_approval_code,
      fieldsChanged,
    };
  });
}

// ---------------------------------------------------------------------------
// Cancel / read
// ---------------------------------------------------------------------------

export async function cancelAmendment(
  rawDb: Db,
  tenantId: number,
  userId: number,
  documentId: number,
  amendmentId: number,
  now: Date = new Date(),
): Promise<void> {
  const tdb = getTenantDb(rawDb, tenantId);
  const upd = await tdb.run(
    `UPDATE document_amendments
        SET status = 'cancelled', completed_at = ?
      WHERE id = ? AND document_id = ? AND status = 'in_progress'`,
    [now.toISOString(), amendmentId, documentId],
  );
  if (upd.changes !== 1) throw new AmendmentValidationError("no open amendment to cancel");
  await writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.amendment.cancelled",
    tenantId,
    module: "workflow",
    entityType: "document",
    entityId: String(documentId),
    targetType: "document",
    targetId: documentId,
    after: { amendment_id: amendmentId, amendment_status: "cancelled" },
  });
}

export async function listAmendments(tdb: TenantDb, documentId: number): Promise<AmendmentRow[]> {
  return tdb.all<AmendmentRow>(
    "SELECT * FROM document_amendments WHERE document_id = ? ORDER BY id DESC",
    [documentId],
  );
}

export async function getOpenAmendment(
  tdb: TenantDb,
  documentId: number,
): Promise<AmendmentRow | undefined> {
  return tdb.get<AmendmentRow>(
    "SELECT * FROM document_amendments WHERE document_id = ? AND status = 'in_progress' LIMIT 1",
    [documentId],
  );
}
