import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  performTransition,
  LegalHoldError,
  type SigningContext,
} from "../src/services/document.js";
import { createLegalHold, addHoldItems, releaseLegalHold } from "../src/services/dam/legal-hold.js";

const TENANT_ID = 1;

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fixture {
  stageDraft: number;
  stageReview: number;
  stageApproved: number;
  userAuthor: number;
  userReviewer: number;
  txForward: number;
  txSendBack: number;
  txApprove: number;
  documentId: number;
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

  const roleAuthor = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Author', 'author', '', 0)",
  )).lastInsertRowid);
  const roleReviewer = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Reviewer', 'medical-reviewer', '', 0)",
  )).lastInsertRowid);
  const userAuthor = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('a@h.com', 'x', 'Ann', 'active')",
  )).lastInsertRowid);
  const userReviewer = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('r@h.com', 'x', 'Rey', 'active')",
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAuthor, roleAuthor]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userReviewer, roleReviewer]);

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'HET', 24)",
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);

  const stage = async (name: string, slug: string, order: number, owner: number | null, esign = 0, code = 0) =>
    Number((await tdb.run(
      `INSERT INTO stages
         (lifecycle_id, name, slug, order_index, owner_role_id, requires_esignature, esign_meaning_required, issues_approval_code)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      [lifecycleId, name, slug, order, owner, esign, code],
    )).lastInsertRowid);
  const stageDraft = await stage("Draft", "draft", 0, roleAuthor);
  const stageReview = await stage("Review", "review", 1, roleReviewer);
  const stageApproved = await stage("Approved", "approved", 2, null, 1, 1);

  const transition = async (from: number, to: number, label: string, type: string, rc = 0, re = 0) =>
    Number((await tdb.run(
      `INSERT INTO transitions
         (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      [lifecycleId, from, to, label, type, rc, re],
    )).lastInsertRowid);
  const txForward = await transition(stageDraft, stageReview, "Submit", "forward");
  const txSendBack = await transition(stageReview, stageDraft, "Send Back", "send_back", 1);
  const txApprove = await transition(stageReview, stageApproved, "Approve", "forward", 0, 1);

  await tdb.run(
    "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, 'def', '{TENANT_PREFIX}-{SEQ:4}', 1, 0)",
    [objectTypeId],
  );

  const documentId = Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
     VALUES (?, ?, 'HET-2026-0001', 'Held doc', ?, ?)`,
    [objectTypeId, lifecycleId, stageReview, userAuthor],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{}', ?)`,
    [documentId, userAuthor],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);

  return { stageDraft, stageReview, stageApproved, userAuthor, userReviewer, txForward, txSendBack, txApprove, documentId };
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

async function placeHold(documentId: number, placedBy: number): Promise<number> {
  const holdId = await createLegalHold(appDb, TENANT_ID, {
    name: "Hetero v. Acme (2026)",
    reason: "Litigation discovery — preserve all promotional material for Brand X.",
    placedBy,
  });
  await addHoldItems(appDb, TENANT_ID, holdId, [{ itemType: "document", itemId: documentId }]);
  return holdId;
}

const signing: SigningContext = {
  meaning: "general",
  statementText: "I approve.",
  intent: "approve",
};

