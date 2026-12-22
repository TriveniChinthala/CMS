import crypto from "node:crypto";
import { type Db, withTransaction } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountryCode, canonicalCountryList, canonicaliseCountryValue } from "../lib/countryCodes.js";
import { generateAndPersistCode } from "./approvalCode.js";
import { validateFairBalance } from "./fairBalance.js";
import { validateIsiPiLinkage } from "./isiPiLinkage.js";
import { validateProductRegistration } from "./compliance/productRegistration.js";
import { mlrGateUnchecked, mlrGateMessage } from "./mlrChecklist.js";
import { isProductsEnabledFor } from "./productsFeature.js";
import { resolveEffectiveRoles, getOutboundForUser } from "./delegation.js";
import { getDesignerContext, externalDesignerCanAccess } from "./designer.js";
import { calculateExpiry } from "./expiry.js";
import { chainRow, writeAudit, fieldChangesFrom } from "./audit.js";
import { generateMaterialIdForDocument } from "./materialId.js";
import { meaningOptionsForStageDb, getIntentLabels } from "./esignMeanings.js";
import {
  validateRelationalSelection,
  type RelationalSelection,
} from "./relationalReferenceData.js";
import {
  isUnderLegalHold,
  activeHoldForItem,
  legalHoldMessage,
} from "./dam/legal-hold.js";
import {
  evaluateConditions,
  evaluateConditionsDetailed,
  type EvaluableDocument,
} from "./workflow/condition-evaluator.js";
import { isDocumentAiGenerated } from "./ai/influence.js";
import { syncCrmEmailOnDocumentTransition } from "./crmEmailDocument.js";
import { validateRequiredFields, checkRequiredFieldsOnUpdate } from "./requiredFields.js";
import {
  isParallelStage,
  getMandatoryReviewerRoleIds,
  getCurrentRound,
  getAssignmentsForRound,
  createAssignmentsForRound,
  allMandatoryDecided,
  firstRejection,
} from "./parallelReview.js";

// ---------------------------------------------------------------------------
// Locked architectural decisions for the document runtime (Step 11A)
//
// 1. NO `documents.status` COLUMN — `current_stage_id` IS the canonical
//    document state. Human-facing labels like "Draft", "In Review",
//    "Approved", "Withdrawn" are *derived* at read time from the stage's
//    properties (e.g. order_index, is_medical_review, applies_watermark,
//    triggers_re_review, etc.) — never stored. This keeps stage definition
//    and document state in lockstep and avoids dual-source-of-truth drift
//    when an admin renames a stage or edits a lifecycle.
//
    // 2. Lifecycle events still go into `document_transitions` (21 CFR Part 11
    //    immutable trail). They are ALSO written to system_audit_log so the
    //    tenant/platform Audit Log can show old stage → new stage, assignee,
    //    and comment alongside logins and admin actions.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface StageRow {
  id: number;
  lifecycle_id: number;
  name: string;
  slug: string;
  order_index: number;
  owner_role_id: number | null;
  sla_days: number | null;
  sla_warning_pct: number | null;
  is_medical_review: number;
  is_legal_review: number;
  is_regulatory_review: number;
  issues_approval_code: number;
  requires_esignature: number;
  esign_meaning_required: number;
  triggers_re_review: number;
  re_review_months: number;
  required_fields_json: string | null;
  // Step 21: pre-transition content gates
  requires_assets_before_entry: number;
  requires_claims_before_entry: number;
  // Roadmap #28 (migration 074): opt-in ISI/PI linkage gate. Defaults to 0.
  requires_isi_pi_link: number;
  // Roadmap #85 (migration 081): opt-in product-registration gate. Defaults
  // to 0 — a stage is "distribution-eligible" only when a tenant says so.
  requires_product_registration: number;
  // CMS-289 (migration 167): opt-in MLR compliance gate on LEAVING the stage.
  requires_mlr_checklist_complete: number;
  // Baseline column, wired into the engine by migration 048: > 1 turns the
  // stage into a real parallel multi-reviewer gate.
  parallel_approvers_required: number;
}

export interface TransitionRow {
  id: number;
  lifecycle_id: number;
  from_stage_id: number;
  to_stage_id: number;
  action_label: string;
  action_type: string;
  required_role_id: number | null;
  require_comment: number;
  require_esignature: number;
  /**
   * F7 — routing conditions, as stored by the lifecycle admin API
   * (`JSON.stringify` of whatever it was sent). Parsed and evaluated by
   * services/workflow/condition-evaluator.ts; nullable because almost every
   * transition has none.
   */
  conditions_json: string | null;
}

export interface DocumentRow {
  upload_batch_id?: number | null;
  pending_upload?: boolean;
  id: number;
  tenant_id: number;
  object_type_id: number;
  lifecycle_id: number;
  document_number: string;
  /**
   * Roadmap #71 (migration 080) — the tenant's own house identifier for the
   * PIECE, distinct from document_number above (this system's internal record
   * locator) and from the approval code issued at sign-off. NULL unless the
   * tenant configured a material_id_templates row for this object type, which
   * is the case for every tenant until they do.
   */
  material_id: string | null;
  title: string;
  current_stage_id: number;
  current_version_id: number | null;
  created_by: number;
  brand_id: number | null;
  molecule_id: number | null;
  therapy_area_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  therapy_areas_json: string | null;
  languages_json: string | null;
  start_date: string | null;
  sku_id: number | null;
  /** Migration 155: the product row the document holds (picked, or derived from its primary SKU). */
  product_id: number | null;
  document_type_id: number | null;
  content_type: "promotional" | "non_promotional";
  division_id: number | null;
  // Roadmap #12 (migration 078): the security category this document belongs
  // to, or NULL for none. NULL is not "visible to everyone" — see the category
  // gate in canReadNormal.
  category_id: number | null;
  approved_at: string | null;
  expires_at: string | null;
  expiry_calendar_id: number | null;
  expiry_notified_days: string;
  is_expired: number;
  assigned_user_id: number | null;
  parent_document_id: number | null;
  version_number: number;
  restart_reason: string | null;
  superseded_at: string | null;
  created_at: string;
  updated_at: string;
  // CMS-79: one-way — set on first exit from the lifecycle's initial (Draft)
  // stage and never reset, even on a later send-back to Draft.
  assets_locked: number;
  // CMS-87: tenant-admin visibility toggle, independent of stage/workflow.
  // Default 0 (enabled). See canReadNormal — a non-admin can never read a
  // disabled document, on any surface.
  is_disabled: number;
  // The shared re-review flag (001_baseline). Set by the claim-withdrawal
  // cascade, the approval-code registry, the pack-shot service and — since
  // Roadmap #22 — the PI-update cascade. The document detail page renders a
  // banner from the pair.
  needs_re_review: number;
  re_review_reason: string | null;
  // Roadmap #22 (migration 068): the Prescribing Information document this
  // promotional material declares a dependency on, and — when a PI change
  // flagged it — when that happened. NULL on both is the normal case.
  pi_document_id: number | null;
  needs_pi_rereview_since: string | null;
}

export interface DocumentVersionRow {
  id: number;
  document_id: number;
  version_number: number;
  major_version: number;
  minor_version: number;
  version_status: "draft" | "steady_state";
  change_reason: string | null;
  data_json: string;
  created_by: number;
  created_at: string;
}

/** Display label for a version row: "1.0", "0.2", … */
export function versionLabel(v: Pick<DocumentVersionRow, "major_version" | "minor_version">): string {
  return `${v.major_version ?? 0}.${v.minor_version ?? 0}`;
}

export interface SigningContext {
  meaning: string;            // slug
  statementText: string;      // literal text user saw
  intent: "approve" | "reject" | "acknowledge";
  ipAddress?: string | null;
  userAgent?: string | null;
}

// ---------------------------------------------------------------------------
// Permission helpers
//
// canTransition — 3 paths (A ∨ B ∨ C):
//   A: user holds transition.required_role_id (when set)
//   B: user holds fromStage.owner_role_id
//   C: explicit stage_permissions(stage_id=fromStage.id, action='transition')
//
// canEdit — reuses canTransition (action='transition'): true iff any outgoing
//   transition from the current stage would be authorized for this user.
//
// canRead — 4 paths (A ∨ B ∨ C ∨ D). See full docstring on canRead() below.
//   Distinct from canTransition: A here is stage_permissions(action='view'),
//   C is ANY allowed stage_permissions row, D is creator (READ ONLY).
//   There is NO transition-derived branch in canRead.
// ---------------------------------------------------------------------------

export async function getUserRoleIds(tdb: TenantDb, userId: number): Promise<number[]> {
  const rows = await tdb.all<{ role_id: number }>(
    "SELECT role_id FROM user_roles WHERE user_id = ?",
    [userId],
  );
  return rows.map((r) => r.role_id);
}

interface CanTransitionDeps {
  tdb: TenantDb;
  userRoleIds: number[];
  fromStage: Pick<StageRow, "id" | "owner_role_id">;
  transition: Pick<TransitionRow, "required_role_id">;
}

export async function canTransition(deps: CanTransitionDeps): Promise<boolean> {
  const { tdb, userRoleIds, fromStage, transition } = deps;
  const roleSet = new Set(userRoleIds);

  // A — required role on the transition
  if (transition.required_role_id != null) {
    if (roleSet.has(transition.required_role_id)) return true;
  }

  // B — owner of fromStage (implicit)
  if (fromStage.owner_role_id != null && roleSet.has(fromStage.owner_role_id)) {
    return true;
  }

  // C — explicit stage_permissions grant for action='transition'
  // D — explicit stage_permissions grant for action='parallel_reviewer'
  //     (migration 048). Designating a role as a MANDATORY approver at a
  //     parallel stage necessarily means that role may act at that stage —
  //     otherwise the reviewer could never submit the review they are
  //     required to give. Rows with this action only exist on stages an admin
  //     explicitly configured for parallel review, so no existing stage's
  //     authorization changes.
  if (userRoleIds.length === 0) return false;
  const placeholders = userRoleIds.map(() => "?").join(",");
  const grant = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM stage_permissions
     WHERE stage_id = ? AND action IN ('transition', 'parallel_reviewer') AND allowed = 1
       AND role_id IN (${placeholders})`,
    [fromStage.id, ...userRoleIds],
  );
  return (grant?.n ?? 0) > 0;
}

/**
 * canEdit(user, currentStage) === true iff there exists at least one outgoing
 * transition from currentStage that the user is authorized to perform.
 * Spec: canEdit reuses the `transition` action, never a separate `edit`.
 */
export async function canEdit(
  tdb: TenantDb,
  userRoleIds: number[],
  currentStage: Pick<StageRow, "id" | "owner_role_id">,
): Promise<boolean> {
  const transitions = await tdb.all<TransitionRow>(
    "SELECT * FROM transitions WHERE from_stage_id = ?",
    [currentStage.id],
  );
  if (transitions.length === 0) {
    // Terminal stage — fall back to A∨B∨C against the stage alone.
    return await canTransition({
      tdb,
      userRoleIds,
      fromStage: currentStage,
      transition: { required_role_id: null },
    });
  }
  for (const t of transitions) {
    if (await canTransition({ tdb, userRoleIds, fromStage: currentStage, transition: t })) {
      return true;
    }
  }
  return false;
}

/**
 * Gate for linking claims to a document (POST /documents/:id/claims and
 * DELETE). Creator always allowed; otherwise requires canEdit on the current
 * stage. Document lock always denies.
 */
export async function canModifyDocumentClaims(
  tdb: TenantDb,
  doc: Pick<DocumentRow, "id" | "created_by" | "current_stage_id">,
  userId: number,
  userRoleIds: number[],
): Promise<boolean> {
  if (await isDocumentLocked(tdb, doc)) return false;
  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return false;
  if (doc.created_by === userId) return true;
  return canEdit(tdb, userRoleIds, stage);
}

/**
 * Gate for anchoring claims on PDF assets (POST /documents/:id/claim-anchors,
 * including Scan-for-Claims Accept). At Draft the same users who can link
 * claims may anchor them; after Draft the collaboration gate matches
 * annotations (creator / stage owner / add_comment / canEdit).
 *
 * At Draft this deliberately does NOT delegate to canAnnotateDocument (even
 * though that function now also allows the creator at Draft) — claim
 * anchoring has its own, narrower Draft-stage rule via
 * canModifyDocumentClaims (creator or stage canEdit), independent of
 * whatever canAnnotateDocument's Draft-stage grant happens to be.
 */
export async function canAnchorClaimsOnDocument(
  tdb: TenantDb,
  doc: Pick<DocumentRow, "id" | "created_by" | "current_stage_id">,
  userId: number,
  userRoleIds: number[],
): Promise<boolean> {
  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return false;
  if (stage.order_index === 0) {
    return canModifyDocumentClaims(tdb, doc, userId, userRoleIds);
  }
  return canAnnotateDocument(tdb, doc, userId, userRoleIds);
}

/**
 * Collaboration gate for PDF annotations (sticky notes, highlights, etc.).
 * True when the user is the document creator, the current stage owner, holds an
 * explicit `add_comment` grant, or canEdit on the current stage. Document lock
 * always denies.
 *
 * CMS-130 (revised): the lifecycle's initial (Draft) stage is view-only for
 * everyone EXCEPT the creator — reviewers have nothing to review yet, but
 * the initiator preparing their own material can self-annotate (e.g. leave
 * WIP notes, mark things to fix before submitting). The creator check runs
 * first so it isn't shadowed by the Draft-stage block below.
 */
export async function canAnnotateDocument(
  tdb: TenantDb,
  doc: Pick<DocumentRow, "id" | "created_by" | "current_stage_id">,
  userId: number,
  userRoleIds: number[],
): Promise<boolean> {
  if (await isDocumentLocked(tdb, doc)) return false;
  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return false;
  if (doc.created_by === userId) return true;
  if (stage.order_index === 0) return false;
  if (stage.owner_role_id != null && userRoleIds.includes(stage.owner_role_id)) return true;
  if (userRoleIds.length > 0) {
    const placeholders = userRoleIds.map(() => "?").join(",");
    const grant = await tdb.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM stage_permissions
        WHERE stage_id = ? AND action = 'add_comment' AND allowed = 1
          AND role_id IN (${placeholders})`,
      [stage.id, ...userRoleIds],
    );
    if ((grant?.n ?? 0) > 0) return true;
  }
  return canEdit(tdb, userRoleIds, stage);
}

/**
 * Step 18c — content-lock predicate.
 *
 * A document is "content-locked" iff its current stage carries
 * `issues_approval_code = 1` — that's exactly the stage at which the
 * watermark/lock runner fires (see services/assetWatermarkRunner.ts).
 *
 * Distinct from `canEdit` ("can transition out of this stage"). canEdit
 * answers a *workflow-progression* question; isDocumentLocked answers a
 * *content-mutation* question. Never conflate the two — at Final Approval
 * the "Reject" send-back transition is available to everyone, so canEdit
 * returns true and was historically misused to gate asset uploads, which
 * is the leak this fix closes.
 *
 * Send-back into the workflow re-opens content edits (the new stage is
 * not `issues_approval_code`), and re-approval re-locks: the watermark
 * runner iterates ALL assets WHERE document_id=? and skips is_locked=1,
 * so any unlocked asset uploaded during the send-back window is freshly
 * stamped on re-entry.
 */
