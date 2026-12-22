import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  performTransition,
  isDocumentLocked,
  type SigningContext,
} from "../src/services/document.js";
import {
  performEmergencyBypass,
  BypassValidationError,
  MIN_BYPASS_REASON_LENGTH,
} from "../src/services/emergencyBypass.js";
import {
  requestAmendment,
  completeAmendment,
  cancelAmendment,
  getOpenAmendment,
  diffDataJson,
  AmendmentValidationError,
  AmendmentLegalHoldError,
} from "../src/services/amendment.js";
import { createLegalHold, addHoldItems } from "../src/services/dam/legal-hold.js";

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

const LONG_REASON =
  "The sole Regulatory Approver is on unplanned medical leave and the launch embargo lifts tomorrow morning.";

interface Fixture {
  objectTypeId: number;
  lifecycleId: number;
  stageDraft: number;
  stageReview: number;
  stageApproved: number;
  roleAuthor: number;
  roleMedical: number;
  roleAdmin: number;
  userAuthor: number;
  userMedical: number;
  userAdmin: number;
  txSubmit: number;
  txApprove: number;
  documentId: number;
  versionId: number;
}

async function resetDb(): Promise<void> {
  await truncateAllTenants(pool);
}

async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  const tdb = getTenantDb(db, TENANT_ID);

  const role = async (name: string, slug: string) =>
    Number((await tdb.run(
      "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", [name, slug],
    )).lastInsertRowid);
  const roleAuthor = await role("Author", "author");
  const roleMedical = await role("Medical Reviewer", "medical-reviewer");
  const roleAdmin = await role("Tenant Admin", "tenant-admin");

  const user = async (email: string, name: string) =>
    Number((await tdb.run(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, name],
    )).lastInsertRowid);
  const userAuthor = await user("author@h.com", "Ann Author");
  const userMedical = await user("medical@h.com", "Dr. Suresh");
  const userAdmin = await user("admin@h.com", "Ada Admin");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAuthor, roleAuthor]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userMedical, roleMedical]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'HET', 24)",
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);

  const stage = async (
    name: string, slug: string, order: number, owner: number | null,
    opts: { esign?: number; code?: number; medical?: number } = {},
  ) =>
    Number((await tdb.run(
      `INSERT INTO stages
         (lifecycle_id, name, slug, order_index, owner_role_id, requires_esignature,
          esign_meaning_required, issues_approval_code, is_medical_review)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [lifecycleId, name, slug, order, owner, opts.esign ?? 0, opts.code ?? 0, opts.medical ?? 0],
    )).lastInsertRowid);
  const stageDraft = await stage("Draft", "draft", 0, roleAuthor);
  const stageReview = await stage("Medical Review", "review", 1, roleMedical, { medical: 1 });
  const stageApproved = await stage("Approved", "approved", 2, null, { esign: 1, code: 1 });

  const transition = async (from: number, to: number, label: string, type: string, rc = 0, re = 0) =>
    Number((await tdb.run(
      `INSERT INTO transitions
         (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      [lifecycleId, from, to, label, type, rc, re],
    )).lastInsertRowid);
  const txSubmit = await transition(stageDraft, stageReview, "Submit", "forward");
  const txApprove = await transition(stageReview, stageApproved, "Approve", "forward", 0, 1);

  await tdb.run(
    "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, 'def', '{TENANT_PREFIX}-{SEQ:4}', 1, 0)",
    [objectTypeId],
  );

  const documentId = Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
     VALUES (?, ?, 'HET-2026-0001', 'Bypass doc', ?, ?)`,
    [objectTypeId, lifecycleId, stageReview, userAuthor],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{"headline":"Original headline","dose":"10mg"}', ?)`,
    [documentId, userAuthor],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  // The document number above was assigned by hand, so keep the object type's
  // sequence counter in step — a restart mints the next number from it.
  await tdb.run("UPDATE object_types SET sequence_counter = 1 WHERE id = ?", [objectTypeId]);

  return {
    objectTypeId, lifecycleId, stageDraft, stageReview, stageApproved,
    roleAuthor, roleMedical, roleAdmin, userAuthor, userMedical, userAdmin,
    txSubmit, txApprove, documentId, versionId,
  };
}

async function withFixture<T>(
  fn: (ctx: Fixture & { tdb: ReturnType<typeof getTenantDb> }) => Promise<T>,
): Promise<T> {
  await resetDb();
  const db = makeDb(pool);
  const fixture = await seedFixture(db);
  try {
    return await fn({ ...fixture, tdb: getTenantDb(appDb, TENANT_ID) });
  } finally {
    await resetDb();
  }
}

