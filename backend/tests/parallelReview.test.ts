import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  performTransition,
  TransitionValidationError,
  TransitionForbiddenError,
  type SigningContext,
} from "../src/services/document.js";
import {
  getParallelReviewStatus,
  getCurrentRound,
  getAssignmentsForRound,
  PARALLEL_REVIEWER_ACTION,
} from "../src/services/parallelReview.js";

const TENANT_ID = 1;
const TENANT_SLUG = "hetero";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fixture {
  objectTypeId: number;
  lifecycleId: number;
  stageDraft: number;
  stageParallel: number;
  stageApproved: number;
  roleAuthor: number;
  roleMedical: number;
  roleLegal: number;
  roleBystander: number;
  userAuthor: number;
  userMedical: number;
  userLegal: number;
  userBystander: number;
  txApprove: number;
  txSendBack: number;
  txSubmit: number;
  documentId: number;
  versionId: number;
}

async function resetDb(): Promise<void> {
  await truncateAllTenants(pool);
}

/**
 * A lifecycle whose middle stage is a REAL parallel gate:
 *   Draft → [Parallel Review: Medical + Legal] → Approved (issues code).
 * Both the parallel stage and the approved stage require an e-signature, so
 * every reviewer signs and the approval code is bound to a real signature.
 */
async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', ?, 'active')",
    [TENANT_ID, TENANT_SLUG],
  );
  const tdb = getTenantDb(db, TENANT_ID);

  const role = async (name: string, slug: string) =>
    Number((await tdb.run(
      "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", [name, slug],
    )).lastInsertRowid);
  const roleAuthor = await role("Author", "author");
  const roleMedical = await role("Medical Reviewer", "medical-reviewer");
  const roleLegal = await role("Legal Reviewer", "legal-reviewer");
  const roleBystander = await role("Stakeholder", "stakeholder");

  const user = async (email: string, name: string) =>
    Number((await tdb.run(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, name],
    )).lastInsertRowid);
  const userAuthor = await user("author@h.com", "Ann Author");
  const userMedical = await user("medical@h.com", "Dr. Suresh");
  const userLegal = await user("legal@h.com", "Leo Legal");
  const userBystander = await user("bystander@h.com", "By Stander");

  for (const [u, r] of [
    [userAuthor, roleAuthor], [userMedical, roleMedical],
    [userLegal, roleLegal], [userBystander, roleBystander],
  ] as const) {
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, r]);
  }

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'HET', 24)",
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);

  const stage = async (
    name: string, slug: string, order: number, ownerRoleId: number | null,
    opts: { parallel?: number; esign?: number; code?: number; sla?: number | null } = {},
  ) =>
    Number((await tdb.run(
      `INSERT INTO stages
         (lifecycle_id, name, slug, order_index, owner_role_id, sla_days,
          parallel_approvers_required, requires_esignature, esign_meaning_required,
          issues_approval_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [lifecycleId, name, slug, order, ownerRoleId, opts.sla ?? null,
       opts.parallel ?? 1, opts.esign ?? 0, opts.code ?? 0],
    )).lastInsertRowid);

  const stageDraft = await stage("Draft", "draft", 0, roleAuthor);
  const stageParallel = await stage("Parallel Review", "parallel-review", 1, null, {
    parallel: 2, esign: 0, sla: 3,
  });
  const stageApproved = await stage("Approved", "approved", 2, null, { esign: 1, code: 1 });

  const transition = async (
    from: number, to: number, label: string, type: string,
    requireComment = 0, requireEsign = 0,
  ) =>
    Number((await tdb.run(
      `INSERT INTO transitions
         (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
          required_role_id, require_comment, require_esignature)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      [lifecycleId, from, to, label, type, requireComment, requireEsign],
    )).lastInsertRowid);

  const txSubmit = await transition(stageDraft, stageParallel, "Submit", "forward");
  const txApprove = await transition(stageParallel, stageApproved, "Approve", "forward", 0, 1);
  const txSendBack = await transition(stageParallel, stageDraft, "Reject", "send_back", 1, 1);

  // The designation that makes this a real parallel gate: Medical + Legal are
  // MANDATORY reviewers. Note the Stakeholder role deliberately gets a plain
  // `transition` grant — it may act at the stage but is NOT conscripted into
  // the mandatory set, which is the whole point of the separate action.
  for (const r of [roleMedical, roleLegal]) {
    await tdb.run(
      "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, ?, 1)",
      [stageParallel, r, PARALLEL_REVIEWER_ACTION],
    );
  }
  await tdb.run(
    "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'transition', 1)",
    [stageParallel, roleBystander],
  );

  await tdb.run(
    "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, 'def', '{TENANT_PREFIX}-{SEQ:4}', 1, 0)",
    [objectTypeId],
  );

  // Park a document directly on the parallel stage — the Draft-exit content
  // gates are a separate feature and are exercised by documentEngine.test.ts.
  const documentId = Number((await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
     VALUES (?, ?, 'HET-2026-0001', 'Parallel doc', ?, ?)`,
    [objectTypeId, lifecycleId, stageParallel, userAuthor],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{"a":1}', ?)`,
    [documentId, userAuthor],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);

  return {
    objectTypeId, lifecycleId, stageDraft, stageParallel, stageApproved,
    roleAuthor, roleMedical, roleLegal, roleBystander,
    userAuthor, userMedical, userLegal, userBystander,
    txApprove, txSendBack, txSubmit, documentId, versionId,
  };
}