export async function isDocumentLocked(
  tdb: TenantDb,
  doc: Pick<DocumentRow, "id" | "current_stage_id">,
): Promise<boolean> {
  const s = await tdb.get<{ issues_approval_code: number; document_state_slug: string | null }>(
    `SELECT st.issues_approval_code, ds.slug AS document_state_slug
       FROM stages st LEFT JOIN document_states ds ON ds.id = st.document_state_id
      WHERE st.id = ?`,
    [doc.current_stage_id],
  );
  // A withdrawn document is locked unconditionally — there is no re-open path,
  // and no amendment may prise it back open.
  if (s?.document_state_slug === "withdrawn") return true;
  if (s?.issues_approval_code !== 1) return false;

  // Migration 049 — MINOR AMENDMENT WINDOW.
  //
  // This codebase has no field-level lock primitive anywhere: locking is a
  // whole-document boolean. Rather than invent a general field-level
  // permission system for one feature, an open minor amendment unlocks the
  // WHOLE document, and completion (a) re-locks it, (b) records a before/after
  // diff of document_versions.data_json on the amendment row, and (c) issues a
  // fresh approval code that supersedes the old one — so everything that
  // actually changed stays fully visible to an auditor.
  //
  // A full-review amendment does NOT unlock anything: it goes down the normal
  // Restart Approval Workflow path on a child document, leaving the approved
  // parent untouched.
  const amendment = await tdb.get<{ id: number }>(
    `SELECT id FROM document_amendments
      WHERE document_id = ? AND status = 'in_progress' AND requires_full_review = false
      LIMIT 1`,
    [doc.id],
  );
  return amendment == null;
}

/**
 * CMS-115 — a document is "withdrawn" iff its current stage is mapped to
 * the Withdrawn document_state. Distinct from isDocumentLocked (which a
 * withdrawn document also satisfies): this predicate additionally gates
 * *detail-view visibility* down to tenant-admins only, superseding the
 * normal canRead paths (creator/stage-owner/etc no longer see it).
 */
export async function isDocumentWithdrawn(
  tdb: TenantDb,
  doc: Pick<DocumentRow, "current_stage_id">,
): Promise<boolean> {
  const s = await tdb.get<{ document_state_slug: string | null }>(
    `SELECT ds.slug AS document_state_slug
       FROM stages st LEFT JOIN document_states ds ON ds.id = st.document_state_id
      WHERE st.id = ?`,
    [doc.current_stage_id],
  );
  return s?.document_state_slug === "withdrawn";
}

/**
 * Tenant-admin slug check — used by canRead Path 0 (admin oversight bypass).
 * canEdit / canTransition deliberately do NOT call this; admin = oversight,
 * not godmode (see replit.md Architecture decisions).
 */
export async function isTenantAdmin(tdb: TenantDb, userRoleIds: number[]): Promise<boolean> {
  if (userRoleIds.length === 0) return false;
  const placeholders = userRoleIds.map(() => "?").join(",");
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM roles
      WHERE id IN (${placeholders}) AND slug = ?`,
    [...userRoleIds, "tenant-admin"],
  );
  return (row?.n ?? 0) > 0;
}

// CMS-132: pure view-only roles. Read access, annotate, and transition are
// already correctly denied to a role with no grants (see canReadNormal /
// canAnnotateDocument / canTransition) — but document creation and PI
// Document writes have no role gate of their own to fall back on, so they
// need an explicit denylist. Kept as a slug list (same shape as claims.ts's
// APPROVER_ROLE_SLUGS) rather than a new roles column, since exactly one
// role needs this today.
const VIEW_ONLY_ROLE_SLUGS = ["stakeholder"];

export async function isViewOnlyRole(tdb: TenantDb, userRoleIds: number[]): Promise<boolean> {
  if (userRoleIds.length === 0) return false;
  const placeholders = userRoleIds.map(() => "?").join(",");
  const rows = await tdb.all<{ slug: string }>(
    `SELECT slug FROM roles WHERE id IN (${placeholders})`,
    userRoleIds,
  );
  return rows.every((r) => VIEW_ONLY_ROLE_SLUGS.includes(r.slug));
}

/**
 * canRead — 6 paths (0 ∨ A ∨ B ∨ C ∨ D ∨ 5). Locked semantics:
 *
 *   0. user holds the `tenant-admin` role (admin oversight bypass — view-only;
 *      does NOT grant edit/transition; see replit.md Architecture decisions).
 *   A. user holds a role with stage_permissions.action='view', allowed=1 on
 *      the document's current stage.
 *   B. user holds the role at stages.owner_role_id (implicit owner, no DB
 *      row required).
 *   C. user holds a role with ANY allowed stage_permissions row on the
 *      current stage (view, transition, approve, esign, add_comment, …) —
 *      any action grant implies read.
 *   D. user.id === documents.created_by (creator path, READ ONLY — does
 *      NOT grant edit or transition).
 *   5. user has performed ANY transition on this document at any point in
 *      its history (post-Step 18 hotfix — "I touched it, I can still see
 *      it"). View-only; does NOT grant edit/transition. Covers the
 *      send-back-disappears UX bug where reviewers lose visibility into
 *      documents they just sent back to an upstream stage.
 *
 * NOTE: there is no transition-derived branch from required_role_id alone —
 * Path 5 is action-history-based (a row in document_transitions.performed_by),
 * not role-based. Sensitive stages must still use explicit grants (e.g. the
 * Compliance Officer view pattern from Step 9).
 *
 * Implementation: A ⊂ C, so a single broad query covers both. The path
 * model is preserved in documentation only.
 *
 * Callers who need to distinguish "would have read access without the admin
 * bypass" (e.g. to surface an "Admin View" badge) should call canReadNormal()
 * alongside isTenantAdmin().
 */
/**
 * Discretionary access control (DAC) by brand.
 *
 * A role assignment may carry `user_roles.scope_json = {"brand_ids":[...]}`.
 * If ANY of the user's role assignments declares a brand_ids scope, the user is
 * "brand-scoped" and may only read documents whose brand_id is in the union of
 * those ids. If NO assignment declares brand scope, returns null (unrestricted).
 *
 * Tenant-admins bypass this entirely (handled in canRead / the detail route).
 */
export async function getBrandScopeForUser(tdb: TenantDb, userId: number): Promise<number[] | null> {
  const rows = await tdb.all<{ scope_json: string | null }>(
    "SELECT scope_json FROM user_roles WHERE user_id = ?",
    [userId],
  );
  let scoped = false;
  const ids = new Set<number>();
  for (const r of rows) {
    if (!r.scope_json) continue;
    try {
      const parsed = JSON.parse(r.scope_json) as { brand_ids?: unknown };
      if (parsed && Array.isArray(parsed.brand_ids)) {
        scoped = true;
        for (const id of parsed.brand_ids) if (typeof id === "number") ids.add(id);
      }
    } catch {
      /* malformed scope_json — treat as no scope from this row */
    }
  }
  return scoped ? Array.from(ids) : null;
}

/**
 * Discretionary access control (DAC) by document CATEGORY (Roadmap #12).
 *
 * Deliberately identical in shape to getBrandScopeForUser above, down to the
 * column it reads: a role assignment may carry
 * `user_roles.scope_json = {"category_ids":[...]}`. If ANY of the user's role
 * assignments declares a category_ids scope, the user is "category-scoped" and
 * may only read documents whose category_id is in the union of those ids. If
 * NO assignment declares one, returns null (unrestricted).
 *
 * The two scopes are independent and both apply: a Brand Manager scoped to
 * brand X and category "Pre-Launch" reads only documents that are in brand X
 * AND in Pre-Launch. Scoping through the role ASSIGNMENT rather than the user
 * is what lets the same person be restricted through one role and unrestricted
 * through another.
 *
 * Tenant-admins bypass this entirely (handled in canRead's Path 0, before
 * canReadNormal is ever called) — the same place brand scope is bypassed.
 */
export async function getCategoryScopeForUser(
  tdb: TenantDb,
  userId: number,
): Promise<number[] | null> {
  const rows = await tdb.all<{ scope_json: string | null }>(
    "SELECT scope_json FROM user_roles WHERE user_id = ?",
    [userId],
  );
  let scoped = false;
  const ids = new Set<number>();
  for (const r of rows) {
    if (!r.scope_json) continue;
    try {
      const parsed = JSON.parse(r.scope_json) as { category_ids?: unknown };
      if (parsed && Array.isArray(parsed.category_ids)) {
        scoped = true;
        for (const id of parsed.category_ids) if (typeof id === "number") ids.add(id);
      }
    } catch {
      /* malformed scope_json — treat as no scope from this row */
    }
  }
  return scoped ? Array.from(ids) : null;
}

/**
 * Division-based content visibility (tenant-configurable).
 *
 * When tenant_settings.enforce_division_scope = 1, a non-admin user may only
 * see documents whose division_id is in the set of their own divisions
 * (user_divisions) PLUS the shared "Common" division (slug 'common').
 * A document with division_id NULL is treated as Common and is visible to
 * everyone. A user with no user_divisions rows resolves to just {Common}.
 *
 * Returns null when scoping does not apply: feature flag off/missing, or the
 * user is a tenant-admin (admins see all divisions).
 */
export async function getDivisionScopeForUser(tdb: TenantDb, userId: number): Promise<number[] | null> {
  const flag = await tdb.get<{ enforce_division_scope: number }>(
    "SELECT enforce_division_scope FROM tenant_settings",
    [],
  );
  if (!flag || flag.enforce_division_scope !== 1) return null;

  // Tenant-admin bypass — admins see every division.
  if (await hasTenantAdminRole(tdb, userId)) return null;

  return divisionMembershipForUser(tdb, userId);
}

/**
 * The tenant-admin bypass used by getDivisionScopeForUser: a DIRECT
 * user_roles row for the 'tenant-admin' role. (isTenantAdmin above takes
 * role ids, which callers usually resolve through delegation first.)
 */
export async function hasTenantAdminRole(tdb: TenantDb, userId: number): Promise<boolean> {
  const admin = await tdb.get<{ n: number }>(
    `SELECT 1 AS n FROM user_roles ur
      JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND r.slug = 'tenant-admin'
     LIMIT 1`,
    [userId],
  );
  return !!admin;
}

/**
 * The user's divisions (user_divisions) plus the shared "Common" division —
 * the set getDivisionScopeForUser returns when division scoping applies.
 */
export async function divisionMembershipForUser(tdb: TenantDb, userId: number): Promise<number[]> {
  const ids = new Set<number>();
  const rows = await tdb.all<{ division_id: number }>(
    "SELECT division_id FROM user_divisions WHERE user_id = ?",
    [userId],
  );
  for (const r of rows) ids.add(r.division_id);

  const common = await tdb.get<{ id: number }>(
    "SELECT id FROM divisions WHERE slug = 'common'",
    [],
  );
  if (common) ids.add(common.id);

  return Array.from(ids);
}

/**
 * Content-type access control by role.
 *
 * Each role carries `roles.content_type_access` ∈ ('promotional',
 * 'non_promotional', 'both'). A user may reach a document only when the
 * document's `content_type` is in the union of their roles' permitted types.
 *
 * Returns null when the rule imposes no restriction: the user is a
 * tenant-admin, any role grants 'both', or the user holds no roles at all.
 * Null is the same "unrestricted" contract used by getBrandScopeForUser and
 * getDivisionScopeForUser.
 *
 * Note the roleless case deliberately returns null rather than an empty array:
 * a user with no roles can still read documents they created, and an empty
 * array would silently revoke that.
 */
export async function getContentTypeScopeForUser(
  tdb: TenantDb,
  userId: number,
): Promise<string[] | null> {
  // Tenant-admin bypass — admins reach every content type.
  const admin = await tdb.get<{ n: number }>(
    `SELECT 1 AS n FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND r.slug = 'tenant-admin'
      LIMIT 1`,
    [userId],
  );
  if (admin) return null;

  const rows = await tdb.all<{ content_type_access: string }>(
    `SELECT r.content_type_access FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  if (rows.length === 0) return null;

  const allowed = new Set<string>();
  for (const row of rows) {
    if (row.content_type_access === "both") return null;
    allowed.add(row.content_type_access);
  }
  return Array.from(allowed);
}

/**
 * Whether the user's content-type scope includes non-promotional material.
 * Used for medical-only surfaces (e.g. PI Documents create/maintain).
 * Null scope (tenant-admin, 'both', or roleless) is treated as allowed.
 */
export function canAccessNonPromotional(scope: string[] | null): boolean {
  return scope === null || scope.includes("non_promotional");
}

