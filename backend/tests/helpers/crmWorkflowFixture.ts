import type { TenantDb } from "../../src/db/pg/tenantDb.js";

export interface CrmReviewWorkflow {
  objectTypeId: number;
  lifecycleId: number;
  /** Owner of the MLR Review stage: its holders approve or send back. */
  roleId: number;
  draftStageId: number;
  /** The Medical review stage: where a submission lands (P1-1: Medical → Legal → Regulatory, each its own stage). */
  reviewStageId: number;
  /** The Regulatory review stage: the last before approval. */
  finalReviewStageId: number;
  approvedStageId: number;
  /** Draft → Medical review (the creator's "Submit"). */
  submitTransitionId: number;
  /** Medical → Legal and Legal → Regulatory (each by a different person). */
  medicalToLegalTransitionId: number;
  legalToRegulatoryTransitionId: number;
  /** Regulatory → Approved (e-signed; issues the approval code). */
  approveTransitionId: number;
  /** Medical → Draft (send back to the creator). */
  sendBackTransitionId: number;
  /** The fixture's own Medical and Legal reviewers (holders of the review role), so the approver can be a third person. */
  medicalReviewerId: number;
  legalReviewerId: number;
}

/**
 * Migration 182: CRM email templates are MLR-reviewed by the DOCUMENT workflow of their review content type
 * (services/crmEmailDocument.ts). Tests that need "a submission that can be reviewed" call this: it creates
 * (once per tenant) the Promotional Material content type with an active three-stage workflow —
 *
 *   Draft (order 0) → MLR Review (owned by `roleId`) → Approved (issues the approval code, e-signed)
 *
 * with a send-back from MLR Review to Draft, and the default approval-code template the approval stage needs.
 * `holders` are given the review role. Every role may take "Submit" from Draft.
 *
 * The name is kept from the retired CRM Email workflow fixture so every caller keeps working.
 */