async function withFixture<T>(fn: (ctx: Fixture & { tdb: ReturnType<typeof getTenantDb> }) => Promise<T>): Promise<T> {
  await resetDb();
  const db = makeDb(pool);
  const fixture = await seedFixture(db);
  try {
    return await fn({ ...fixture, tdb: getTenantDb(appDb, TENANT_ID) });
  } finally {
    await resetDb();
  }
}

const approveSigning: SigningContext = {
  meaning: "general",
  statementText: "I confirm this content is medically accurate.",
  intent: "approve",
};
const rejectSigning: SigningContext = {
  meaning: "general",
  statementText: "I do not approve this content.",
  intent: "reject",
};

describe("parallel multi-reviewer approval (migration 048)", () => {
  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  it("records the first reviewer's decision WITHOUT advancing the document", async () => {
    await withFixture(async (ctx) => {
      const res = await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId,
        transitionId: ctx.txApprove,
        signing: approveSigning,
      });

      assert.equal(res.parallel?.status, "partial");
      assert.equal(res.approvalCode, null, "no approval code on a partial decision");
      assert.equal(res.parallel?.pending_count, 1);

      const doc = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.current_stage_id, ctx.stageParallel, "document must NOT have advanced");

      const round = await getCurrentRound(ctx.tdb, ctx.documentId, ctx.stageParallel);
      const rows = await getAssignmentsForRound(ctx.tdb, ctx.documentId, ctx.stageParallel, round);
      assert.equal(rows.length, 2);
      const medical = rows.find((r) => r.reviewer_role_id === ctx.roleMedical)!;
      const legal = rows.find((r) => r.reviewer_role_id === ctx.roleLegal)!;
      assert.equal(medical.status, "approved");
      assert.equal(medical.decision_by, ctx.userMedical);
      assert.equal(legal.status, "pending", "the other reviewer is still outstanding");
      assert.notEqual(medical.sla_due_at, null, "per-slot SLA deadline is stamped");

      // One signature so far, and it is hash-chained.
      const sigs = await ctx.tdb.all<{ id: number; signer_user_id: number; row_hash: string | null }>(
        "SELECT id, signer_user_id, row_hash FROM esignatures WHERE document_id = ? ORDER BY id",
        [ctx.documentId],
      );
      assert.equal(sigs.length, 1);
      assert.equal(sigs[0].signer_user_id, ctx.userMedical);
      assert.ok(sigs[0].row_hash, "e-signature must be hash-chained");

      // The sub-decision is in the tamper-evident trail, marked so it never
      // gets mistaken for a stage move.
      const sub = await ctx.tdb.all<{
        from_stage_id: number; to_stage_id: number; parallel_assignment_id: number | null; row_hash: string | null;
      }>(
        "SELECT from_stage_id, to_stage_id, parallel_assignment_id, row_hash FROM document_transitions WHERE document_id = ?",
        [ctx.documentId],
      );
      assert.equal(sub.length, 1);
      assert.equal(sub[0].from_stage_id, sub[0].to_stage_id);
      assert.equal(sub[0].parallel_assignment_id, medical.id);
      assert.ok(sub[0].row_hash, "sub-decision must be hash-chained");
    });
  });

  it("advances and issues an approval code only after ALL mandatory reviewers approve", async () => {
    await withFixture(async (ctx) => {
      await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
      });
      const res = await performTransition(appDb, TENANT_ID, ctx.userLegal, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
      });

      assert.equal(res.parallel?.status, "advanced");
      assert.equal(res.toStageId, ctx.stageApproved);
      assert.ok(res.approvalCode, "approval code issued on consolidation");
      assert.ok(res.esignatureId, "the issuing transition carries a real e-signature");

      const doc = await ctx.tdb.get<{ current_stage_id: number; approved_at: string | null }>(
        "SELECT current_stage_id, approved_at FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.current_stage_id, ctx.stageApproved);
      assert.ok(doc?.approved_at);

      // Exactly two signatures — one per reviewer, no duplicate for the
      // consolidating reviewer — and every one of them is chained.
      const sigs = await ctx.tdb.all<{ id: number; signer_user_id: number; row_hash: string | null; prev_hash: string | null }>(
        "SELECT id, signer_user_id, row_hash, prev_hash FROM esignatures WHERE document_id = ? ORDER BY id",
        [ctx.documentId],
      );
      assert.equal(sigs.length, 2);
      assert.deepEqual(sigs.map((s) => s.signer_user_id).sort(), [ctx.userMedical, ctx.userLegal].sort());
      for (const s of sigs) assert.ok(s.row_hash && s.prev_hash);
      // The approval code is bound to the consolidating reviewer's signature.
      assert.equal(res.esignatureId, sigs[1].id);

      const code = await ctx.tdb.get<{ status: string; document_id: number }>(
        "SELECT status, document_id FROM approval_codes WHERE document_id = ?", [ctx.documentId],
      );
      assert.equal(code?.status, "active");

      const status = await getParallelReviewStatus(ctx.tdb, ctx.documentId,
        { id: ctx.stageParallel, parallel_approvers_required: 2 });
      assert.equal(status?.all_decided, true);
      assert.equal(status?.can_advance, true);
    });
  });

  it("a rejection sends the document back and NEVER deletes the decided round", async () => {
    await withFixture(async (ctx) => {
      await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId, transitionId: ctx.txSendBack,
        comment: "Claim 3 is not supported by the PI.",
        signing: rejectSigning,
      });
      const res = await performTransition(appDb, TENANT_ID, ctx.userLegal, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
      });

      assert.equal(res.parallel?.status, "sent_back");
      assert.equal(res.toStageId, ctx.stageDraft);
      assert.equal(res.approvalCode, null);

      const round1 = await getAssignmentsForRound(ctx.tdb, ctx.documentId, ctx.stageParallel, 1);
      assert.equal(round1.length, 2, "round 1 rows are preserved as history");
      assert.equal(round1.find((r) => r.reviewer_role_id === ctx.roleMedical)?.status, "rejected");
      assert.equal(round1.find((r) => r.reviewer_role_id === ctx.roleLegal)?.status, "approved");

      // The send-back is attributed to the reviewer who actually rejected.
      const move = await ctx.tdb.get<{ performed_by: number; to_stage_id: number }>(
        `SELECT performed_by, to_stage_id FROM document_transitions
          WHERE document_id = ? AND parallel_assignment_id IS NULL ORDER BY id DESC LIMIT 1`,
        [ctx.documentId],
      );
      assert.equal(move?.performed_by, ctx.userMedical);
      assert.equal(move?.to_stage_id, ctx.stageDraft);

      // Re-enter the stage: a NEW round opens, round 1 stays untouched.
      await ctx.tdb.run("UPDATE documents SET current_stage_id = ? WHERE id = ?", [ctx.stageParallel, ctx.documentId]);
      await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
      });
      assert.equal(await getCurrentRound(ctx.tdb, ctx.documentId, ctx.stageParallel), 2);
      const stillRound1 = await getAssignmentsForRound(ctx.tdb, ctx.documentId, ctx.stageParallel, 1);
      assert.equal(stillRound1.length, 2);
      assert.equal(stillRound1.find((r) => r.reviewer_role_id === ctx.roleMedical)?.status, "rejected");
      const round2 = await getAssignmentsForRound(ctx.tdb, ctx.documentId, ctx.stageParallel, 2);
      assert.equal(round2.length, 2);
      assert.equal(round2.find((r) => r.reviewer_role_id === ctx.roleLegal)?.status, "pending");
    });
  });

  it("refuses a second decision from the same reviewer in one round", async () => {
    await withFixture(async (ctx) => {
      await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
      });
      await assert.rejects(
        () => performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
        }),
        (e: Error) => e instanceof TransitionValidationError && /already submitted/i.test(e.message),
      );
    });
  });

  it("a plain action='transition' grant does NOT make a role a mandatory reviewer", async () => {
    await withFixture(async (ctx) => {
      // Open the round with a genuine reviewer first.
      await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
      });
      // The Stakeholder holds `transition` on the parallel stage, so the
      // generic authorization check passes — but it has no assignment slot,
      // which is exactly the over-conscription this design avoids.
      await assert.rejects(
        () => performTransition(appDb, TENANT_ID, ctx.userBystander, {
          documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
        }),
        (e: Error) => e instanceof TransitionForbiddenError && /review assignment/i.test(e.message),
      );
      const round = await getCurrentRound(ctx.tdb, ctx.documentId, ctx.stageParallel);
      const rows = await getAssignmentsForRound(ctx.tdb, ctx.documentId, ctx.stageParallel, round);
      assert.equal(rows.length, 2, "only Medical + Legal are conscripted");
      assert.ok(!rows.some((r) => r.reviewer_role_id === ctx.roleBystander));
    });
  });

  it("fails CLOSED when a parallel stage has no designated mandatory reviewers", async () => {
    await withFixture(async (ctx) => {
      await ctx.tdb.run(
        "DELETE FROM stage_permissions WHERE stage_id = ? AND action = ?",
        [ctx.stageParallel, PARALLEL_REVIEWER_ACTION],
      );
      await assert.rejects(
        () => performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
        }),
        (e: Error) => /mandatory parallel reviewers/i.test(e.message),
      );
      const doc = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.current_stage_id, ctx.stageParallel, "misconfiguration never advances a document");
    });
  });

  it("leaves single-approver stages on the untouched sequential path", async () => {
    await withFixture(async (ctx) => {
      await ctx.tdb.run("UPDATE stages SET parallel_approvers_required = 1 WHERE id = ?", [ctx.stageParallel]);
      const res = await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing: approveSigning,
      });
      assert.equal(res.parallel, undefined);
      assert.equal(res.toStageId, ctx.stageApproved);
      assert.ok(res.approvalCode);
      const rows = await ctx.tdb.all("SELECT id FROM parallel_review_assignments WHERE document_id = ?", [ctx.documentId]);
      assert.equal(rows.length, 0);
    });
  });
});