export async function canReadNormal(
  tdb: TenantDb,
  userRoleIds: number[],
  document: Pick<DocumentRow, "id" | "created_by" | "current_stage_id" | "brand_id" | "category_id" | "division_id" | "content_type" | "is_disabled">,
  userId: number,
): Promise<boolean> {
  // CMS-87 — disabled gate. A tenant-admin-disabled document is invisible on
  // every normal read path, unconditionally. Only canRead's Path 0 (admin
  // oversight bypass, evaluated BEFORE canReadNormal is ever called) can
  // still see it — so this check alone is sufficient to fully quarantine a
  // disabled document from non-admins.
  if (document.is_disabled === 1) return false;

  // Brand DAC gate — applies on top of every base read path below. A
  // brand-scoped user (e.g. Brand Manager) never has normal read to a document
  // outside their assigned brands, regardless of creator/owner/grant paths.
  const brandScope = await getBrandScopeForUser(tdb, userId);
  if (brandScope !== null) {
    if (document.brand_id == null || !brandScope.includes(document.brand_id)) return false;
  }

  // Category DAC gate (Roadmap #12) — ANDed with brand DAC exactly as the
  // division and content-type gates below are, and with the same asymmetry
  // brand DAC has: a category-scoped user cannot read a document with NO
  // category, because an uncategorised document has not been cleared for
  // them. A user with no category scope (null) is unaffected, which is every
  // user until an admin scopes one.
  const categoryScope = await getCategoryScopeForUser(tdb, userId);
  if (categoryScope !== null) {
    if (document.category_id == null || !categoryScope.includes(document.category_id)) {
      return false;
    }
  }

  // Division scope gate — ANDed with brand DAC, an additional narrowing
  // filter, never a widening one. NULL division_id = Common = visible to all.
  const divisionScope = await getDivisionScopeForUser(tdb, userId);
  if (divisionScope !== null) {
    if (document.division_id != null && !divisionScope.includes(document.division_id)) return false;
  }

  // Content-type gate — ANDed with brand DAC and division scope; a narrowing
  // filter, never a widening one. A role restricted to one content type never
  // has normal read to the other, regardless of creator/owner/grant paths.
  const contentScope = await getContentTypeScopeForUser(tdb, userId);
  if (contentScope !== null && !contentScope.includes(document.content_type)) {
    return false;
  }

  // F1 — External Designer gate: enforced centrally here so EVERY read
  // surface (detail, related-data, history, esignatures, claims, assets,
  // annotations, where-used, versions, insights …) applies the same policy.
  // External designers can only read documents they are explicitly involved
  // with, regardless of the base read paths below.
  const designerCtx = await getDesignerContext(tdb, userId);
  if (designerCtx.isExternalDesigner &&
      !(await externalDesignerCanAccess(tdb, userRoleIds, document, userId))) {
    return false;
  }

  // D — creator
  if (document.created_by === userId) return true;

  const stage = await tdb.get<Pick<StageRow, "id" | "owner_role_id">>(
    "SELECT id, owner_role_id FROM stages WHERE id = ?",
    [document.current_stage_id],
  );
  if (!stage) return false;

  // B — owner of current stage
  if (stage.owner_role_id != null && userRoleIds.includes(stage.owner_role_id)) return true;

  if (userRoleIds.length > 0) {
    const placeholders = userRoleIds.map(() => "?").join(",");

    // A (view) ∨ C (any action) — collapsed
    const anyGrant = await tdb.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM stage_permissions
       WHERE stage_id = ? AND allowed = 1
         AND role_id IN (${placeholders})`,
      [stage.id, ...userRoleIds],
    );
    if ((anyGrant?.n ?? 0) > 0) return true;
  }

  // 5 — prior transition actor (lifetime-of-document implicit view grant)
  const priorAction = await tdb.get<{ n: number }>(
    `SELECT 1 AS n FROM document_transitions
      WHERE document_id = ? AND performed_by = ?
      LIMIT 1`,
    [document.id, userId],
  );
  return (priorAction?.n ?? 0) > 0;
}

export async function canRead(
  tdb: TenantDb,
  userRoleIds: number[],
  document: Pick<DocumentRow, "id" | "created_by" | "current_stage_id" | "brand_id" | "category_id" | "division_id" | "content_type" | "is_disabled">,
  userId: number,
): Promise<boolean> {
  // Path 0 — tenant-admin oversight bypass
  if (await isTenantAdmin(tdb, userRoleIds)) return true;
  return canReadNormal(tdb, userRoleIds, document, userId);
}

// ---------------------------------------------------------------------------
// Document numbering & denormalization
// ---------------------------------------------------------------------------

export function formatDocumentNumber(
  idPrefix: string,
  year: number,
  seq: number,
): string {
  return `${idPrefix}-${year}-${String(seq).padStart(4, "0")}`;
}

/**
 * Atomically increments object_types.sequence_counter and returns the next
 * document number for that OT. MUST be called inside an outer tx.
 */
async function nextDocumentNumber(
  tdb: TenantDb,
  objectTypeId: number,
  now: Date,
): Promise<{ number: string; sequence: number }> {
  // Atomic increment via `SET counter = counter + 1 ... RETURNING` so concurrent
  // writers can never read the same value. Single round-trip; tenant-scoped via tdb.
  const row = await tdb.get<{ id_prefix: string; sequence_counter: number }>(
    `UPDATE object_types
        SET sequence_counter = sequence_counter + 1
      WHERE id = ?
      RETURNING id_prefix, sequence_counter`,
    [objectTypeId],
  );
  if (!row) throw new Error(`object_type ${objectTypeId} not found`);
  return {
    number: formatDocumentNumber(row.id_prefix, now.getFullYear(), row.sequence_counter),
    sequence: row.sequence_counter,
  };
}

interface DenormCols {
  brand_id: number | null;
  molecule_id: number | null;
  therapy_area_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  therapy_areas_json: string | null;
  languages_json: string | null;
  start_date: string | null;
  sku_id: number | null;
  /** Every selected SKU (sku_id keeps only the first), for the brand check. */
  sku_ids: number[];
  /** The object type has a Brand field, so a SKU needs a brand to belong to. */
  has_brand_field: boolean;
  /**
   * The product row of the document: the Product Picker's value when the object type has that field, otherwise the
   * product of the primary SKU (when that SKU is linked to one).
   */
  product_id: number | null;
  /** The object type has a Product Picker field: the product was chosen, and is validated (validateRelationalSelection). */
  has_product_field: boolean;
  /**
   * The product master is on for the tenant (services/productsFeature.ts). Off: the Product field is treated as absent,
   * no product is derived from the SKU, and an edit keeps the product the document already holds (hidden, not removed).
   */
  products_enabled: boolean;
  /** Every selected therapy area (a multi picker may hold several; therapy_area_id keeps the first). */
  therapy_area_ids: number[];
}

/**
 * M13 — country picker values written in either ISO spelling ("IN" / "IND")
 * are stored under the canonical code (lib/countryCodes.ts), in data_json and
 * so in target_country / countries_json. Every document write funnels through
 * createDocument / updateDocumentData (UI, API, bulk edit, bulk upload), so
 * this one call covers them. Returns a new object; other fields untouched.
 */
export async function canonicaliseCountryFields(
  tdb: TenantDb,
  objectTypeId: number,
  data: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const fds = await tdb.all<{ slug: string }>(
    "SELECT slug FROM field_definitions WHERE object_type_id = ? AND field_type IN ('country_picker', 'country_multi_picker')",
    [objectTypeId],
  );
  if (fds.length === 0) return data;
  const out = { ...data };
  for (const fd of fds) {
    if (out[fd.slug] != null) out[fd.slug] = canonicaliseCountryValue(out[fd.slug]);
  }
  return out;
}

export async function deriveDenormCols(
  tdb: TenantDb,
  objectTypeId: number,
  data: Record<string, unknown>,
): Promise<DenormCols> {
  const out: DenormCols = {
    brand_id: null,
    molecule_id: null,
    therapy_area_id: null,
    target_country: null,
    countries_json: null,
    therapy_areas_json: null,
    languages_json: null,
    start_date: null,
    sku_id: null,
    sku_ids: [],
    has_brand_field: false,
    product_id: null,
    has_product_field: false,
    products_enabled: await isProductsEnabledFor(tdb),
    therapy_area_ids: [],
  };
  // With the product master off a Product field is hidden from the form and ignored here, whatever the data holds.
  const fds = (await tdb.all<{ slug: string; field_type: string }>(
    "SELECT slug, field_type FROM field_definitions WHERE object_type_id = ?",
    [objectTypeId],
  )).filter((fd) => out.products_enabled || fd.field_type !== "product_picker");
  out.has_brand_field = fds.some((fd) => fd.field_type === "brand_picker");
  out.has_product_field = fds.some((fd) => fd.field_type === "product_picker");
  for (const fd of fds) {
    const v = data[fd.slug];
    if (v == null) continue;
    switch (fd.field_type) {
      case "brand_picker": {
        const n = Number(v);
        if (Number.isFinite(n)) out.brand_id = n;
        break;
      }
      case "molecule_picker": {
        const n = Number(v);
        if (Number.isFinite(n)) out.molecule_id = n;
        break;
      }
      case "therapy_area_picker": {
        const n = Number(v);
        if (Number.isFinite(n)) {
          out.therapy_area_id = n;
          out.therapy_area_ids = [n];
        }
        break;
      }
      case "product_picker": {
        // One product row (a product name with several variants is narrowed to the chosen variant on the form).
        const n = v === "" ? NaN : Number(Array.isArray(v) ? v[0] : v);
        if (Number.isInteger(n) && n > 0) out.product_id = n;
        break;
      }
      case "therapy_area_multi_picker": {
        // Multi-select: store as JSON array; also set therapy_area_id to
        // the first value for backward-compat filters.
        const arr: unknown[] = Array.isArray(v) ? v as unknown[] : [v];
        const ids = arr.map((x) => Number(x)).filter((n) => Number.isFinite(n));
        if (ids.length > 0) {
          out.therapy_area_id = ids[0]!;
          out.therapy_areas_json = JSON.stringify(ids);
          out.therapy_area_ids = ids;
        }
        break;
      }
      case "country_picker":
        // Canonical code (M13) even for a caller that skipped canonicaliseCountryFields.
        out.target_country = canonicalCountryCode(v) ?? String(v);
        break;
      case "country_multi_picker": {
        // Multi-select: store as JSON array; also set target_country to the
        // first code for backward-compat filters.
        const arr: unknown[] = Array.isArray(v) ? v as unknown[] : [v];
        const codes = canonicalCountryList(arr.map((x) => String(x)).filter((s) => s.length > 0));
        if (codes.length > 0) {
          out.target_country = codes[0]!;
          out.countries_json = JSON.stringify(codes);
        }
        break;
      }
      case "language_picker": {
        const arr: unknown[] = Array.isArray(v) ? v as unknown[] : [v];
        const slugs = arr.map((x) => String(x)).filter((s) => s.length > 0);
        if (slugs.length > 0) out.languages_json = JSON.stringify(slugs);
        break;
      }
      case "date": {
        // ISO date string (YYYY-MM-DD)
        const s = String(v).trim();
        if (s.match(/^\d{4}-\d{2}-\d{2}$/)) out.start_date = s;
        break;
      }
      case "sku_picker": {
        // Step 26b: SKU is now multi-select; storage is number[] (scalar
        // accepted for back-compat with pre-migration data_json payloads).
        // The denorm column `documents.sku_id` keeps the first selected SKU
        // so existing list-filter/enrichment paths continue to work.
        const arr: unknown[] = Array.isArray(v) ? v as unknown[] : [v];
        const ids = arr
          .map((x) => Number(x))
          .filter((n) => Number.isFinite(n));
        out.sku_id = ids.length > 0 ? ids[0]! : null;
        out.sku_ids = ids;
        break;
      }
    }
  }
  // Without a Product field the form is exactly what it was; the product is derived from the primary SKU (a SKU belongs
  // to one product row) so the Approved Email can use it. Nothing is validated against it. Not while the product master
  // is off: the document then holds no product (an existing one is kept by the edit path).
  if (out.products_enabled && !out.has_product_field && out.sku_id != null) {
    const sku = await tdb.get<{ product_id: number | null }>("SELECT product_id FROM skus WHERE id = ?", [out.sku_id]);
    out.product_id = sku?.product_id != null ? Number(sku.product_id) : null;
  }
  return out;
}

export async function validateDocumentRelationalData(
  tdb: TenantDb,
  selection: RelationalSelection,
): Promise<void> {
  await validateRelationalSelection(tdb, selection);
}

export function bindingHash(dataJson: string): string {
  return crypto.createHash("sha256").update(dataJson).digest("hex");
}

// ---------------------------------------------------------------------------
// createDocument — enters stage 1 (lowest order_index) immediately
// ---------------------------------------------------------------------------

export interface CreateDocumentInput {
  objectTypeId: number;
  title: string;
  document_type_id: number | null;
  data?: Record<string, unknown>;
  // Optional explicit workflow (lifecycle) selection. When omitted, the
  // original (lowest active version) lifecycle for the object type is used, so
  // single-workflow tenants like Hetero/Sciagen are unaffected and Wockhardt's
  // V1 stays the deterministic default. When set, it is validated to be an
  // active lifecycle of this tenant + object type.
  lifecycleId?: number;
  /**
   * Blocker 5 — enforce the object type's required fields (services/
   * requiredFields.ts). Set by the paths where a person types or uploads the
   * metadata: POST /api/documents (single wizard, Upload multiple, CMS-248
   * drag-and-drop) and the ZIP+CSV bulk upload. Left off — unchanged
   * behaviour — by derived creations that inherit metadata from a source
   * document or write it onto the denormalised columns after this call (copy,
   * cross-tenant copy, translation, AI localisation, AI brief generation) and
   * by the MCP saveDraftToCms AI-draft tool. Edits of all of those are still
   * held to the no-worsening rule in updateDocumentData.
   */
  enforceRequiredFields?: boolean;
  uploadBatchId?: number;
}

export interface CreateDocumentResult {
  documentId: number;
  documentNumber: string;
  versionId: number;
  /**
   * Roadmap #71 — the tenant's configured Material ID for this document, or
   * null when this tenant has no template for the object type. Separate from
   * documentNumber above and from the approval code issued later; see
   * migration 080's header for why all three exist.
   */
  materialId: string | null;
}

export function createDocument(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: CreateDocumentInput,
  now: Date = new Date(),
): Promise<CreateDocumentResult> {
  return withTransaction((tx) => createDocumentTx(tx, tenantId, userId, input, now));
}

/**
 * createDocument inside a caller's transaction: the Approved Email submit creates the review document,
 * its frozen email asset and the lifecycle link in ONE transaction (services/crmEmailDocument.ts).
 */
export async function createDocumentTx(
  tx: Db,
  tenantId: number,
  userId: number,
  input: CreateDocumentInput,
  now: Date = new Date(),
): Promise<CreateDocumentResult> {
  {
    const tdb = getTenantDb(tx, tenantId);
    // Pick the lifecycle for this OT. If the caller selected one explicitly
    // (multi-workflow object types), validate it is an active lifecycle of this
    // tenant + object type; otherwise fall back to the highest active version.
    //
    // F7 — `lifecycles.applies_to_conditions_json` is evaluated against the
    // attributes the document is being created WITH. There is no row yet, so
    // the candidate is assembled from the creation input; the evaluator handles
    // a null id by answering its empty-document values for claims/amendment/AI
    // conditions, which is correct for a document that has none of those things
    // at creation time.
    const creationData = await canonicaliseCountryFields(tdb, input.objectTypeId, (input.data ?? {}) as Record<string, unknown>);
    // Before the lifecycle lookup and number allocation, so a refused create
    // consumes nothing.
    if (input.enforceRequiredFields) {
      await validateRequiredFields(tdb, input.objectTypeId, creationData);
    }
    const numOrNull = (v: unknown): number | null => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const lifecycleCandidate: EvaluableDocument = {
      id: null,
      object_type_id: input.objectTypeId,
      content_type: typeof creationData.content_type === "string" ? creationData.content_type : null,
      target_country: typeof creationData.target_country === "string" ? creationData.target_country : null,
      brand_id: numOrNull(creationData.brand_id),
      therapy_area_id: numOrNull(creationData.therapy_area_id),
      molecule_id: numOrNull(creationData.molecule_id),
      document_type_id: input.document_type_id ? input.document_type_id : null,
      priority: typeof creationData.priority === "string" ? creationData.priority : null,
      compliance_risk_score: null,
      current_version_id: null,
    };

    let lifecycle: { id: number } | undefined;
    if (input.lifecycleId != null) {
      lifecycle = await tdb.get<{ id: number }>(
        "SELECT id FROM lifecycles WHERE id = ? AND object_type_id = ? AND is_active = 1",
        [input.lifecycleId, input.objectTypeId],
      );
      if (!lifecycle) {
        throw new Error(
          `lifecycle ${input.lifecycleId} is not a valid active workflow for object_type ${input.objectTypeId}`,
        );
      }
      const applicable = await listApplicableLifecycles(tdb, input.objectTypeId, lifecycleCandidate);
      if (applicable.length > 0 && !applicable.some((l) => l.id === lifecycle!.id)) {
        throw new Error(
          `lifecycle ${input.lifecycleId} does not apply to this document — its applies-to conditions are not satisfied`,
        );
      }
    } else {
      // Deterministic default: the ORIGINAL (lowest-version) active lifecycle.
      // For single-workflow object types (Hetero/Sciagen/Platform Admin) there
      // is exactly one active lifecycle so the tiebreak is irrelevant. For
      // multi-workflow OTs (Wockhardt's V1+V2) this keeps the original V1 as the
      // backend default even when a caller omits lifecycle_id — V1-as-default is
      // a backend invariant, not a frontend-only behavior.
      // Prefer the lowest-version lifecycle whose applies-to conditions this
      // document satisfies. Falling back to the unconditional query keeps the
      // historical behaviour exactly when nothing has conditions configured,
      // and prevents a tenant that mis-configures every lifecycle from being
      // unable to create documents at all.
      const applicable = await listApplicableLifecycles(tdb, input.objectTypeId, lifecycleCandidate);
      lifecycle = applicable[0]
        ?? await tdb.get<{ id: number }>(
          "SELECT id FROM lifecycles WHERE object_type_id = ? AND is_active = 1 ORDER BY version ASC LIMIT 1",
          [input.objectTypeId],
        );
    }
    if (!lifecycle) throw new Error(`no active lifecycle for object_type ${input.objectTypeId}`);

    // First stage = lowest order_index in that lifecycle
    const firstStage = await tdb.get<{ id: number }>(
      "SELECT id FROM stages WHERE lifecycle_id = ? ORDER BY order_index ASC LIMIT 1",
      [lifecycle.id],
    );
    if (!firstStage) throw new Error(`lifecycle ${lifecycle.id} has no stages`);

    const { number } = await nextDocumentNumber(tdb, input.objectTypeId, now);
    const data = creationData;
    const dataJson = JSON.stringify(data);
    const denorm = await deriveDenormCols(tdb, input.objectTypeId, data);
    await validateDocumentRelationalData(tdb, {
      therapyAreaId: denorm.therapy_area_id,
      therapyAreaIds: denorm.therapy_area_ids,
      moleculeId: denorm.molecule_id,
      brandId: denorm.brand_id,
      skuIds: denorm.sku_ids,
      brandFieldPresent: denorm.has_brand_field,
      productId: denorm.has_product_field ? denorm.product_id : null,
      productFieldPresent: denorm.has_product_field,
    });

    // Roadmap #71 — the Material ID, a THIRD identifier separate from the
    // document number just minted above and from the approval code issued much
    // later. Null unless this tenant has configured a template for this object
    // type, so a tenant that does not use the feature is untouched. Inside this
    // same transaction, next to nextDocumentNumber, so a failure below rolls
    // the consumed sequence number back with everything else.
    const materialId = await generateMaterialIdForDocument(tdb, tenantId, {
      objectTypeId: input.objectTypeId,
      brandId: denorm.brand_id,
      moleculeId: denorm.molecule_id,
      country: denorm.target_country,
      now,
    });

    const docInsert = await tdb.run(
      `INSERT INTO documents
         (object_type_id, lifecycle_id, document_number, title, current_stage_id,
          created_by, brand_id, molecule_id, therapy_area_id, target_country, sku_id,
          document_type_id, countries_json, therapy_areas_json, languages_json, start_date, material_id, product_id,
          upload_batch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.objectTypeId, lifecycle.id, number, input.title, firstStage.id,
        userId, denorm.brand_id, denorm.molecule_id, denorm.therapy_area_id, denorm.target_country, denorm.sku_id,
        input.document_type_id, denorm.countries_json, denorm.therapy_areas_json, denorm.languages_json, denorm.start_date,
        materialId, denorm.product_id, input.uploadBatchId ?? null,
      ],
    );
    const documentId = Number(docInsert.lastInsertRowid);

    const vInsert = await tdb.run(
      `INSERT INTO document_versions
         (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
       VALUES (?, 1, 0, 1, 'draft', 'Initial version', ?, ?)`,
      [documentId, dataJson, userId],
    );
    const versionId = Number(vInsert.lastInsertRowid);

    await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);

    return { documentId, documentNumber: number, versionId, materialId };
  }
}