export async function ensureSimpleCrmWorkflow(
  tdb: TenantDb,
  opts: { roleId?: number; holders?: number[] } = {},
): Promise<CrmReviewWorkflow> {
  // Its own content type, mapped to the tenant's "Email" document type — the resolver's second rule — so a test
  // tenant that already has Promotional Material with workflows of its own is not disturbed.
  let ot = await tdb.get<{ id: number }>("SELECT id FROM object_types WHERE slug = 'approved-email-test' LIMIT 1");
  if (!ot) {
    ot = await tdb.get<{ id: number }>(
      "INSERT INTO object_types (name, slug, id_prefix) VALUES ('Approved Email (test)', 'approved-email-test', 'AE') RETURNING id",
    );
  }
  const objectTypeId = Number(ot!.id);
  let emailType = await tdb.get<{ id: number }>("SELECT id FROM content_taxonomy WHERE type_code = 'email' LIMIT 1");
  if (!emailType) {
    emailType = await tdb.get<{ id: number }>(
      "INSERT INTO content_taxonomy (type_code, type_label, display_order) VALUES ('email', 'Email', 7) RETURNING id",
    );
  }
  const mapped = await tdb.get<{ id: number }>(
    "SELECT id FROM object_type_document_types WHERE object_type_id = ? AND document_type_id = ?",
    [objectTypeId, emailType!.id],
  );
  if (!mapped) {
    await tdb.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [objectTypeId, emailType!.id]);
  }

  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM lifecycles WHERE object_type_id = ? AND slug = 'test-ae-mlr' AND is_active = 1 LIMIT 1",
    [objectTypeId],
  );
  let lifecycleId: number;
  if (existing) {
    lifecycleId = Number(existing.id);
  } else {
    const roleId = opts.roleId ?? Number((await tdb.get<{ id: number }>(
      "INSERT INTO roles (name, slug) VALUES (?, ?) RETURNING id",
      ["MLR Reviewer (test)", `mlr-reviewer-test-${Math.floor(Math.random() * 1e9)}`],
    ))!.id);
    lifecycleId = Number((await tdb.get<{ id: number }>(
      "INSERT INTO lifecycles (object_type_id, applies_to, name, slug, version, is_active) VALUES (?, 'document', 'Promotional MLR (test)', 'test-ae-mlr', 1, 1) RETURNING id",
      [objectTypeId],
    ))!.id);
    const stage = async (name: string, slug: string, order: number, extra: { owner?: number | null; approval?: boolean }) =>
      Number((await tdb.get<{ id: number }>(
        // The claims gate is off here: these tests are about the email, not its claims (a real tenant's
        // promotional workflow may well demand claims before review — the email's document then needs them).
        `INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, issues_approval_code, requires_esignature,
                             requires_claims_before_entry, requires_assets_before_entry)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0) RETURNING id`,
        [lifecycleId, name, slug, order, extra.owner ?? null, extra.approval ? 1 : 0, extra.approval ? 1 : 0],
      ))!.id);
    const draft = await stage("Draft", "draft", 0, {});
    const review = await stage("Medical Review", "mlr-review", 1, { owner: roleId });
    const legal = await stage("Legal Review", "legal-review", 2, { owner: roleId });
    const regulatory = await stage("Regulatory Review", "regulatory-review", 3, { owner: roleId });
    const approved = await stage("Approved", "approved", 4, { owner: roleId, approval: true });
    // P1-1: an Approved Email workflow has separate Medical, Legal and Regulatory stages.
    await tdb.run("UPDATE stages SET is_medical_review = 1 WHERE id = ?", [review]);
    await tdb.run("UPDATE stages SET is_legal_review = 1 WHERE id = ?", [legal]);
    await tdb.run("UPDATE stages SET is_regulatory_review = 1 WHERE id = ?", [regulatory]);
    const transition = async (from: number, to: number, label: string, type: string, esig: boolean) =>
      tdb.run(
        "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, require_esignature) VALUES (?, ?, ?, ?, ?, ?)",
        [lifecycleId, from, to, label, type, esig ? 1 : 0],
      );
    await transition(draft, review, "Submit for MLR review", "forward", false);
    await transition(review, legal, "Medical approved", "forward", false);
    await transition(legal, regulatory, "Legal approved", "forward", false);
    await transition(regulatory, approved, "Approve", "forward", true);
    await transition(review, draft, "Send back", "send_back", false);
    // The creator submits from Draft (a stage with no owner): every role may.
    await tdb.run(
      "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) SELECT ?, id, 'transition', 1 FROM roles ON CONFLICT DO NOTHING",
      [draft],
    );
    const tpl = await tdb.get<{ id: number }>(
      "SELECT id FROM approval_code_templates WHERE object_type_id = ? AND is_default = 1 LIMIT 1",
      [objectTypeId],
    );
    if (!tpl) {
      await tdb.run(
        "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, 'Default', 'AE-{YYYY}-{SEQ:4}', 1, 0)",
        [objectTypeId],
      );
    }
  }

  const stages = await tdb.all<{ id: number; slug: string; owner_role_id: number | null }>(
    "SELECT id, slug, owner_role_id FROM stages WHERE lifecycle_id = ?",
    [lifecycleId],
  );
  const bySlug = (s: string) => stages.find((x) => x.slug === s)!;
  const roleId = Number(bySlug("mlr-review").owner_role_id);
  for (const userId of opts.holders ?? []) {
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [userId, roleId]);
  }
  // Two reviewers of the fixture's own for Medical and Legal: one person never decides two of M/L/R (P1-1).
  const reviewer = async (key: string) => {
    const email = `${key}-reviewer@crm-fixture.test`;
    const existing = await tdb.get<{ id: number }>("SELECT id FROM users WHERE email = ?", [email]);
    const id = existing ? Number(existing.id) : Number((await tdb.get<{ id: number }>(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active') RETURNING id",
      [email, `${key} reviewer`],
    ))!.id);
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [id, roleId]);
    return id;
  };
  const medicalReviewerId = await reviewer("medical");
  const legalReviewerId = await reviewer("legal");
  const tr = await tdb.all<{ id: number; from_stage_id: number; to_stage_id: number }>(
    "SELECT id, from_stage_id, to_stage_id FROM transitions WHERE lifecycle_id = ?",
    [lifecycleId],
  );
  const find = (from: string, to: string) =>
    Number(tr.find((t) => t.from_stage_id === bySlug(from).id && t.to_stage_id === bySlug(to).id)!.id);
  return {
    objectTypeId,
    lifecycleId,
    roleId,
    draftStageId: bySlug("draft").id,
    reviewStageId: bySlug("mlr-review").id,
    finalReviewStageId: bySlug("regulatory-review").id,
    approvedStageId: bySlug("approved").id,
    submitTransitionId: find("draft", "mlr-review"),
    medicalToLegalTransitionId: find("mlr-review", "legal-review"),
    legalToRegulatoryTransitionId: find("legal-review", "regulatory-review"),
    approveTransitionId: find("regulatory-review", "approved"),
    sendBackTransitionId: find("mlr-review", "draft"),
    medicalReviewerId,
    legalReviewerId,
  };
}

/**
 * Draft → MLR Review for the review document of a submission: link a claim (a promotional document leaves Draft
 * only with one — CMS-79) and take "Submit" as `creatorId`, assigning `reviewerId`.
 */