describe("legal hold blocks every workflow transition", () => {
  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  it("blocks a FORWARD transition and names the hold", async () => {
    await withFixture(async (ctx) => {
      await placeHold(ctx.documentId, ctx.userAuthor);
      await assert.rejects(
        () => performTransition(appDb, TENANT_ID, ctx.userReviewer, {
          documentId: ctx.documentId, transitionId: ctx.txApprove, signing,
        }),
        (e: Error) => {
          assert.ok(e instanceof LegalHoldError, `expected LegalHoldError, got ${e.name}`);
          assert.match(e.message, /Hetero v\. Acme \(2026\)/);
          assert.match(e.message, /Litigation discovery/);
          assert.match(e.message, /Contact your compliance officer/);
          return true;
        },
      );
      const doc = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.current_stage_id, ctx.stageReview, "document did not move");
    });
  });

  it("also blocks SEND-BACKS and rejections — a held document is frozen in both directions", async () => {
    await withFixture(async (ctx) => {
      await placeHold(ctx.documentId, ctx.userAuthor);
      await assert.rejects(
        () => performTransition(appDb, TENANT_ID, ctx.userReviewer, {
          documentId: ctx.documentId, transitionId: ctx.txSendBack, comment: "Please revise.",
        }),
        (e: Error) => e instanceof LegalHoldError,
      );
      const doc = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.current_stage_id, ctx.stageReview);
    });
  });

  it("fires BEFORE any other transition logic — no audit, signature or partial state is written", async () => {
    await withFixture(async (ctx) => {
      await placeHold(ctx.documentId, ctx.userAuthor);
      // An unauthorized user with an invalid transition id would normally trip
      // a different error first; the hold must outrank all of them.
      await assert.rejects(
        () => performTransition(appDb, TENANT_ID, ctx.userAuthor, {
          documentId: ctx.documentId, transitionId: 999_999,
        }),
        (e: Error) => e instanceof LegalHoldError,
      );
      const sigs = await ctx.tdb.all("SELECT id FROM esignatures WHERE document_id = ?", [ctx.documentId]);
      const txns = await ctx.tdb.all("SELECT id FROM document_transitions WHERE document_id = ?", [ctx.documentId]);
      const codes = await ctx.tdb.all("SELECT id FROM approval_codes WHERE document_id = ?", [ctx.documentId]);
      assert.equal(sigs.length, 0);
      assert.equal(txns.length, 0);
      assert.equal(codes.length, 0);
    });
  });

  it("transitions work again once the hold is released", async () => {
    await withFixture(async (ctx) => {
      const holdId = await placeHold(ctx.documentId, ctx.userAuthor);
      await assert.rejects(
        () => performTransition(appDb, TENANT_ID, ctx.userReviewer, {
          documentId: ctx.documentId, transitionId: ctx.txApprove, signing,
        }),
        (e: Error) => e instanceof LegalHoldError,
      );
      const changed = await releaseLegalHold(appDb, TENANT_ID, holdId, ctx.userAuthor, "matter closed");
      assert.equal(changed, 1);

      const res = await performTransition(appDb, TENANT_ID, ctx.userReviewer, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing,
      });
      assert.equal(res.toStageId, ctx.stageApproved);
      assert.ok(res.approvalCode);
    });
  });

  it("a hold on a DIFFERENT document does not block this one", async () => {
    await withFixture(async (ctx) => {
      const otherDocId = ctx.documentId + 1000;
      const holdId = await createLegalHold(appDb, TENANT_ID, {
        name: "Unrelated matter", reason: "Other brand", placedBy: ctx.userAuthor,
      });
      await appDb.run(
        "INSERT INTO legal_hold_items (tenant_id, legal_hold_id, item_type, item_id) VALUES (?, ?, 'document', ?)",
        [TENANT_ID, holdId, otherDocId],
      );
      const res = await performTransition(appDb, TENANT_ID, ctx.userReviewer, {
        documentId: ctx.documentId, transitionId: ctx.txApprove, signing,
      });
      assert.equal(res.toStageId, ctx.stageApproved);
    });
  });

  it("a RELEASED hold does not block anything", async () => {
    await withFixture(async (ctx) => {
      const holdId = await placeHold(ctx.documentId, ctx.userAuthor);
      await releaseLegalHold(appDb, TENANT_ID, holdId, ctx.userAuthor, null);
      const res = await performTransition(appDb, TENANT_ID, ctx.userReviewer, {
        documentId: ctx.documentId, transitionId: ctx.txSendBack, comment: "revise please",
      });
      assert.equal(res.toStageId, ctx.stageDraft);
    });
  });
});