// ---------------------------------------------------------------------------
// updateDocument — creates a new version, refreshes denorm cols
// ---------------------------------------------------------------------------

export interface UpdateDocumentResult {
  versionId: number;
  versionNumber: number;
}

export function updateDocumentData(
  rawDb: Db,
  tenantId: number,
  userId: number,
  documentId: number,
  inputData: Record<string, unknown>,
  changeReason?: string,
): Promise<UpdateDocumentResult> {
  if (!changeReason || !changeReason.trim()) {
    throw new Error("change_reason is required when editing document data");
  }
  return withTransaction(async (tx): Promise<UpdateDocumentResult> => {
    const tdb = getTenantDb(tx, tenantId);
    const doc = await tdb.get<Pick<DocumentRow, "id" | "object_type_id" | "product_id">>(
      "SELECT id, object_type_id, product_id FROM documents WHERE id = ?",
      [documentId],
    );
    if (!doc) throw new Error(`document ${documentId} not found`);
    const data = await canonicaliseCountryFields(tdb, doc.object_type_id, inputData);

    // Blocker 5 — required metadata, no-worsening rule (services/
    // requiredFields.ts): an edit may not empty a required field that has a
    // value in the CURRENT version; one that is already empty (legacy data)
    // may stay empty so the rest of the document remains editable. This is
    // the single funnel for both PATCH /api/documents/:id and the bulk update
    // job, so both behave identically.
    const current = await tdb.get<{ data_json: string | null }>(
      `SELECT v.data_json FROM documents d
         JOIN document_versions v ON v.id = d.current_version_id
        WHERE d.id = ?`,
      [documentId],
    );
    let previousData: Record<string, unknown> = {};
    try {
      const parsed: unknown = current?.data_json ? JSON.parse(current.data_json) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) previousData = parsed as Record<string, unknown>;
    } catch { previousData = {}; }
    await checkRequiredFieldsOnUpdate(tdb, doc.object_type_id, previousData, data);

    // Regulated major.minor: every edit is a new MINOR DRAFT off the latest
    // version (1.0 -> 1.1, 0.1 -> 0.2). version_number stays the internal seq.
    const last = await tdb.get<Pick<DocumentVersionRow, "version_number" | "major_version" | "minor_version">>(
      `SELECT version_number, major_version, minor_version
         FROM document_versions WHERE document_id = ?
        ORDER BY version_number DESC LIMIT 1`,
      [documentId],
    );
    const nextVer = (last?.version_number ?? 0) + 1;
    const nextMajor = last?.major_version ?? 0;
    const nextMinor = (last?.minor_version ?? 0) + 1;
    const dataJson = JSON.stringify(data);
    const ins = await tdb.run(
      `INSERT INTO document_versions
         (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`,
      [documentId, nextVer, nextMajor, nextMinor, changeReason.trim(), dataJson, userId],
    );
    const versionId = Number(ins.lastInsertRowid);

    const denorm = await deriveDenormCols(tdb, doc.object_type_id, data);
    await validateDocumentRelationalData(tdb, {
      therapyAreaId: denorm.therapy_area_id,
      therapyAreaIds: denorm.therapy_area_ids,
      moleculeId: denorm.molecule_id,
      brandId: denorm.brand_id,
      skuIds: denorm.sku_ids,
      brandFieldPresent: denorm.has_brand_field,
      productId: denorm.has_product_field ? denorm.product_id : null,
      productFieldPresent: denorm.has_product_field,
      // The product the document already holds may have been deactivated since; keeping it is allowed.
      currentProductId: doc.product_id,
    });
    await tdb.run(
      `UPDATE documents
         SET current_version_id = ?, brand_id = ?, molecule_id = ?,
             therapy_area_id = ?, target_country = ?, sku_id = ?,
             countries_json = ?, therapy_areas_json = ?, languages_json = ?, start_date = ?, product_id = ?,
             updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
       WHERE id = ?`,
      [
        versionId, denorm.brand_id, denorm.molecule_id, denorm.therapy_area_id, denorm.target_country, denorm.sku_id,
        denorm.countries_json, denorm.therapy_areas_json, denorm.languages_json, denorm.start_date,
        // Product master off: the product the document holds is hidden, not removed.
        denorm.products_enabled ? denorm.product_id : doc.product_id ?? null,
        documentId,
      ],
    );
    return { versionId, versionNumber: nextVer };
  });
}