const signing: SigningContext = {
  meaning: "general",
  statementText: "I approve this content.",
  intent: "approve",
};

/** Push the fixture document all the way to Approved so it can be amended. */
async function approve(ctx: Fixture): Promise<string> {
  const res = await performTransition(appDb, TENANT_ID, ctx.userMedical, {
    documentId: ctx.documentId, transitionId: ctx.txApprove, signing,
  });
  assert.ok(res.approvalCode);
  return res.approvalCode!;
}

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

describe("emergency bypass (migration 049)", () => {

  it("refuses a justification shorter than the minimum", async () => {
    await withFixture(async (ctx) => {
      await assert.rejects(
        () => performEmergencyBypass(appDb, TENANT_ID, ctx.userAdmin, {
          documentId: ctx.documentId, targetStageId: ctx.stageApproved, reason: "too short",
        }),
        (e: Error) => e instanceof BypassValidationError && e.message.includes(String(MIN_BYPASS_REASON_LENGTH)),
      );
    });
  });

  it("REFUSES CLEANLY rather than minting an unsigned approval code", async () => {
    await withFixture(async (ctx) => {
      // The Approved stage requires an e-signature and issues a code. With no
      // signing details supplied the bypass must refuse — never silently
      // create a code with nothing behind it.
      await assert.rejects(
        () => performEmergencyBypass(appDb, TENANT_ID, ctx.userAdmin, {
          documentId: ctx.documentId, targetStageId: ctx.stageApproved, reason: LONG_REASON,
        }),
        (e: Error) => {
          assert.ok(e instanceof BypassValidationError, e.name);
          assert.match(e.message, /requires an e-signature/);
          assert.match(e.message, /issues an approval code/);
          return true;
        },
      );
      const codes = await ctx.tdb.all("SELECT id FROM approval_codes WHERE document_id = ?", [ctx.documentId]);
      assert.equal(codes.length, 0, "no code may exist after a refused bypass");
      const doc = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.current_stage_id, ctx.stageReview);
    });
  });

  it("captures a REAL hash-chained signature when signing details are supplied", async () => {
    await withFixture(async (ctx) => {
      // userAdmin holds only tenant-admin, which has no transition grant on the
      // Medical Review stage — exactly the "stuck document" the bypass is for.
      const res = await performEmergencyBypass(appDb, TENANT_ID, ctx.userAdmin, {
        documentId: ctx.documentId,
        targetStageId: ctx.stageApproved,
        reason: LONG_REASON,
        signing,
      });

      assert.equal(res.toStageId, ctx.stageApproved);
      assert.ok(res.approvalCode);
      assert.ok(res.esignatureId);
      assert.equal(res.bypassed_stage_id, ctx.stageReview);
      assert.match(res.warning, /permanently logged/i);

      const sig = await ctx.tdb.get<{ signer_user_id: number; row_hash: string | null; prev_hash: string | null }>(
        "SELECT signer_user_id, row_hash, prev_hash FROM esignatures WHERE id = ?", [res.esignatureId!],
      );
      assert.equal(sig?.signer_user_id, ctx.userAdmin);
      assert.ok(sig?.row_hash, "bypass signature is hash-chained like any other");

      const txn = await ctx.tdb.get<{
        is_emergency_bypass: boolean; bypass_reason: string | null;
        bypass_authorized_by: number | null; comment: string | null; row_hash: string | null;
      }>(
        "SELECT is_emergency_bypass, bypass_reason, bypass_authorized_by, comment, row_hash FROM document_transitions WHERE id = ?",
        [res.documentTransitionId],
      );
      assert.equal(txn?.is_emergency_bypass, true);
      assert.equal(txn?.bypass_reason, LONG_REASON);
      assert.equal(txn?.bypass_authorized_by, ctx.userAdmin);
      // The reason also lands in `comment`, which IS inside the hashed payload.
      assert.equal(txn?.comment, `EMERGENCY BYPASS: ${LONG_REASON}`);
      assert.ok(txn?.row_hash);

      // system_audit_log is append-only and survives the tenant TRUNCATE, so
      // assert presence rather than an exact count across repeated runs.
      const audit = await appDb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM system_audit_log WHERE action = 'document.emergency_bypass' AND target_id = ?",
        [ctx.documentId],
      );
      assert.ok((audit?.n ?? 0) >= 1, "the bypass is recorded in the system audit log");
    });
  });

  it("will not invent a workflow edge that does not exist", async () => {
    await withFixture(async (ctx) => {
      await assert.rejects(
        () => performEmergencyBypass(appDb, TENANT_ID, ctx.userAdmin, {
          documentId: ctx.documentId, targetStageId: ctx.stageDraft, reason: LONG_REASON, signing,
        }),
        (e: Error) => e instanceof BypassValidationError && /no workflow transition/i.test(e.message),
      );
    });
  });

  it("is still blocked by a legal hold", async () => {
    await withFixture(async (ctx) => {
      const holdId = await createLegalHold(appDb, TENANT_ID, {
        name: "Matter 7", reason: "Preserve", placedBy: ctx.userAdmin,
      });
      await addHoldItems(appDb, TENANT_ID, holdId, [{ itemType: "document", itemId: ctx.documentId }]);
      await assert.rejects(
        () => performEmergencyBypass(appDb, TENANT_ID, ctx.userAdmin, {
          documentId: ctx.documentId, targetStageId: ctx.stageApproved, reason: LONG_REASON, signing,
        }),
        (e: Error) => e.name === "LegalHoldError",
      );
      // The hold outranks the bypass's OWN validation too: a request that is
      // also invalid for another reason (no edge to the target stage) must
      // still come back as "this document is frozen", not as a workflow-graph
      // complaint that sends the admin looking in the wrong place.
      await assert.rejects(
        () => performEmergencyBypass(appDb, TENANT_ID, ctx.userAdmin, {
          documentId: ctx.documentId, targetStageId: ctx.stageDraft, reason: LONG_REASON, signing,
        }),
        (e: Error) => e.name === "LegalHoldError",
      );
    });
  });
});