export async function sendEmailToReview(
  tdb: TenantDb,
  tenantId: number,
  wf: CrmReviewWorkflow,
  opts: { lifecycleId: number; creatorId: number; reviewerId: number },
): Promise<number> {
  const { performTransition } = await import("../../src/services/document.js");
  const { db } = await import("../../src/db/pg/index.js");
  const lc = await tdb.get<{ document_id: number }>("SELECT document_id FROM crm_email_template_lifecycle WHERE id = ?", [opts.lifecycleId]);
  const documentId = Number(lc!.document_id);
  const claimId = Number((await tdb.run(
    "INSERT INTO claims (claim_text, claim_type, approval_status, version, created_by) VALUES ('Test claim for the email.', 'efficacy', 'approved', 1, ?)",
    [opts.creatorId],
  )).lastInsertRowid);
  await tdb.run("INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [documentId, claimId, opts.creatorId]);
  // The Medical stage is assigned to `reviewerId` (who may send it back), as before.
  await performTransition(db, tenantId, opts.creatorId, { documentId, transitionId: wf.submitTransitionId, assignedUserId: opts.reviewerId });
  return documentId;
}

/**
 * Medical → Legal → Regulatory for the review document (P1-1), each decided by a different person: Medical by the
 * person the Medical stage was assigned to (or the fixture's Medical reviewer), Legal by the fixture's Legal
 * reviewer, and Regulatory is assigned to `finalReviewerId`, who then approves.
 */
export async function advanceToFinalReview(
  tenantId: number,
  wf: CrmReviewWorkflow,
  opts: { documentId: number; finalReviewerId: number },
): Promise<void> {
  const { performTransition } = await import("../../src/services/document.js");
  const { db, } = await import("../../src/db/pg/index.js");
  const { getTenantDb } = await import("../../src/db/pg/tenantDb.js");
  const tdb = getTenantDb(db, tenantId);
  const at = await tdb.get<{ current_stage_id: number; assigned_user_id: number | null }>(
    `SELECT d.current_stage_id,
            (SELECT dt.assigned_user_id FROM document_transitions dt WHERE dt.document_id = d.id ORDER BY dt.id DESC LIMIT 1) AS assigned_user_id
       FROM documents d WHERE d.id = ?`,
    [opts.documentId],
  );
  if (Number(at!.current_stage_id) === wf.reviewStageId) {
    // Medical is decided by someone other than the final approver.
    const medical = at!.assigned_user_id && Number(at!.assigned_user_id) !== opts.finalReviewerId ? Number(at!.assigned_user_id) : wf.medicalReviewerId;
    await performTransition(db, tenantId, medical, { documentId: opts.documentId, transitionId: wf.medicalToLegalTransitionId, assignedUserId: wf.legalReviewerId });
  }
  const now = await tdb.get<{ current_stage_id: number }>("SELECT current_stage_id FROM documents WHERE id = ?", [opts.documentId]);
  if (Number(now!.current_stage_id) !== wf.finalReviewStageId) {
    await performTransition(db, tenantId, wf.legalReviewerId, { documentId: opts.documentId, transitionId: wf.legalToRegulatoryTransitionId, assignedUserId: opts.finalReviewerId });
  }
}

/** MLR Review → Approved for the review document, e-signed by `reviewerId` (who must hold the review role). */
export async function approveEmailReview(
  tenantId: number,
  wf: CrmReviewWorkflow,
  opts: { documentId: number; reviewerId: number; comment?: string },
): Promise<void> {
  const { performTransition } = await import("../../src/services/document.js");
  const { db } = await import("../../src/db/pg/index.js");
  await advanceToFinalReview(tenantId, wf, { documentId: opts.documentId, finalReviewerId: opts.reviewerId });
  await performTransition(db, tenantId, opts.reviewerId, {
    documentId: opts.documentId,
    transitionId: wf.approveTransitionId,
    assignedUserId: opts.reviewerId,
    comment: opts.comment,
    signing: { meaning: "general", statementText: "I approve this email template.", intent: "approve" },
  });
}

/**
 * An approved, current document with this number, for a template to link (P0-3: a linked document that does not
 * exist blocks approve and publish). Reuses the test workflow's approval stage. Returns its id.
 */
export async function seedLinkedDocument(tdb: TenantDb, documentNumber: string, createdBy: number): Promise<number> {
  const wf = await ensureSimpleCrmWorkflow(tdb);
  const existing = await tdb.get<{ id: number }>("SELECT id FROM documents WHERE document_number = ?", [documentNumber]);
  if (existing) return Number(existing.id);
  return Number((await tdb.get<{ id: number }>(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, approved_at)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?) RETURNING id`,
    [wf.objectTypeId, wf.lifecycleId, documentNumber, `Linked ${documentNumber}`, wf.approvedStageId, createdBy, new Date().toISOString().replace("T", " ").slice(0, 19)],
  ))!.id);
}