// ---------------------------------------------------------------------------
// bumpDocumentVersionForAsset — advances the SAME document_versions sequence
// updateDocumentData uses, but for a new asset file version being uploaded,
// so the document's version number and the asset's version_major/minor never
// drift onto two separate counters. (Approval's major bump is handled
// separately, in place, by performTransition -- see the "Regulated
// versioning" comment there; the asset's own major bump in
// assetWatermarkRunner.ts already lines up with it for the same reason.)
// ---------------------------------------------------------------------------
export async function bumpDocumentVersionForAsset(
  tdb: TenantDb,
  documentId: number,
  userId: number,
  changeReason: string,
): Promise<{ versionId: number; major: number; minor: number }> {
  const last = await tdb.get<Pick<DocumentVersionRow, "version_number" | "major_version" | "minor_version" | "data_json">>(
    `SELECT version_number, major_version, minor_version, data_json
       FROM document_versions WHERE document_id = ?
      ORDER BY version_number DESC LIMIT 1`,
    [documentId],
  );
  const nextVer = (last?.version_number ?? 0) + 1;
  const major = last?.major_version ?? 0;
  const minor = (last?.minor_version ?? 0) + 1;
  const ins = await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`,
    [documentId, nextVer, major, minor, changeReason, last?.data_json ?? "{}", userId],
  );
  const versionId = Number(ins.lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  return { versionId, major, minor };
}

// ---------------------------------------------------------------------------
// performTransition — the atomic engine.
// One tx wraps:
//   1. Permission check (canTransition)
//   2. Idempotency (UPDATE … WHERE current_stage_id = fromStage)
//   3. eSignature capture (if stage requires it)
//   4. Approval code generation (if to_stage.issues_approval_code = 1)
//   5. re_review_schedule row (if to_stage.triggers_re_review = 1)
//   6. document_transitions audit row
// Any failure rolls back the entire transaction.
// ---------------------------------------------------------------------------

export interface PerformTransitionInput {
  documentId: number;
  transitionId: number;
  comment?: string;
  signing?: SigningContext;
  /** Per-person assignment: who the document is handed to at the target stage. */
  assignedUserId?: number | null;
  /** Eligible approvers selected to receive the forward-transition email. */
  notificationUserIds?: number[];
  ipAddress?: string | null;
  userAgent?: string | null;
  /**
   * INTERNAL — set only by the parallel-review consolidation path. The
   * reviewer's e-signature was already captured (and hash-chained) earlier in
   * THIS SAME transaction as their sub-decision; re-capturing it here would
   * mint a second, duplicate signature for one human act. The id is verified
   * against document / version / signer before it is accepted, so the
   * "approval code requires a real e-signature" invariant still holds.
   * Never populated from an HTTP request body.
   */
  preCapturedEsignatureId?: number | null;
  /** INTERNAL — true when called from the parallel consolidation step. */
  skipParallelDispatch?: boolean;
  /**
   * INTERNAL — set only by the emergency-bypass service (migration 049).
   * Waives exactly ONE requirement: the actor's own authorization to perform
   * this transition (the case the feature exists for — the only holder of the
   * required role is unavailable). Everything else stays enforced, including
   * the legal-hold freeze, the content gates, Fair Balance, and above all the
   * "an approval code requires a captured e-signature" invariant.
   */
  emergencyBypass?: { reason: string; authorizedBy: number };
}

// ---------------------------------------------------------------------------
// Per-person assignment (migration 064).
//
// Candidates for a transition = active users holding the TARGET stage's
// owner_role_id whose brand DAC scope AND division scope admit this
// document (CMS-131). When a candidate has an active outbound delegation,
// the delegate is surfaced so the actor can hand the task straight to the
// person covering.
// ---------------------------------------------------------------------------

export interface TransitionCandidate {
  id: number;
  name: string;
  email: string;
  delegation: { delegate_id: number; delegate_name: string; end_date: string } | null;
}

/**
 * The reviewer to start from for a stage, so the person moving a document on usually confirms instead of choosing:
 * the only eligible candidate, else the candidate most recently assigned to that same stage on a document of the
 * same brand (else of any brand). Null when nothing points to one person. Only ever one of `candidates`.
 */
export async function suggestTransitionAssignee(
  tdb: TenantDb,
  toStageId: number,
  brandId: number | null,
  candidates: Array<{ id: number }>,
): Promise<number | null> {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].id;
  const ids = candidates.map((c) => c.id);
  const inList = ids.map(() => "?").join(",");
  const recent = async (sameBrand: boolean) =>
    (await tdb.get<{ assigned_user_id: number }>(
      `SELECT dt.assigned_user_id FROM document_transitions dt
         JOIN documents d ON d.id = dt.document_id
        WHERE dt.to_stage_id = ? AND dt.assigned_user_id IN (${inList})
          ${sameBrand ? "AND d.brand_id = ?" : ""}
        ORDER BY dt.performed_at DESC, dt.id DESC LIMIT 1`,
      sameBrand ? [toStageId, ...ids, brandId] : [toStageId, ...ids],
    ))?.assigned_user_id ?? null;
  return (brandId != null ? await recent(true) : null) ?? (await recent(false));
}

export async function listTransitionCandidates(
  tdb: TenantDb,
  doc: Pick<DocumentRow, "brand_id" | "category_id" | "division_id">,
  toStageOwnerRoleId: number | null,
): Promise<TransitionCandidate[]> {
  if (toStageOwnerRoleId == null) return [];
  const holders = await tdb.all<{ id: number; name: string; email: string }>(
    `SELECT DISTINCT u.id, u.name, u.email
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
      WHERE ur.role_id = ? AND u.status = 'active'
      ORDER BY u.name`,
    [toStageOwnerRoleId],
  );
  const out: TransitionCandidate[] = [];
  for (const u of holders) {
    // Brand DAC: same gate canRead/my-tasks apply — a brand-scoped user only
    // works documents inside their brand set (NULL-brand docs excluded).
    const scope = await getBrandScopeForUser(tdb, u.id);
    if (scope !== null && (doc.brand_id == null || !scope.includes(doc.brand_id))) continue;

    // Category DAC (Roadmap #12): same ANDed gate, and same asymmetry as brand
    // — a category-scoped user cannot be offered a document with no category,
    // because they could not read it once assigned.
    const categoryScope = await getCategoryScopeForUser(tdb, u.id);
    if (categoryScope !== null && (doc.category_id == null || !categoryScope.includes(doc.category_id))) continue;

    // Division scope (CMS-131): same ANDed narrowing gate as canReadNormal —
    // NULL division_id = Common = visible to all, never a widening filter.
    const divisionScope = await getDivisionScopeForUser(tdb, u.id);
    if (divisionScope !== null && doc.division_id != null && !divisionScope.includes(doc.division_id)) continue;

    const outbound = await getOutboundForUser(tdb, u.id);
    // Only surface delegations that are currently in-window (not upcoming).
    const today = new Date().toISOString().slice(0, 10);
    const active = outbound && outbound.start_date <= today ? outbound : null;
    out.push({
      id: u.id,
      name: u.name,
      email: u.email,
      delegation: active
        ? {
            delegate_id: active.delegate_user_id,
            delegate_name: active.delegate_name,
            end_date: active.end_date,
          }
        : null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Notification recipient scoping
//
// Role-wide notification fan-outs (send-back, SLA breach, forward with no
// named assignee) used to email EVERY active holder of a role, ignoring the
// document's brand / division / content type. In production that sent a
// Research-division Emrok send-back to Marketing Initiators of every division.
// These helpers apply the same narrowing gates as canReadNormal and
// listTransitionCandidates, so an email only reaches someone who could
// actually open the document.
// ---------------------------------------------------------------------------

type ScopeDoc = Pick<DocumentRow, "brand_id" | "division_id" | "content_type">;

/** Keep only the users who pass the document's brand, division and content-type scopes. */
export async function filterRecipientsByDocumentScope(
  tdb: TenantDb,
  doc: ScopeDoc,
  userIds: Array<number | null | undefined>,
): Promise<number[]> {
  const out: number[] = [];
  for (const uid of new Set(userIds.filter((u): u is number => typeof u === "number"))) {
    const brandScope = await getBrandScopeForUser(tdb, uid);
    if (brandScope !== null && (doc.brand_id == null || !brandScope.includes(doc.brand_id))) continue;

    const divisionScope = await getDivisionScopeForUser(tdb, uid);
    if (divisionScope !== null && doc.division_id != null && !divisionScope.includes(doc.division_id)) continue;

    const contentScope = await getContentTypeScopeForUser(tdb, uid);
    if (contentScope !== null && !contentScope.includes(doc.content_type)) continue;

    out.push(uid);
  }
  return out;
}

/** Active holders of a role, narrowed to those within the document's scope. */
export async function scopedRoleRecipients(
  tdb: TenantDb,
  doc: ScopeDoc,
  roleId: number | null,
): Promise<number[]> {
  if (roleId == null) return [];
  const holders = await tdb.all<{ id: number }>(
    `SELECT DISTINCT u.id
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
      WHERE ur.role_id = ? AND u.status = 'active'`,
    [roleId],
  );
  return filterRecipientsByDocumentScope(tdb, doc, holders.map((h) => h.id));
}

/**
 * The person who last worked a stage on this document: whoever performed the
 * most recent transition OUT of it. When a document is sent back to that
 * stage, this is the person who has to act on it again. Null when the
 * document has never left the stage.
 */
export async function lastStageWorker(
  tdb: TenantDb,
  documentId: number,
  stageId: number,
): Promise<number | null> {
  const row = await tdb.get<{ performed_by: number | null }>(
    `SELECT dt.performed_by
       FROM document_transitions dt
       JOIN users u ON u.id = dt.performed_by
      WHERE dt.document_id = ? AND dt.from_stage_id = ? AND u.status = 'active'
      ORDER BY dt.performed_at DESC, dt.id DESC
      LIMIT 1`,
    [documentId, stageId],
  );
  return row?.performed_by ?? null;
}

export class AssigneeRequiredError extends Error {
  constructor() { super("assignee_required"); this.name = "AssigneeRequiredError"; }
}
export class InvalidAssigneeError extends Error {
  constructor(message: string) { super(message); this.name = "InvalidAssigneeError"; }
}

export interface PerformTransitionResult {
  documentTransitionId: number;
  toStageId: number;
  esignatureId: number | null;
  approvalCodeId: number | null;
  approvalCode: string | null;
  notificationUserIds: number[];
  /**
   * Present only when the document sits at a parallel-review stage.
   * `status: "partial"` means the caller's review was RECORDED but the
   * document did NOT move — approvalCode is null in that case, so every
   * existing post-transition side effect (watermarking, approval emails)
   * stays correctly dormant without needing to know about parallel review.
   */
  parallel?: {
    status: "partial" | "advanced" | "sent_back";
    message: string;
    round: number;
    decided_count: number;
    pending_count: number;
    assignment_id: number;
  };
}

export class TransitionConflictError extends Error {
  constructor(message: string) { super(message); this.name = "TransitionConflictError"; }
}
/**
 * A legal hold freezes a document completely. Distinct from
 * TransitionForbiddenError (a permission problem the user might fix by asking
 * someone else to act) so routes can answer 423 Locked and the UI can render
 * the hold banner instead of a generic "not authorized".
 */
export class LegalHoldError extends Error {
  constructor(message: string, public readonly holdName: string, public readonly holdReason: string) {
    super(message);
    this.name = "LegalHoldError";
  }
}
export class TransitionForbiddenError extends Error {
  constructor(message: string) { super(message); this.name = "TransitionForbiddenError"; }
}
export class TransitionValidationError extends Error {
  constructor(message: string) { super(message); this.name = "TransitionValidationError"; }
}

// Step 21: pre-transition content gate. Carries structured details so the
// client can render a "Content Incomplete" dialog with per-check guidance
// (which tab to navigate to, what to upload/link). Distinct from generic
// validation so the route can return a richer payload.
export class PreTransitionValidationError extends Error {
  constructor(
    public readonly details: {
      missing_assets: boolean;
      missing_claims: boolean;
      destination_stage_name: string;
      document_number: string;
      document_type_label: string | null;
    },
  ) {
    super("pre_transition_validation_failed");
    this.name = "PreTransitionValidationError";
  }
}

// ---------------------------------------------------------------------------
// e-Signature capture — ONE implementation, shared by every path that signs
// (normal transitions, parallel-review sub-decisions, emergency bypass).
// Extracted verbatim from performTransition; the validation rules, the
// CMS-165 intent/action-type consistency check, the binding hash and the
// tamper-evidence chaining are unchanged.
// ---------------------------------------------------------------------------

const ALLOWED_ESIGN_INTENTS = new Set(["approve", "reject", "acknowledge"]);

interface CaptureEsignatureArgs {
  tenantId: number;
  userId: number;
  doc: Pick<DocumentRow, "id" | "current_version_id">;
  /** Stage whose configured meaning options constrain `signing.meaning`. */
  toStage: StageRow;
  signing: SigningContext | undefined;
  /** Send-backs may only be signed "reject"; everything else approve/acknowledge. */
  isSendBack: boolean;
  /** Human label for the error message ("forward", "send_back", …). */
  actionTypeLabel: string;
  now: Date;
}

export async function captureEsignature(
  tx: Db,
  tdb: TenantDb,
  args: CaptureEsignatureArgs,
): Promise<number> {
  const { userId, doc, toStage, signing, isSendBack, actionTypeLabel, now } = args;
  if (!signing) {
    throw new TransitionValidationError("esignature required for this transition");
  }
  // Runtime validation of the signing payload — TS cast at the route boundary
  // is not enough for a regulated eSignature record (21 CFR Part 11 / Annex 11).
  const meaning = typeof signing.meaning === "string" ? signing.meaning.trim() : "";
  const statementText = typeof signing.statementText === "string"
    ? signing.statementText.trim()
    : "";
  if (!meaning) {
    throw new TransitionValidationError("signing.meaning is required");
  }
  if (!statementText) {
    throw new TransitionValidationError("signing.statement_text is required");
  }
  if (!ALLOWED_ESIGN_INTENTS.has(signing.intent)) {
    throw new TransitionValidationError(
      `signing.intent must be one of: ${[...ALLOWED_ESIGN_INTENTS].join(", ")}`,
    );
  }
  // CMS-165: the signed intent must match the transition actually being
  // performed -- otherwise the hash-chained esignature record could say
  // "I reject this" while the document simultaneously moves forward, an
  // inconsistency a 21 CFR Part 11 / Annex 11 audit trail can't tolerate.
  // Only a send-back may be signed with intent "reject"; every other
  // transition (forward, withdraw, re_open, escalate) may only be signed
  // "approve" or "acknowledge".
  const intentsForActionType = isSendBack
    ? new Set(["reject"])
    : new Set(["approve", "acknowledge"]);
  if (!intentsForActionType.has(signing.intent)) {
    throw new TransitionValidationError(
      `signing.intent "${signing.intent}" is not valid for a "${actionTypeLabel}" transition ` +
        `(allowed: ${[...intentsForActionType].join(", ")})`,
    );
  }
  // If toStage declares specific meaning options, enforce membership.
  // Uses DB-configured meanings (stage links → tenant rows → hardcoded defaults),
  // matching what available-transitions returns to the confirmation dialog.
  const allowedMeanings = (await meaningOptionsForStageDb(tdb, toStage)).map((o) => o.meaning);
  if (allowedMeanings.length > 0 && !allowedMeanings.includes(meaning)) {
    throw new TransitionValidationError(
      `signing.meaning "${meaning}" is not valid for stage "${toStage.name}" ` +
        `(allowed: ${allowedMeanings.join(", ")})`,
    );
  }

  const signer = await tdb.get<{ name: string; email: string }>(
    "SELECT name, email FROM users WHERE id = ?",
    [userId],
  );
  if (!signer) throw new TransitionValidationError(`signer user ${userId} not found`);

  const version = await tdb.get<DocumentVersionRow>(
    "SELECT * FROM document_versions WHERE id = ?",
    [doc.current_version_id],
  );
  if (!version) throw new TransitionValidationError("current version missing");

  const hash = bindingHash(version.data_json);
  const r = await tdb.run(
    `INSERT INTO esignatures
       (document_id, document_version_id, signer_user_id,
        signer_name_snapshot, signer_email_snapshot,
        meaning, statement_text, binding_hash, intent,
        ip_address, user_agent, signed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      doc.id, version.id, userId,
      signer.name, signer.email,
      meaning, statementText, hash, signing.intent,
      signing.ipAddress ?? null, signing.userAgent ?? null,
      now.toISOString(),
    ],
  );
  const esignatureId = Number(r.lastInsertRowid);
  // Fix 5: tamper-evidence hash chain — link this signature to the
  // previous chained row for the tenant, inside the same transaction.
  await chainRow(tx, "esignatures", esignatureId);
  return esignatureId;
}

/**
 * Verify an already-captured signature genuinely binds to this document, this
 * version and this signer before it is allowed to satisfy the
 * approval-code ↔ e-signature invariant. Fails closed.
 */
async function assertBoundEsignature(
  tdb: TenantDb,
  esignatureId: number,
  documentId: number,
  documentVersionId: number | null,
  signerUserId: number,
): Promise<number> {
  const row = await tdb.get<{
    id: number; document_id: number; document_version_id: number; signer_user_id: number;
  }>(
    "SELECT id, document_id, document_version_id, signer_user_id FROM esignatures WHERE id = ?",
    [esignatureId],
  );
  if (
    !row ||
    row.document_id !== documentId ||
    row.document_version_id !== documentVersionId ||
    row.signer_user_id !== signerUserId
  ) {
    throw new TransitionValidationError(
      "pre-captured e-signature does not bind to this document, version and signer",
    );
  }
  return row.id;
}

/**
 * Public entry point — owns the transaction. The body lives in
 * performTransitionTx so the parallel-review consolidation step can run the
 * REAL transition (with every guard intact) inside the same transaction that
 * recorded the final reviewer's decision, instead of reimplementing it.
 */
export function performTransition(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: PerformTransitionInput,
  now: Date = new Date(),
): Promise<PerformTransitionResult> {
  return withTransaction((tx) => performTransitionTx(tx, tenantId, userId, input, now));
}