describe("lightweight amendment (migration 049)", () => {

  it("refuses to amend a document that is not approved", async () => {
    await withFixture(async (ctx) => {
      await assert.rejects(
        () => requestAmendment(appDb, TENANT_ID, ctx.userAuthor, {
          documentId: ctx.documentId,
          amendmentType: "minor_correction",
          reason: "Typo in the headline needs correcting.",
          requiresFullReview: false,
        }),
        (e: Error) => e instanceof AmendmentValidationError && /only an approved document/i.test(e.message),
      );
    });
  });

  it("a minor amendment unlocks the document, then re-locks it on completion with a NEW code", async () => {
    await withFixture(async (ctx) => {
      const originalCode = await approve(ctx);

      const docRow = { id: ctx.documentId, current_stage_id: ctx.stageApproved };
      assert.equal(await isDocumentLocked(ctx.tdb, docRow), true, "approved documents start locked");

      const opened = await requestAmendment(appDb, TENANT_ID, ctx.userAuthor, {
        documentId: ctx.documentId,
        amendmentType: "minor_correction",
        reason: "Headline contains a typographical error that must be corrected.",
        requiresFullReview: false,
      });
      assert.equal(opened.previousApprovalCode, originalCode);
      assert.equal(opened.childDocumentId, null);
      assert.equal(await isDocumentLocked(ctx.tdb, docRow), false, "minor amendment opens the window");

      // Edit inside the window (a new draft version, as updateDocumentData would make).
      const newVersionId = Number((await ctx.tdb.run(
        `INSERT INTO document_versions
           (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
         VALUES (?, 2, 0, 2, 'draft', 'typo fix', '{"headline":"Corrected headline","dose":"10mg"}', ?)`,
        [ctx.documentId, ctx.userAuthor],
      )).lastInsertRowid);
      await ctx.tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [newVersionId, ctx.documentId]);

      // Only a Medical Reviewer may sign it off.
      await assert.rejects(
        () => completeAmendment(appDb, TENANT_ID, ctx.userAuthor, {
          documentId: ctx.documentId, amendmentId: opened.amendmentId, signing,
        }),
        (e: Error) => e instanceof AmendmentValidationError && /Medical Reviewer/i.test(e.message),
      );

      const done = await completeAmendment(appDb, TENANT_ID, ctx.userMedical, {
        documentId: ctx.documentId, amendmentId: opened.amendmentId, signing,
      });
      assert.notEqual(done.approvalCode, originalCode, "a fresh code is minted");
      assert.equal(done.supersededCode, originalCode);
      assert.deepEqual(done.fieldsChanged, ["headline"], "the diff records what actually changed");

      // Old code superseded, new code active — via the existing supersede logic.
      const codes = await ctx.tdb.all<{ code: string; status: string }>(
        "SELECT code, status FROM approval_codes WHERE document_id = ? ORDER BY id", [ctx.documentId],
      );
      assert.equal(codes.length, 2);
      assert.equal(codes[0].status, "superseded");
      assert.equal(codes[1].status, "active");
      assert.equal(codes[1].code, done.approvalCode);

      // The new code is backed by a real, chained signature by the signer.
      const sig = await ctx.tdb.get<{ signer_user_id: number; row_hash: string | null }>(
        "SELECT signer_user_id, row_hash FROM esignatures WHERE id = ?", [done.esignatureId],
      );
      assert.equal(sig?.signer_user_id, ctx.userMedical);
      assert.ok(sig?.row_hash);

      assert.equal(await isDocumentLocked(ctx.tdb, docRow), true, "completion re-locks the document");
      assert.equal(await getOpenAmendment(ctx.tdb, ctx.documentId), undefined);

      // Version promoted to the next major steady-state, same as an approval.
      const ver = await ctx.tdb.get<{ major_version: number; version_status: string }>(
        "SELECT major_version, version_status FROM document_versions WHERE id = ?", [newVersionId],
      );
      assert.equal(ver?.version_status, "steady_state");
      assert.equal(ver?.major_version, 1);
    });
  });

  it("a full-review amendment goes down the REAL restart path and does not unlock the parent", async () => {
    await withFixture(async (ctx) => {
      await approve(ctx);
      const opened = await requestAmendment(appDb, TENANT_ID, ctx.userAuthor, {
        documentId: ctx.documentId,
        amendmentType: "new_clinical_data",
        reason: "New phase III data materially changes the efficacy claims.",
        requiresFullReview: true,
      });
      assert.ok(opened.childDocumentId, "a child document is created");
      assert.ok(opened.childDocumentNumber);

      const child = await ctx.tdb.get<{ parent_document_id: number; current_stage_id: number; restart_reason: string }>(
        "SELECT parent_document_id, current_stage_id, restart_reason FROM documents WHERE id = ?",
        [opened.childDocumentId!],
      );
      assert.equal(child?.parent_document_id, ctx.documentId);
      assert.equal(child?.current_stage_id, ctx.stageDraft, "child re-enters at the first stage");

      assert.equal(
        await isDocumentLocked(ctx.tdb, { id: ctx.documentId, current_stage_id: ctx.stageApproved }),
        true,
        "a full-review amendment never unlocks the approved parent",
      );

      // …and this endpoint is not how a full-review amendment completes.
      await assert.rejects(
        () => completeAmendment(appDb, TENANT_ID, ctx.userMedical, {
          documentId: ctx.documentId, amendmentId: opened.amendmentId, signing,
        }),
        (e: Error) => e instanceof AmendmentValidationError && /full-review amendment/i.test(e.message),
      );
    });
  });

  it("allows only one open amendment per document, and cancelling re-locks", async () => {
    await withFixture(async (ctx) => {
      await approve(ctx);
      const first = await requestAmendment(appDb, TENANT_ID, ctx.userAuthor, {
        documentId: ctx.documentId, amendmentType: "minor_correction",
        reason: "First correction to the approved material.", requiresFullReview: false,
      });
      await assert.rejects(
        () => requestAmendment(appDb, TENANT_ID, ctx.userAuthor, {
          documentId: ctx.documentId, amendmentType: "brand_update",
          reason: "Second, overlapping amendment attempt here.", requiresFullReview: false,
        }),
        (e: Error) => e instanceof AmendmentValidationError && /already open/i.test(e.message),
      );
      await cancelAmendment(appDb, TENANT_ID, ctx.userAuthor, ctx.documentId, first.amendmentId);
      assert.equal(
        await isDocumentLocked(ctx.tdb, { id: ctx.documentId, current_stage_id: ctx.stageApproved }),
        true,
      );
    });
  });

  it("is blocked by a legal hold", async () => {
    await withFixture(async (ctx) => {
      await approve(ctx);
      const holdId = await createLegalHold(appDb, TENANT_ID, {
        name: "Matter 9", reason: "Preserve", placedBy: ctx.userAdmin,
      });
      await addHoldItems(appDb, TENANT_ID, holdId, [{ itemType: "document", itemId: ctx.documentId }]);
      await assert.rejects(
        () => requestAmendment(appDb, TENANT_ID, ctx.userAuthor, {
          documentId: ctx.documentId, amendmentType: "minor_correction",
          reason: "Attempting to amend a preserved document.", requiresFullReview: false,
        }),
        (e: Error) => e instanceof AmendmentLegalHoldError,
      );
    });
  });

  it("diffDataJson reports added, removed and changed keys", () => {
    assert.deepEqual(
      diffDataJson('{"a":1,"b":2,"c":3}', '{"a":1,"b":99,"d":4}'),
      ["b", "c", "d"],
    );
    assert.deepEqual(diffDataJson("{}", "{}"), []);
    assert.deepEqual(diffDataJson("not json", '{"a":1}'), ["a"]);
  });
});