export async function performTransitionTx(
  tx: Db,
  tenantId: number,
  userId: number,
  input: PerformTransitionInput,
  now: Date = new Date(),
): Promise<PerformTransitionResult> {
  {
    // ---------------------------------------------------------------------
    // LEGAL HOLD — the first thing this function does, before role checks,
    // content gates, Fair Balance, signing, or anything else. A held document
    // is FROZEN: this blocks EVERY transition type, forward and backward
    // alike, including send-backs and rejections. That breadth is deliberate —
    // a preserved document must not move at all while the hold is in force,
    // and "it only went backwards" is not a defence in a discovery dispute.
    //
    // Reuses the existing, already-tested isUnderLegalHold, which fails CLOSED
    // (a database hiccup reports "held" rather than waving the document
    // through).
    // ---------------------------------------------------------------------
    if (await isUnderLegalHold(tx, tenantId, "document", input.documentId)) {
      const hold = await activeHoldForItem(tx, tenantId, "document", input.documentId);
      const name = hold?.name ?? "(unknown)";
      const reason = hold?.reason ?? "(not recorded)";
      throw new LegalHoldError(legalHoldMessage({ name, reason }), name, reason);
    }

    const tdb = getTenantDb(tx, tenantId);
    const doc = await tdb.get<DocumentRow>(
      "SELECT * FROM documents WHERE id = ?",
      [input.documentId],
    );
    if (!doc) throw new TransitionValidationError(`document ${input.documentId} not found`);
    if (doc.current_version_id == null) throw new TransitionValidationError("document has no current version");

    const transition = await tdb.get<TransitionRow>(
      "SELECT * FROM transitions WHERE id = ?",
      [input.transitionId],
    );
    if (!transition) throw new TransitionValidationError(`transition ${input.transitionId} not found`);

    if (transition.from_stage_id !== doc.current_stage_id) {
      throw new TransitionConflictError(
        "Document state has changed, refresh and try again.",
      );
    }

    const fromStage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [transition.from_stage_id]);
    const toStage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [transition.to_stage_id]);
    if (!fromStage || !toStage) throw new TransitionValidationError("stage lookup failed");

    // CMS-115: a withdrawn document is locked from every further transition,
    // for everyone including tenant-admins — there is no re-open path.
    if (await isDocumentWithdrawn(tdb, doc)) {
      throw new TransitionForbiddenError("document is withdrawn and cannot be transitioned");
    }

    // Migration 048 — parallel multi-reviewer gate. When the CURRENT stage
    // asks for more than one approver, a single actor's "approve" is a
    // sub-decision, not a stage move: it is recorded, and only the last
    // outstanding mandatory reviewer's decision consolidates into a real
    // transition — which comes straight back through this same function with
    // every guard (fair balance, content gates, e-signature ↔ approval-code
    // binding, idempotent stage UPDATE) intact.
    if (!input.skipParallelDispatch && !input.emergencyBypass && isParallelStage(fromStage)) {
      return await handleParallelTransitionTx(tx, tenantId, userId, {
        doc,
        fromStage,
        toStage,
        transition,
        input,
        now,
      });
    }

    // Step 19: resolve effective role set (own + any active inbound delegations).
    // If the user can perform the transition with their OWN roles, we record
    // delegation_id = null. Otherwise we find the first borrowing delegation
    // whose roles, added to own, would authorize the transition and audit
    // against that delegation_id ("performed_via_delegation_id").
    const ownRoleIds = await getUserRoleIds(tdb, userId);
    let performedViaDelegationId: number | null = null;

    // Emergency bypass waives THIS check and only this check.
    let ok = input.emergencyBypass != null
      || await canTransition({ tdb, userRoleIds: ownRoleIds, fromStage, transition });
    if (!ok) {
      const eff = await resolveEffectiveRoles(tdb, userId, now);
      for (const borrowed of eff.borrowed) {
        const trial = [...ownRoleIds, ...borrowed.roleIds];
        if (await canTransition({ tdb, userRoleIds: trial, fromStage, transition })) {
          ok = true;
          performedViaDelegationId = borrowed.delegationId;
          break;
        }
      }
    }
    if (!ok) {
      throw new TransitionForbiddenError(
        `user ${userId} not authorized to perform transition ${transition.id}`,
      );
    }

    // F7 — routing conditions. ENFORCED here, not merely filtered out of the
    // available-transitions list: the list is a convenience for the UI, and a
    // caller who knows a transition id could otherwise post straight to it and
    // take a review path the workflow author decided this document must not
    // take. Emergency bypass does NOT waive this — bypass exists for "the only
    // holder of the required role is unavailable", which is an authorization
    // problem, not a licence to route a safety update down the editorial path.
    if (!(await evaluateConditions(tdb, transition.conditions_json, doc, {
      label: `transition:${transition.id}`,
    }))) {
      throw new TransitionForbiddenError(
        `transition ${transition.id} ("${transition.action_label}") does not apply to this document — ` +
          "its routing conditions are not satisfied",
      );
    }

    if (transition.require_comment === 1 && (!input.comment || !input.comment.trim())) {
      throw new TransitionValidationError("comment required for this transition");
    }

    // Required fields enforcement (on LEAVING fromStage)
    if (fromStage.required_fields_json) {
      const required: string[] = JSON.parse(fromStage.required_fields_json);
      const version = await tdb.get<DocumentVersionRow>(
        "SELECT * FROM document_versions WHERE id = ?",
        [doc.current_version_id],
      );
      const data = version ? (JSON.parse(version.data_json) as Record<string, unknown>) : {};
      const missing = required.filter((f) => {
        const v = data[f];
        // Step 26b: empty arrays count as missing for multi-select fields
        // (sku_picker, indication_picker, multi_select).
        if (Array.isArray(v)) return v.length === 0;
        return v == null || v === "";
      });
      if (missing.length > 0) {
        throw new TransitionValidationError(
          `required fields missing: ${missing.join(", ")}`,
        );
      }
    }

    // Content-gate checks count asset FAMILIES, not raw rows: "upload new
    // version" (routes/assets.ts handleNewVersion) legitimately adds more
    // rows under the same root_asset_id pre-lock, so COUNT(*) over-counts a
    // single versioned asset as several. COALESCE covers legacy rows from
    // before root_asset_id existed (same tolerance as assets.ts's own family
    // checks).
    const documentTypeLabel = doc.document_type_id
      ? (await tdb.get<{ type_label: string }>(
          "SELECT type_label FROM content_taxonomy WHERE id = ?",
          [doc.document_type_id],
        ))?.type_label ?? null
      : null;

    // Step 21: pre-transition content gates. Stages can require assets and/or
    // claims to exist on the document before they accept it. Fires BEFORE Fair
    // Balance — missing-content is the earlier gate, fair-balance is the later
    // semantic check on the claims that are actually linked. Both flags are
    // checked together so the dialog can describe everything that's wrong in
    // one pass.
    if (toStage.requires_assets_before_entry === 1 || toStage.requires_claims_before_entry === 1) {
      const missing_assets = toStage.requires_assets_before_entry === 1
        ? ((await tdb.get<{ n: number }>(
            "SELECT COUNT(DISTINCT COALESCE(root_asset_id, id)) AS n FROM assets WHERE document_id = ?",
            [doc.id],
          ))?.n ?? 0) === 0
        : false;
      const missing_claims = toStage.requires_claims_before_entry === 1
        ? ((await tdb.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM document_claims WHERE document_id = ?",
            [doc.id],
          ))?.n ?? 0) === 0
        : false;
      if (missing_assets || missing_claims) {
        throw new PreTransitionValidationError({
          missing_assets,
          missing_claims,
          destination_stage_name: toStage.name,
          document_number: doc.document_number,
          document_type_label: documentTypeLabel,
        });
      }
    }

    // CMS-79: Draft -> Review flow requirements. Leaving the lifecycle's
    // INITIAL stage (order_index = 0 — "Draft" in every lifecycle observed,
    // but this is deliberately generic so a future lifecycle needs no
    // per-stage configuration) always requires EXACTLY one asset and AT LEAST
    // one claim. This is independent of the admin-configurable
    // requires_assets_before_entry/requires_claims_before_entry flags above,
    // which remain available for separate, optional mid-pipeline gates.
    if (fromStage.order_index === 0) {
      const assetFamilyCount = (await tdb.get<{ n: number }>(
        "SELECT COUNT(DISTINCT COALESCE(root_asset_id, id)) AS n FROM assets WHERE document_id = ?",
        [doc.id],
      ))?.n ?? 0;
      // Zero OR more-than-one both fail: exactly one asset (regardless of how
      // many versions it has) is required.
      const missing_assets_draft = assetFamilyCount !== 1;
      // CMS-178: the claim requirement only applies to promotional documents —
      // non-promotional content (training modules, medical affairs summaries,
      // etc.) doesn't carry marketing claims to link, so it's never "missing" one.
      const missing_claims_draft = doc.content_type === "promotional" && (
        ((await tdb.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM document_claims WHERE document_id = ?",
          [doc.id],
        ))?.n ?? 0) === 0
      );
      if (missing_assets_draft || missing_claims_draft) {
        throw new PreTransitionValidationError({
          missing_assets: missing_assets_draft,
          missing_claims: missing_claims_draft,
          destination_stage_name: toStage.name,
          document_number: doc.document_number,
          document_type_label: documentTypeLabel,
        });
      }
    }

    // Per-person assignment (migration 064). Forward transitions hand the
    // document to a specific person at the target stage; send-backs clear the
    // assignee (back to the prior stage's normal rule).
    const isSendBack = transition.action_type === "send_back";
    let assignedUserId: number | null = null;
    let notificationUserIds: number[] = [];
    if (isSendBack) {
      assignedUserId = null; // explicit: backward transitions never carry an assignee
    } else {
      const candidates = await listTransitionCandidates(tdb, doc, toStage.owner_role_id);
      if (candidates.length > 0 && input.emergencyBypass == null) {
        const requested = input.assignedUserId ?? null;
        if (requested == null) throw new AssigneeRequiredError();
        // Valid iff (a) requested is a candidate, or (b) requested is the
        // currently-active delegate of a candidate.
        const direct = candidates.find((c) => c.id === requested);
        const viaDelegate = candidates.find((c) => c.delegation?.delegate_id === requested);
        if (!direct && !viaDelegate) {
          throw new InvalidAssigneeError(
            "assigned_user_id is not an eligible assignee for the target stage",
          );
        }
        // Delegates must themselves be active users.
        if (!direct && viaDelegate) {
          const d = await tdb.get<{ status: string }>(
            "SELECT status FROM users WHERE id = ?", [requested],
          );
          if (!d || d.status !== "active") {
            throw new InvalidAssigneeError("assigned delegate is not an active user");
          }
        }
        assignedUserId = requested;
        // Tasks remain single-owner, while the sender can notify several
        // approvers. Validate recipients here so this is never an arbitrary
        // tenant-wide email endpoint.
        const requestedNotificationIds = [...new Set(input.notificationUserIds ?? [requested])];
        if (requestedNotificationIds.length === 0) throw new AssigneeRequiredError();
        for (const recipientId of requestedNotificationIds) {
          const directRecipient = candidates.find((c) => c.id === recipientId);
          const delegateRecipient = candidates.find((c) => c.delegation?.delegate_id === recipientId);
          if (!directRecipient && !delegateRecipient) {
            throw new InvalidAssigneeError(
              "notification_user_ids contains a user who is not an eligible approver for the target stage",
            );
          }
          if (!directRecipient && delegateRecipient) {
            const delegate = await tdb.get<{ status: string }>(
              "SELECT status FROM users WHERE id = ?", [recipientId],
            );
            if (!delegate || delegate.status !== "active") {
              throw new InvalidAssigneeError("notification recipient delegate is not an active user");
            }
          }
        }
        notificationUserIds = requestedNotificationIds;
      }
      // No candidates (e.g. terminal Approved stage) → assignee stays NULL.
    }

    // CMS-289 MLR compliance gate: a forward move OUT of a stage that asks for
    // it needs every checklist item in the stage's review areas checked.
    // Send-backs are never gated, and emergency bypass does not waive it.
    if (fromStage.requires_mlr_checklist_complete === 1 && !isSendBack) {
      const open = await mlrGateUnchecked(tdb, doc.id, fromStage);
      if (open.length > 0) throw new TransitionValidationError(mlrGateMessage(open));
    }

    // Fair Balance (Step 13): when entering a medical_review stage, every
    // linked efficacy claim must have its paired safety claims also linked.
    // Throws FairBalanceViolationError on violation — rolls back the whole tx.
    // Runs BEFORE the stage UPDATE so a violation never produces partial state.
    if (toStage.is_medical_review === 1) {
      await validateFairBalance(tdb, doc.id);
    }

    // ISI/PI linkage (Roadmap #28): when entering a stage configured to
    // require it, the document must declare the label content it was written
    // against (a PI link or an ISI reference), and every efficacy claim on it
    // must be substantiated by a PI section. Throws IsiPiLinkageError — same
    // contract as Fair Balance above, same position before the stage UPDATE so
    // a violation never produces partial state.
    //
    // Scoped by its OWN stage flag rather than piggy-backing on
    // is_medical_review, and that flag defaults to 0: the gate is strictly
    // opt-in per stage, so no existing lifecycle changes behaviour.
    if (toStage.requires_isi_pi_link === 1) {
      await validateIsiPiLinkage(tdb, doc.id);
    }

    // Product registration (Roadmap #85): when entering a stage the tenant has
    // marked as distribution-eligible, the document's brand must be registered
    // in every market the document names. Throws ProductRegistrationError —
    // same contract as the two gates above, same position before the stage
    // UPDATE so a violation never produces partial state.
    //
    // Third instance of this hook-point pattern, not a third pattern: same
    // per-stage opt-in flag defaulting to 0, so no existing lifecycle in any
    // tenant changes behaviour until someone turns it on. See
    // services/compliance/productRegistration.ts for why "distribution" is
    // defined as entry into a flagged stage rather than as a download.
    if (toStage.requires_product_registration === 1) {
      await validateProductRegistration(tdb, doc.id, now);
    }

    // Idempotency: guarded UPDATE — a concurrent caller that already moved the
    // doc off `from_stage` produces `changes === 0`, which we treat as a 409.
    // Re-reading and comparing `to_stage` is NOT sufficient: a racing caller
    // moving to the SAME `to_stage` would falsely pass that check and trigger
    // duplicate eSig/approval-code/audit rows.
    // CMS-79: assets_locked flips to 1 the moment the document leaves the
    // initial (order_index = 0) stage for the first time, and the CASE keeps
    // it there forever — a later send-back to Draft does not clear it.
    const leavingInitialStage = fromStage.order_index === 0 ? 1 : 0;
    // SLA breach notification guards are per stage-visit, not per document: the
    // SLA clock itself is derived from "most recent transition into the current
    // stage" (see documents.ts/my-tasks.ts), so it already resets cleanly on
    // every transition including a send-back. Without resetting these two
    // columns here as well, a document that breached once, anywhere, in its
    // entire history would never trigger sla_breached again -- found while
    // tracing what happens to SLA notifications across a send-back.
    const upd = await tdb.run(
      `UPDATE documents
          SET current_stage_id = ?, assigned_user_id = ?,
              updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
              assets_locked = CASE WHEN ? = 1 THEN 1 ELSE assets_locked END,
              last_sla_breach_notified_at = NULL,
              last_sla_manager_escalated_at = NULL
        WHERE id = ? AND current_stage_id = ?`,
      [transition.to_stage_id, assignedUserId, leavingInitialStage, doc.id, transition.from_stage_id],
    );
    if (upd.changes !== 1) {
      throw new TransitionConflictError("Document state has changed, refresh and try again.");
    }

    // 3. eSignature capture — required when EITHER the transition demands it
    //    (transition.require_esignature) OR the destination stage demands it
    //    (stages.requires_esignature). Both flags are enforced consistently:
    //    a stage-level requirement means every entry into that stage signs,
    //    regardless of how each individual transition is configured.
    const esignatureRequired =
      transition.require_esignature === 1 || toStage.requires_esignature === 1;
    let esignatureId: number | null = null;
    if (esignatureRequired) {
      if (input.preCapturedEsignatureId != null) {
        // Parallel-review consolidation: the deciding reviewer already signed
        // (and hash-chained) earlier in THIS transaction. Re-verify the binding
        // rather than trusting the id, so the approval-code guard below is
        // backed by a signature that provably belongs to this document, this
        // version and this signer.
        esignatureId = await assertBoundEsignature(
          tdb,
          input.preCapturedEsignatureId,
          doc.id,
          doc.current_version_id,
          userId,
        );
      } else {
        esignatureId = await captureEsignature(tx, tdb, {
          tenantId,
          userId,
          doc,
          toStage,
          signing: input.signing,
          isSendBack,
          actionTypeLabel: transition.action_type,
          now,
        });
      }
    }

    // Fix 5: leaving the approval stage invalidates any codes issued there —
    // mark this document's active codes superseded (append-only friendly:
    // status/superseded_at is the only permitted approval_codes update).
    if (fromStage.issues_approval_code === 1 && toStage.issues_approval_code !== 1) {
      await tdb.run(
        "UPDATE approval_codes SET status = 'superseded', superseded_at = ? WHERE document_id = ? AND status = 'active'",
        [now.toISOString(), doc.id],
      );
    }

    // 4. Approval code on entry to toStage (issues_approval_code = 1).
    //    HARD GUARD: an approval code may only ever be issued on a transition
    //    that also captured an e-signature (21 CFR Part 11 binding). If the
    //    workflow is misconfigured (code-issuing stage reachable without an
    //    esig requirement), fail the transition rather than mint an unbound code.
    //    Lifecycle-save validation in routes/admin/lifecycles.ts prevents this
    //    configuration from being created; this is defense-in-depth for legacy data.
    let approvalCodeId: number | null = null;
    let approvalCode: string | null = null;
    if (toStage.issues_approval_code === 1) {
      if (!esignatureRequired || esignatureId == null) {
        throw new TransitionValidationError(
          `stage "${toStage.name}" issues an approval code but this transition does not capture an e-signature — ` +
            `enable requires_esignature on the stage (or require_esignature on the transition) in the workflow editor`,
        );
      } 
      const defaultTpl = await tdb.get<{ id: number }>(
        "SELECT id FROM approval_code_templates WHERE object_type_id = ? AND is_default = 1 LIMIT 1",
        [doc.object_type_id],
      );
      if (!defaultTpl) {
        throw new TransitionValidationError(
          `object_type ${doc.object_type_id} has no default approval_code_template — cannot issue code on entry to "${toStage.name}"`,
        );
      }

      const version = await tdb.get<DocumentVersionRow>(
        "SELECT * FROM document_versions WHERE id = ?",
        [doc.current_version_id],
      );
      const data = version ? (JSON.parse(version.data_json) as Record<string, unknown>) : {};

      // Build the codegen context from denormalized + joined picker data.
      const brand = doc.brand_id
        ? await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id])
        : null;
      const molecule = doc.molecule_id
        ? await tdb.get<{ inn_name: string }>("SELECT inn_name FROM molecules WHERE id = ?", [doc.molecule_id])
        : null;

      // Expiry must be computed BEFORE the approval code insert so the same
      // auto-computed date (approved_at + 252 working days ≈ 1 year) is
      // attached to both the document and the approval-code / watermark.
      const { expiresAt, calendarId } = await calculateExpiry(tdb, doc.id, now);
      const expiresAtIso = expiresAt.toISOString();

      const result = await generateAndPersistCode(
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
          expiryDate: expiresAtIso,
        },
      );
      approvalCodeId = result.approvalCodeId;
      approvalCode = result.code;

      // Regulated versioning: approval promotes the CURRENT version row to the
      // next MAJOR STEADY-STATE (0.3 -> 1.0, 1.2 -> 2.0) in the SAME tx as the
      // approval code. The row id is untouched, so the approval code and
      // e-signature stay bound to exactly this version.
      const curVer = await tdb.get<Pick<DocumentVersionRow, "id" | "major_version" | "version_status">>(
        "SELECT id, major_version, version_status FROM document_versions WHERE id = ?",
        [doc.current_version_id],
      );
      if (curVer && curVer.version_status !== "steady_state") {
        await tdb.run(
          `UPDATE document_versions
              SET major_version = ?, minor_version = 0, version_status = 'steady_state'
            WHERE id = ?`,
          [(curVer.major_version ?? 0) + 1, curVer.id],
        );
      }

      // 4b. Attach approved_at / expires_at on the document (same ISO as the
      // approval code). Re-approval clears prior expiry notification markers.
      await tdb.run(
        `UPDATE documents
            SET approved_at = ?,
                expires_at = ?,
                expiry_calendar_id = ?,
                expiry_notified_days = '[]',
                is_expired = 0
          WHERE id = ?`,
        [now.toISOString(), expiresAtIso, calendarId, doc.id],
      );
    }

    // 5. re_review_schedule row
    if (toStage.triggers_re_review === 1) {
      const dueDate = new Date(now);
      dueDate.setMonth(dueDate.getMonth() + (toStage.re_review_months || 24));
      await tdb.run(
        "INSERT INTO re_review_schedule (document_id, document_version_id, due_date, status) VALUES (?, ?, ?, 'pending')",
        [doc.id, doc.current_version_id, dueDate.toISOString().slice(0, 10)],
      );
    }

    // 5b. Approved Email (migration 182): when this document is the MLR review of an email template,
    //     the template follows the document — approval binds the frozen email, a return reopens it for
    //     its creator, a rejection or withdrawal closes it. A document with no email template linked
    //     costs one indexed lookup and nothing else. Throws (rolling the transition back) when the email
    //     cannot be approved as it stands.
    await syncCrmEmailOnDocumentTransition(tx, tenantId, userId, {
      documentId: doc.id,
      documentVersionId: doc.current_version_id,
      fromStage,
      toStage,
      actionType: transition.action_type,
      comment: input.comment ?? null,
      now,
    });

    // 6. Audit row (Step 19: + performed_via_delegation_id)
    //    Migration 049: an emergency bypass stamps its marker columns AND
    //    writes the reason into `comment`, which is inside the hash-chained
    //    payload — so the justification is tamper-evident even though the
    //    marker columns themselves are not part of the chain.
    const bypassComment = input.emergencyBypass
      ? `EMERGENCY BYPASS: ${input.emergencyBypass.reason}`
      : (input.comment ?? null);
    // F14 — stamped at INSERT, not read back later. document_transitions is
    // append-only by trigger (the only UPDATE it permits is the hash-chain
    // write), so a flag written here records what was true AT THE MOMENT OF
    // THIS APPROVAL and cannot be revised afterwards by editing the document.
    const contentWasAiGenerated = await isDocumentAiGenerated(tdb, doc.id);
    const auditInsert = await tdb.run(
      `INSERT INTO document_transitions
         (document_id, document_version_id, transition_id, from_stage_id, to_stage_id,
          performed_by, comment, esignature_id, approval_code_id, performed_at,
          performed_via_delegation_id, assigned_user_id,
          is_emergency_bypass, bypass_reason, bypass_authorized_by,
          content_was_ai_generated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        doc.id, doc.current_version_id, transition.id,
        transition.from_stage_id, transition.to_stage_id,
        userId, bypassComment, esignatureId, approvalCodeId,
        now.toISOString(),
        performedViaDelegationId, assignedUserId,
        input.emergencyBypass != null,
        input.emergencyBypass?.reason ?? null,
        input.emergencyBypass?.authorizedBy ?? null,
        contentWasAiGenerated,
      ],
    );
    // Fix 5: hash-chain the transition audit row (same transaction).
    await chainRow(tx, "document_transitions", Number(auditInsert.lastInsertRowid));

    const prevAssignee = doc.assigned_user_id
      ? await tdb.get<{ name: string; email: string }>("SELECT name, email FROM users WHERE id = ?", [doc.assigned_user_id])
      : undefined;
    const nextAssignee = assignedUserId
      ? await tdb.get<{ name: string; email: string }>("SELECT name, email FROM users WHERE id = ?", [assignedUserId])
      : undefined;
    const prevAssigneeLabel = prevAssignee ? (prevAssignee.name || prevAssignee.email) : null;
    const nextAssigneeLabel = nextAssignee ? (nextAssignee.name || nextAssignee.email) : null;
    const beforeSnap = {
      document_id: doc.id,
      document_number: doc.document_number,
      title: doc.title,
      stage_id: fromStage.id,
      stage: fromStage.name,
      stage_slug: fromStage.slug,
      assignee_id: doc.assigned_user_id,
      assignee: prevAssigneeLabel,
      version_id: doc.current_version_id,
    };
    const afterSnap = {
      document_id: doc.id,
      document_number: doc.document_number,
      title: doc.title,
      stage_id: toStage.id,
      stage: toStage.name,
      stage_slug: toStage.slug,
      assignee_id: assignedUserId,
      assignee: nextAssigneeLabel,
      version_id: doc.current_version_id,
      action_type: transition.action_type,
      action_label: transition.action_label,
      comment: input.comment ?? null,
      esignature_id: esignatureId,
      approval_code: approvalCode,
      performed_via_delegation_id: performedViaDelegationId,
      document_transition_id: Number(auditInsert.lastInsertRowid),
    };
    const { changedFields, fieldChanges } = fieldChangesFrom(
      { stage: fromStage.name, stage_id: fromStage.id, assignee: prevAssigneeLabel },
      { stage: toStage.name, stage_id: toStage.id, assignee: nextAssigneeLabel },
    );
    await writeAudit(tx, {
      actorId: userId,
      actorType: "user",
      action: `document.workflow.${String(transition.action_type || "transition").replace(/[^a-z0-9_]/gi, "_")}`,
      tenantId,
      module: "workflow",
      entityType: "document",
      entityId: String(doc.id),
      entityLabel: doc.document_number ? `${doc.document_number} — ${doc.title}` : doc.title,
      targetType: "document",
      targetId: doc.id,
      before: beforeSnap,
      after: afterSnap,
      changedFields,
      fieldChanges,
      reason: input.comment?.trim() || transition.action_label || null,
      source: "ui",
      result: "success",
      ipAddress: input.ipAddress ?? input.signing?.ipAddress ?? null,
      userAgent: input.userAgent ?? input.signing?.userAgent ?? null,
      httpMethod: "POST",
      httpPath: `/api/documents/${doc.id}/transition`,
    });

    return {
      documentTransitionId: Number(auditInsert.lastInsertRowid),
      toStageId: transition.to_stage_id,
      esignatureId,
      approvalCodeId,
      approvalCode,
      notificationUserIds,
    };
  }
}

// ---------------------------------------------------------------------------
// Parallel multi-reviewer approval (migration 048)
//
// Invariants this function is responsible for:
//   * No recorded decision is ever deleted. Re-entry after a rejection opens a
//     NEW round; every prior round's rows stay queryable as history.
//   * Every reviewer's approval is backed by its own real e-signature when the
//     stage/transition demands one — captured through the same
//     validate → insert → chainRow path used everywhere else.
//   * The actual stage move (and therefore any approval-code issuance) goes
//     back through performTransitionTx. There is NO second "advance and maybe
//     mint a code" implementation, so the approval-code ↔ e-signature guard
//     cannot be bypassed or drift out of sync.
// ---------------------------------------------------------------------------

interface ParallelTransitionArgs {
  doc: DocumentRow;
  fromStage: StageRow;
  toStage: StageRow;
  transition: TransitionRow;
  input: PerformTransitionInput;
  now: Date;
}

async function handleParallelTransitionTx(
  tx: Db,
  tenantId: number,
  userId: number,
  args: ParallelTransitionArgs,
): Promise<PerformTransitionResult> {
  const { doc, fromStage, toStage, transition, input, now } = args;
  const tdb = getTenantDb(tx, tenantId);

  // 1. Resolve the mandatory reviewer set. Fail CLOSED on a misconfigured
  //    stage: silently treating "3 approvers required" as single-actor would
  //    let one person mint an approval code the workflow says needs three.
  const requiredRoleIds = await getMandatoryReviewerRoleIds(tdb, fromStage.id);
  if (requiredRoleIds.length < 2) {
    throw new TransitionValidationError(
      `stage "${fromStage.name}" requires ${fromStage.parallel_approvers_required} parallel approvers but ` +
        `${requiredRoleIds.length} role(s) are designated as mandatory parallel reviewers — ` +
        `grant the "parallel_reviewer" action to each required role on this stage in the workflow editor`,
    );
  }

  // 2. Open (or reuse) the current round. A fully-decided round means the
  //    document was consolidated out of this stage and has since come back,
  //    so the next decision belongs to a fresh round — the old rows stay.
  let round = await getCurrentRound(tdb, doc.id, fromStage.id);
  let assignments = await getAssignmentsForRound(tdb, doc.id, fromStage.id, round);
  const roundClosed = assignments.length > 0 && assignments.every((a) => a.status !== "pending");
  if (assignments.length === 0 || roundClosed) {
    round += 1;
    await createAssignmentsForRound(tdb, doc.id, fromStage, requiredRoleIds, round, now);
    assignments = await getAssignmentsForRound(tdb, doc.id, fromStage.id, round);
  }

  // 3. Find THIS reviewer's slot. Delegation-borrowed roles count, matching
  //    how every other authorization path in the engine treats them.
  const eff = await resolveEffectiveRoles(tdb, userId, now);
  const roleSet = new Set(eff.effectiveRoleIds);
  const mine = assignments.filter((a) => roleSet.has(a.reviewer_role_id));
  if (mine.length === 0) {
    throw new TransitionForbiddenError(
      `you do not hold a review assignment at stage "${fromStage.name}"`,
    );
  }
  const myAssignment = mine.find((a) => a.status === "pending");
  if (!myAssignment) {
    throw new TransitionValidationError("you have already submitted your review for this stage");
  }

  const isSendBack = transition.action_type === "send_back";
  const decisionStatus: "approved" | "rejected" = isSendBack ? "rejected" : "approved";

  if (transition.require_comment === 1 && (!input.comment || !input.comment.trim())) {
    throw new TransitionValidationError("comment required for this transition");
  }

  // 4. Capture a REAL e-signature for this reviewer when the stage/transition
  //    demands one. Same helper, same rules, same hash chain.
  const esignatureRequired =
    transition.require_esignature === 1 || toStage.requires_esignature === 1;
  let esignatureId: number | null = null;
  if (esignatureRequired) {
    esignatureId = await captureEsignature(tx, tdb, {
      tenantId,
      userId,
      doc,
      toStage,
      signing: input.signing,
      isSendBack,
      actionTypeLabel: transition.action_type,
      now,
    });
  }

  // 5. Record the decision on the assignment row (the row itself is never
  //    deleted, and this is its one-and-only pending → decided write).
  const updated = await tdb.run(
    `UPDATE parallel_review_assignments
        SET status = ?, decision_at = ?, decision_by = ?, decision_comment = ?,
            decision_transition_id = ?, esignature_id = ?, reviewer_user_id = ?
      WHERE id = ? AND status = 'pending'`,
    [
      decisionStatus, now.toISOString(), userId, input.comment?.trim() || null,
      transition.id, esignatureId, userId, myAssignment.id,
    ],
  );
  if (updated.changes !== 1) {
    throw new TransitionConflictError("Document state has changed, refresh and try again.");
  }

  // 6. Sub-decision row in the hash-chained audit trail. from_stage_id ==
  //    to_stage_id on purpose: this is a signed decision, not a stage move.
  //    `parallel_assignment_id` marks it so every "when did the document enter
  //    its current stage?" query skips it and the SLA clock is not reset.
  // F14 — a parallel reviewer's signed sub-decision is an approval act too, so
  // it carries the same AI-provenance stamp the consolidating transition will.
  const subContentWasAiGenerated = await isDocumentAiGenerated(tdb, doc.id);
  const subInsert = await tdb.run(
    `INSERT INTO document_transitions
       (document_id, document_version_id, transition_id, from_stage_id, to_stage_id,
        performed_by, comment, esignature_id, approval_code_id, performed_at,
        performed_via_delegation_id, assigned_user_id, parallel_assignment_id,
        content_was_ai_generated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?)`,
    [
      doc.id, doc.current_version_id, transition.id,
      fromStage.id, fromStage.id,
      userId, input.comment?.trim() ?? null, esignatureId,
      now.toISOString(), myAssignment.id,
      subContentWasAiGenerated,
    ],
  );
  const subDecisionId = Number(subInsert.lastInsertRowid);
  await chainRow(tx, "document_transitions", subDecisionId);

  const roleRow = await tdb.get<{ name: string }>("SELECT name FROM roles WHERE id = ?", [
    myAssignment.reviewer_role_id,
  ]);
  await writeAudit(tx, {
    actorId: userId,
    actorType: "user",
    action: "document.workflow.parallel_review_decision",
    tenantId,
    module: "workflow",
    entityType: "document",
    entityId: String(doc.id),
    entityLabel: doc.document_number ? `${doc.document_number} — ${doc.title}` : doc.title,
    targetType: "document",
    targetId: doc.id,
    before: { assignment_id: myAssignment.id, status: "pending" },
    after: {
      assignment_id: myAssignment.id,
      status: decisionStatus,
      stage: fromStage.name,
      round,
      reviewer_role: roleRow?.name ?? null,
      esignature_id: esignatureId,
    },
    reason: input.comment?.trim() || transition.action_label || null,
    source: "ui",
    result: "success",
    ipAddress: input.ipAddress ?? input.signing?.ipAddress ?? null,
    userAgent: input.userAgent ?? input.signing?.userAgent ?? null,
  });

  // 7. Still waiting on someone? Record-only outcome, document does not move.
  const after = await getAssignmentsForRound(tdb, doc.id, fromStage.id, round);
  const mandatory = after.filter((a) => a.is_mandatory);
  const decidedCount = mandatory.filter((a) => a.status !== "pending").length;
  const pendingCount = mandatory.length - decidedCount;

  if (!allMandatoryDecided(after)) {
    return {
      documentTransitionId: subDecisionId,
      toStageId: fromStage.id, // unchanged — the document did not move
      esignatureId,
      approvalCodeId: null,
      approvalCode: null,
      parallel: {
        status: "partial",
        message: `Your review has been recorded. Waiting for ${pendingCount} more reviewer(s).`,
        round,
        decided_count: decidedCount,
        pending_count: pendingCount,
        assignment_id: myAssignment.id,
      },
      notificationUserIds: [], // no notifications yet — the document did not move
    };
  }

  // 8. Everyone has decided — consolidate through the REAL engine.
  const rejection = firstRejection(after);
  if (rejection) {
    // The send-back is attributed to the reviewer who actually rejected, and
    // replays the exact transition they chose, carrying their reject-intent
    // signature. Attributing it to whoever happened to decide last would
    // record a "send back" against someone who approved.
    if (rejection.decision_by == null || rejection.decision_transition_id == null) {
      throw new TransitionValidationError("rejected parallel review is missing its decision record");
    }
    const moved = await performTransitionTx(
      tx,
      tenantId,
      rejection.decision_by,
      {
        documentId: doc.id,
        transitionId: rejection.decision_transition_id,
        comment: rejection.decision_comment ?? undefined,
        assignedUserId: null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        preCapturedEsignatureId: rejection.esignature_id,
        skipParallelDispatch: true,
      },
      now,
    );
    return {
      ...moved,
      parallel: {
        status: "sent_back",
        message: "All reviewers have decided. At least one rejected — the document has been sent back.",
        round,
        decided_count: decidedCount,
        pending_count: 0,
        assignment_id: myAssignment.id,
      },
    };
  }

  const moved = await performTransitionTx(
    tx,
    tenantId,
    userId,
    {
      ...input,
      preCapturedEsignatureId: esignatureId,
      skipParallelDispatch: true,
    },
    now,
  );
  return {
    ...moved,
    parallel: {
      status: "advanced",
      message: "All reviewers approved — the document has advanced.",
      round,
      decided_count: decidedCount,
      pending_count: 0,
      assignment_id: myAssignment.id,
    },
  };
}

// ---------------------------------------------------------------------------
// Restart Approval Workflow (Step 17) — the transactional core, extracted from
// POST /documents/:id/restart so the amendment path (migration 049) can call
// the REAL implementation instead of growing a near-identical copy of it.
//
// The route keeps its own eligibility checks (approved, 90-day window,
// initiator-or-brand-manager, reason length) and its notifications; this
// function is only the atomic "create the child document and carry its content
// across" part that both callers need to be identical.
// ---------------------------------------------------------------------------

export interface RestartWorkflowResult {
  childId: number;
  newNumber: string;
  versionId: number;
  childVersionNumber: number;
}

export function restartApprovalWorkflow(
  rawDb: Db,
  tenantId: number,
  userId: number,
  doc: DocumentRow,
  firstStageId: number,
  reason: string,
): Promise<RestartWorkflowResult> {
  return withTransaction((tx) => restartApprovalWorkflowTx(tx, tenantId, userId, doc, firstStageId, reason));
}

export async function restartApprovalWorkflowTx(
  tx: Db,
  tenantId: number,
  userId: number,
  doc: DocumentRow,
  firstStageId: number,
  reason: string,
): Promise<RestartWorkflowResult> {
  // withTransaction yields a raw Db — wrap so tenant_id is injected on INSERT
  // (documents, assets, document_versions, …) and SELECTs stay tenant-scoped.
  const tdb = getTenantDb(tx, tenantId);
  const id = doc.id;

  // Find the root ancestor by walking up the parent chain (same BFS as /versions)
  let rootId = id;
  let cursorId: number | null = doc.parent_document_id;
  while (cursorId != null) {
    const anc: { id: number; parent_document_id: number | null } | undefined = await tdb.get(
      "SELECT id, parent_document_id FROM documents WHERE id = ?",
      [cursorId],
    );
    if (!anc) break;
    rootId = anc.id;
    cursorId = anc.parent_document_id;
  }

  // Collect all family members via BFS from root to compute MAX(version_number)
  let maxVersion = doc.version_number;
  const visited = new Set<number>([rootId]);
  const q: number[] = [rootId];
  while (q.length > 0) {
    const cur = q.shift()!;
    const row = await tdb.get<{ version_number: number }>(
      "SELECT version_number FROM documents WHERE id = ?", [cur],
    );
    if (row && row.version_number > maxVersion) maxVersion = row.version_number;
    const children = await tdb.all<{ id: number }>(
      "SELECT id FROM documents WHERE parent_document_id = ?", [cur],
    );
    for (const c of children) {
      if (!visited.has(c.id)) { visited.add(c.id); q.push(c.id); }
    }
  }
  const childVersionNumber = maxVersion + 1;

  // Generate a new document number (uses the shared sequence counter)
  const otRow = await tdb.get<{ id_prefix: string; sequence_counter: number }>(
    `UPDATE object_types
        SET sequence_counter = sequence_counter + 1
      WHERE id = ?
      RETURNING id_prefix, sequence_counter`,
    [doc.object_type_id],
  );
  if (!otRow) throw new Error("object_type not found");
  const newNumber = `${otRow.id_prefix}-${new Date().getFullYear()}-${String(otRow.sequence_counter).padStart(4, "0")}`;

  const ins = await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id,
        created_by, brand_id, molecule_id, therapy_area_id, target_country, sku_id,
        countries_json, therapy_areas_json, languages_json, start_date,
        document_type_id, content_type, division_id,
        parent_document_id, version_number, restart_reason, product_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      doc.object_type_id, doc.lifecycle_id, newNumber, doc.title, firstStageId,
      doc.created_by, doc.brand_id, doc.molecule_id, doc.therapy_area_id, doc.target_country, doc.sku_id,
      doc.countries_json, doc.therapy_areas_json, doc.languages_json, doc.start_date,
      doc.document_type_id, doc.content_type, doc.division_id,
      id, childVersionNumber, reason, doc.product_id ?? null,
    ],
  );
  const childId = Number(ins.lastInsertRowid);

  // Copy current version's data_json to a new version_1 on the child
  const parentVersion = await tdb.get<{ data_json: string }>(
    "SELECT data_json FROM document_versions WHERE id = ?",
    [doc.current_version_id],
  );
  const dataJson = parentVersion?.data_json ?? "{}";
  const vIns = await tdb.run(
    "INSERT INTO document_versions (document_id, version_number, data_json, created_by) VALUES (?, 1, ?, ?)",
    [childId, dataJson, userId],
  );
  const versionId = Number(vIns.lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, childId]);

  // Copy method-of-delivery links to the child (best-effort, not critical).
  // NOTE: do NOT include tenant_id in the INSERT column list — the tenantDb
  // wrapper auto-injects it.  Use a plain SELECT of just method_id.
  const parentMethods = await tdb.all<{ method_id: number }>(
    "SELECT method_id FROM document_methods_of_delivery WHERE document_id = ?",
    [id],
  );
  for (const m of parentMethods) {
    await tdb.run(
      `INSERT INTO document_methods_of_delivery (document_id, method_id)
       VALUES (?, ?) ON CONFLICT (document_id, method_id) DO NOTHING`,
      [childId, m.method_id],
    );
  }

  // Copy assets from parent to child — reference semantics (same file path,
  // new asset row at version 1, unlocked, watermark cleared).
  // Only the latest version of each family is carried forward.
  const parentAssets = await tdb.all<{
    id: number; file_name: string; mime_type: string; file_path: string;
    file_size: number; uploaded_by: number | null;
  }>(
    `SELECT id, file_name, mime_type, file_path, file_size, uploaded_by
       FROM assets a
      WHERE document_id = ?
        AND asset_version = (
          SELECT MAX(v.asset_version) FROM assets v WHERE v.root_asset_id = a.root_asset_id
        )`,
    [id],
  );
  const copiedAssetIdMap = new Map<number, number>(); // parent asset id -> child asset id
  for (const a of parentAssets) {
    const aIns = await tdb.run(
      `INSERT INTO assets
         (document_id, document_version_id, file_name, mime_type, file_path,
          file_size, asset_version, is_locked, watermarked_file_path,
          watermark_error, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?)`,
      [childId, versionId, a.file_name, a.mime_type, a.file_path,
       a.file_size, a.uploaded_by],
    );
    const newAssetId = Number(aIns.lastInsertRowid);
    // v1 of a family: root_asset_id == its own id
    await tdb.run("UPDATE assets SET root_asset_id = ? WHERE id = ?", [newAssetId, newAssetId]);
    copiedAssetIdMap.set(a.id, newAssetId);
  }

  // Copy fingerprints for the newly cloned assets (enables duplicate detection on upload)
  for (const [parentAssetId, childAssetId] of copiedAssetIdMap) {
    const fp = await tdb.get<{
      content_hash: string; file_name: string; file_size: number;
      mime_type: string; perceptual_hash: string | null;
    }>(
      "SELECT content_hash, file_name, file_size, mime_type, perceptual_hash FROM asset_fingerprints WHERE asset_id = ?",
      [parentAssetId],
    );
    if (fp) {
      await tdb.run(
        `INSERT INTO asset_fingerprints
           (asset_id, content_hash, file_name, file_size, mime_type, perceptual_hash)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        [childAssetId, fp.content_hash, fp.file_name, fp.file_size, fp.mime_type, fp.perceptual_hash],
      );
    }
  }

  return { childId, newNumber, versionId, childVersionNumber };
}

// ---------------------------------------------------------------------------
// Available transitions for a user — used by both the GET endpoint and the UI
// ---------------------------------------------------------------------------

export interface AvailableTransition {
  transition: TransitionRow;
  toStageName: string;
  esignatureRequired: boolean;
  commentRequired: boolean;
  esignatureMeaningOptions: { meaning: string; label: string; statementText: string }[];
  intentLabels: Record<"approve" | "reject" | "acknowledge", string>;
}

/**
 * F7 — which of an object type's active lifecycles apply to a document with
 * these attributes, per `lifecycles.applies_to_conditions_json`.
 *
 * Shared by the document-creation picker (so a user is only offered routes that
 * apply) and by createDocument itself (so an explicitly-chosen lifecycle id is
 * re-checked server-side rather than trusted).
 *
 * A lifecycle with no conditions applies to everything, which is why this does
 * not narrow anything on a tenant that has never configured a condition.
 */
export async function listApplicableLifecycles(
  tdb: TenantDb,
  objectTypeId: number,
  candidate: EvaluableDocument,
): Promise<{ id: number; name: string; version: number }[]> {
  const rows = await tdb.all<{
    id: number; name: string; version: number; applies_to_conditions_json: string | null;
  }>(
    `SELECT id, name, version, applies_to_conditions_json
       FROM lifecycles
      WHERE object_type_id = ? AND is_active = 1
      ORDER BY version ASC`,
    [objectTypeId],
  );
  const out: { id: number; name: string; version: number }[] = [];
  for (const lc of rows) {
    if (!(await evaluateConditions(tdb, lc.applies_to_conditions_json, candidate, {
      label: `lifecycle:${lc.id}`,
    }))) continue;
    out.push({ id: lc.id, name: lc.name, version: lc.version });
  }
  return out;
}

/**
 * Why a transition is or is not offered — the admin/debug view behind the
 * document detail page's action list. Returns one row per outgoing transition
 * with its condition trace, so "why can't I send this for legal review?" has an
 * answer that does not require reading the database.
 */
export async function explainTransitionConditions(
  tdb: TenantDb,
  documentId: number,
): Promise<{
  transition_id: number;
  action_label: string;
  to_stage_id: number;
  passed: boolean;
  trace: { field: string; operator: string; expected: unknown; actual: unknown; passed: boolean; note?: string }[];
}[]> {
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) return [];
  const transitions = await tdb.all<TransitionRow>(
    "SELECT * FROM transitions WHERE from_stage_id = ?", [doc.current_stage_id],
  );
  const out = [];
  for (const t of transitions) {
    const result = await evaluateConditionsDetailed(tdb, t.conditions_json, doc, {
      label: `transition:${t.id}`,
    });
    out.push({
      transition_id: t.id,
      action_label: t.action_label,
      to_stage_id: t.to_stage_id,
      passed: result.passed,
      trace: result.trace,
    });
  }
  return out;
}

export async function listAvailableTransitions(
  tdb: TenantDb,
  userId: number,
  documentId: number,
): Promise<AvailableTransition[]> {
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) return [];
  const fromStage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!fromStage) return [];

  // Step 19: union own + borrowed (delegation) roles so a delegate sees the
  // transitions they're entitled to take on behalf of the delegator. The
  // performTransition path independently records performed_via_delegation_id
  // when a borrowed role (not the user's own) satisfies the required_role_id.
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const transitions = await tdb.all<TransitionRow>(
    "SELECT * FROM transitions WHERE from_stage_id = ?",
    [fromStage.id],
  );

  const intentLabels = await getIntentLabels(tdb);
  const out: AvailableTransition[] = [];
  for (const t of transitions) {
    if (!(await canTransition({ tdb, userRoleIds, fromStage, transition: t }))) continue;
    // F7 — the same routing conditions performTransition enforces. Filtering
    // here keeps the UI honest; the enforcement that matters is server-side in
    // performTransitionTx.
    if (!(await evaluateConditions(tdb, t.conditions_json, doc, { label: `transition:${t.id}` }))) {
      continue;
    }
    const toStage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [t.to_stage_id]);
    if (!toStage) continue;
    // Mirror performTransition: stage-level requires_esignature is enforced
    // the same as transition-level require_esignature.
    const needsEsig = t.require_esignature === 1 || toStage.requires_esignature === 1;
    out.push({
      transition: t,
      toStageName: toStage.name,
      esignatureRequired: needsEsig,
      commentRequired: t.require_comment === 1,
      esignatureMeaningOptions: needsEsig ? await meaningOptionsForStageDb(tdb, toStage) : [],
      intentLabels,
    });
  }
  return out;
}
