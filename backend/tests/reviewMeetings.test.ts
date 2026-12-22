import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture,
  makeDocument,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  ReviewMeetingError,
  addDocumentToAgenda,
  createMeeting,
  deleteMeeting,
  getMeeting,
  listAgenda,
  listMeetings,
  listMeetingsForDocument,
  removeDocumentFromAgenda,
  runBatchApproval,
  updateMeeting,
} from "../src/services/reviewMeeting.js";

// ---------------------------------------------------------------------------
// Review meetings / batch review — Roadmap #24.
//
// What would actually hurt:
//
//   1. THE AGENDA BECOMING A GRANT. Filing a document onto a shared agenda must
//      not make it readable, and reading an agenda must not enumerate documents
//      the caller could not have opened. Same rule binders follow.
//   2. BATCH APPROVAL NOT BEING THE REAL ENGINE. If this route reimplemented
//      any part of the transition, every compliance gate (roles, required
//      fields, Fair Balance, e-signature, the audit chain) would apply outside
//      a meeting and not inside one. The tests below prove it DELEGATES.
//   3. ONE BAD ROW ABORTING THE BATCH. bulkTransition is per-row independent;
//      a route that wrapped it in a transaction would silently lose that.
//   4. TENANT ISOLATION, as everywhere else.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

/** A draft document owned by the fixture's author, ready to be submitted. */
async function draftDoc(
  tdb: TenantDb, fx: InnovationFixture, title: string, createdBy?: number,
): Promise<number> {
  return makeDocument(tdb, fx, {
    title,
    stageId: fx.stages.draft,
    createdBy: createdBy ?? fx.users.author,
    brandId: fx.brands.alpha,
    documentTypeId: fx.contentTypes.brochure,
    targetCountry: "IN",
  });
}

/**
 * A document sitting at Brand Review — the batch-approval subject.
 *
 * Deliberately NOT a Draft document: exiting Draft trips the real
 * assets-and-claims-before-Draft-exit gate inside performTransition, which is
 * itself good evidence that the batch runs the real engine, but makes it a poor
 * fixture for asserting that a batch SUCCEEDS. Brand Review -> Medical Review
 * is an ordinary forward move.
 */
async function reviewDoc(
  tdb: TenantDb, fx: InnovationFixture, title: string, createdBy?: number,
): Promise<number> {
  return makeDocument(tdb, fx, {
    title,
    stageId: fx.stages.brandReview,
    createdBy: createdBy ?? fx.users.author,
    brandId: fx.brands.alpha,
    documentTypeId: fx.contentTypes.brochure,
    targetCountry: "IN",
  });
}

/**
 * A document the fixture's `author` genuinely CANNOT read.
 *
 * canRead grants on two paths that matter here: creator, and holder of the
 * current stage's owner_role_id. The fixture's Draft stage is owned by the
 * author role, so ANY Draft document is readable by `author` regardless of who
 * created it. Parking it at Regulatory Review (owned by the regulatory role)
 * and creating it as someone else closes both paths.
 */
async function invisibleToAuthor(
  tdb: TenantDb, fx: InnovationFixture, title: string,
): Promise<number> {
  return makeDocument(tdb, fx, {
    title,
    stageId: fx.stages.regulatoryReview,
    createdBy: fx.users.brandManager,
    brandId: fx.brands.alpha,
    documentTypeId: fx.contentTypes.brochure,
    targetCountry: "IN",
  });
}

// ---------------------------------------------------------------------------
describe("review meetings — CRUD and notes", () => {
  it("creates a meeting with a title, schedule and notes, and lists it with a count", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, {
        title: "MLR Committee — March",
        scheduled_at: "2026-03-12T09:30:00Z",
        notes: "Standing agenda: Alpha launch pack.",
        createdBy: ctx.users.admin,
      });
      assert.equal(m.title, "MLR Committee — March");
      assert.equal(m.notes, "Standing agenda: Alpha launch pack.");
      assert.ok(m.scheduled_at);

      const doc = await draftDoc(ctx.tdb, ctx, "Alpha Brochure");
      await addDocumentToAgenda(ctx.tdb, m.id, doc, ctx.users.admin);

      const list = await listMeetings(ctx.tdb);
      assert.equal(list.length, 1);
      assert.equal(Number(list[0]!.document_count), 1);
    });
  });

  it("allows an unscheduled meeting — you build the agenda before you book the room", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, {
        title: "Unscheduled backlog", scheduled_at: null, createdBy: ctx.users.admin,
      });
      assert.equal(m.scheduled_at, null);
    });
  });

  it("refuses a blank title and a malformed schedule rather than silently nulling it", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => createMeeting(ctx.tdb, { title: "   ", createdBy: ctx.users.admin }),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "title_required",
      );
      await assert.rejects(
        () => createMeeting(ctx.tdb, {
          title: "Ok", scheduled_at: "not-a-date", createdBy: ctx.users.admin,
        }),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "invalid_scheduled_at",
      );
    });
  });

  it("a notes-only save does not blank the title or the schedule", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, {
        title: "MLR Committee", scheduled_at: "2026-03-12T09:30:00Z",
        createdBy: ctx.users.admin,
      });
      const updated = await updateMeeting(ctx.tdb, m.id, { notes: "Quorum reached at 09:35." });
      assert.equal(updated.title, "MLR Committee");
      assert.ok(updated.scheduled_at);
      assert.equal(updated.notes, "Quorum reached at 09:35.");
    });
  });

  it("deleting a meeting takes its agenda but not the documents", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "Cancelled", createdBy: ctx.users.admin });
      const doc = await draftDoc(ctx.tdb, ctx, "Still Here");
      await addDocumentToAgenda(ctx.tdb, m.id, doc, ctx.users.admin);

      await deleteMeeting(ctx.tdb, m.id);
      assert.equal(await getMeeting(ctx.tdb, m.id), null);

      const stillThere = await ctx.tdb.get<{ id: number }>(
        "SELECT id FROM documents WHERE id = ?", [doc],
      );
      assert.ok(stillThere, "the document must outlive the meeting");
      const orphans = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM review_meeting_documents WHERE meeting_id = ?", [m.id],
      );
      assert.equal(orphans.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("review meetings — agenda", () => {
  it("adds, lists and removes agenda items, and treats a repeat add as a no-op", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "Agenda", createdBy: ctx.users.admin });
      const a = await draftDoc(ctx.tdb, ctx, "Doc A");
      const b = await draftDoc(ctx.tdb, ctx, "Doc B");

      await addDocumentToAgenda(ctx.tdb, m.id, a, ctx.users.admin);
      await addDocumentToAgenda(ctx.tdb, m.id, b, ctx.users.admin);
      // Repeat — must not create a second line item.
      await addDocumentToAgenda(ctx.tdb, m.id, a, ctx.users.admin);

      const agenda = await listAgenda(ctx.tdb, m.id, ctx.users.admin);
      assert.deepEqual(agenda.map((x) => x.document_id), [a, b]);
      assert.ok(agenda[0]!.document_number);
      assert.equal(agenda[0]!.current_stage_name, "Draft");

      await removeDocumentFromAgenda(ctx.tdb, m.id, a, ctx.users.admin);
      assert.deepEqual(
        (await listAgenda(ctx.tdb, m.id, ctx.users.admin)).map((x) => x.document_id), [b],
      );
    });
  });

  it("lists which meetings a document is on", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m1 = await createMeeting(ctx.tdb, { title: "March", createdBy: ctx.users.admin });
      const m2 = await createMeeting(ctx.tdb, { title: "April", createdBy: ctx.users.admin });
      const doc = await draftDoc(ctx.tdb, ctx, "Carried over");
      await addDocumentToAgenda(ctx.tdb, m1.id, doc, ctx.users.admin);
      await addDocumentToAgenda(ctx.tdb, m2.id, doc, ctx.users.admin);

      const meetings = await listMeetingsForDocument(ctx.tdb, doc);
      assert.deepEqual(meetings.map((x) => x.id).sort((p, q) => p - q), [m1.id, m2.id]);
    });
  });

  it("refuses to add a document the caller cannot read", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "Scoped", createdBy: ctx.users.admin });
      const doc = await draftDoc(ctx.tdb, ctx, "Not yours");

      // `outsider` holds only the Viewer role, which this fixture grants no
      // stage permission and no brand scope.
      await assert.rejects(
        () => addDocumentToAgenda(ctx.tdb, m.id, doc, ctx.users.outsider),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "document_not_readable",
      );
      assert.equal((await listAgenda(ctx.tdb, m.id, ctx.users.admin)).length, 0);

      // …and the positive case, so the above cannot be passing trivially.
      await addDocumentToAgenda(ctx.tdb, m.id, doc, ctx.users.author);
      assert.equal((await listAgenda(ctx.tdb, m.id, ctx.users.admin)).length, 1);
    });
  });

  it("an agenda never surfaces a document the reader could not open directly", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "Mixed", createdBy: ctx.users.admin });
      const authorsDoc = await draftDoc(ctx.tdb, ctx, "Author's", ctx.users.author);
      const othersDoc = await invisibleToAuthor(ctx.tdb, ctx, "Regulatory's");
      await addDocumentToAgenda(ctx.tdb, m.id, authorsDoc, ctx.users.admin);
      await addDocumentToAgenda(ctx.tdb, m.id, othersDoc, ctx.users.admin);

      // The admin sees the whole agenda…
      assert.equal((await listAgenda(ctx.tdb, m.id, ctx.users.admin)).length, 2);
      // …the author sees only what they could have opened anyway. Filing did
      // not grant them anything.
      const authorView = await listAgenda(ctx.tdb, m.id, ctx.users.author);
      assert.deepEqual(authorView.map((x) => x.document_id), [authorsDoc]);
      // …and the outsider sees nothing at all.
      assert.equal((await listAgenda(ctx.tdb, m.id, ctx.users.outsider)).length, 0);
    });
  });

  it("refuses agenda operations on a meeting that does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const doc = await draftDoc(ctx.tdb, ctx, "Doc");
      await assert.rejects(
        () => addDocumentToAgenda(ctx.tdb, 99_999_999, doc, ctx.users.admin),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "meeting_not_found",
      );
      await assert.rejects(
        () => listAgenda(ctx.tdb, 99_999_999, ctx.users.admin),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "meeting_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("review meetings — batch approval delegates to bulkTransition", () => {
  it("moves every agenda document through its real transition", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "March MLR", createdBy: ctx.users.brandManager });
      const a = await reviewDoc(ctx.tdb, ctx, "Doc A");
      const b = await reviewDoc(ctx.tdb, ctx, "Doc B");
      await addDocumentToAgenda(ctx.tdb, m.id, a, ctx.users.brandManager);
      await addDocumentToAgenda(ctx.tdb, m.id, b, ctx.users.brandManager);

      const result = await runBatchApproval(ctx.db, TENANT_ID, ctx.users.brandManager, m.id, {
        targetStageId: ctx.stages.medicalReview,
        comment: "Approved at the March committee.",
        assignedUserId: ctx.users.medical,
      });

      assert.equal(result.meeting_id, m.id);
      assert.deepEqual(result.requested_ids.sort((p, q) => p - q), [a, b].sort((p, q) => p - q));
      assert.equal(result.failed, 0, JSON.stringify(result.errors));
      assert.equal(result.succeeded, 2);

      // The REAL engine ran: the stage actually moved, and a
      // document_transitions row exists — which is what proves this is not a
      // reimplementation that only updated current_stage_id.
      for (const id of [a, b]) {
        const doc = await ctx.tdb.get<{ current_stage_id: number }>(
          "SELECT current_stage_id FROM documents WHERE id = ?", [id],
        );
        assert.equal(doc!.current_stage_id, ctx.stages.medicalReview);

        const transitions = await ctx.tdb.all<{ from_stage_id: number; to_stage_id: number }>(
          "SELECT from_stage_id, to_stage_id FROM document_transitions WHERE document_id = ?", [id],
        );
        assert.equal(transitions.length, 1);
        assert.equal(transitions[0]!.from_stage_id, ctx.stages.brandReview);
        assert.equal(transitions[0]!.to_stage_id, ctx.stages.medicalReview);
      }
    });
  });

  it("a bad row does not abort the others — per-row independence is preserved", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "Mixed batch", createdBy: ctx.users.brandManager });
      const good = await reviewDoc(ctx.tdb, ctx, "Good");
      // A document ALREADY at the target stage. bulkTransition answers
      // `already_in_target_stage` (409) for it and carries on.
      const bad = await makeDocument(ctx.tdb, ctx, {
        title: "Already there", stageId: ctx.stages.medicalReview, createdBy: ctx.users.brandManager,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
      });
      await addDocumentToAgenda(ctx.tdb, m.id, bad, ctx.users.brandManager);
      await addDocumentToAgenda(ctx.tdb, m.id, good, ctx.users.brandManager);

      const result = await runBatchApproval(ctx.db, TENANT_ID, ctx.users.brandManager, m.id, {
        targetStageId: ctx.stages.medicalReview,
        assignedUserId: ctx.users.medical,
      });

      assert.equal(result.succeeded, 1);
      assert.equal(result.failed, 1);
      assert.deepEqual(result.succeeded_ids, [good]);
      assert.equal(result.errors.length, 1);
      assert.equal(result.errors[0]!.document_id, bad);
      assert.equal(result.errors[0]!.error, "already_in_target_stage");
      assert.equal(result.errors[0]!.status, 409);

      // The good one really moved, despite the bad one being processed FIRST.
      const doc = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [good],
      );
      assert.equal(doc!.current_stage_id, ctx.stages.medicalReview);
    });
  });

  it("refuses an empty agenda rather than reporting a vacuously successful batch", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "Empty", createdBy: ctx.users.brandManager });
      await assert.rejects(
        () => runBatchApproval(ctx.db, TENANT_ID, ctx.users.brandManager, m.id, {
          targetStageId: ctx.stages.medicalReview,
        }),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "agenda_empty",
      );
    });
  });

  it("operates only on the agenda documents the CALLER can see", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await createMeeting(ctx.tdb, { title: "Scoped batch", createdBy: ctx.users.admin });
      const visible = await reviewDoc(ctx.tdb, ctx, "Visible to Brand Manager");
      // At Regulatory Review, created by the author: the Brand Manager is
      // neither its creator nor the holder of its stage's owner role.
      const hidden = await makeDocument(ctx.tdb, ctx, {
        title: "Not the Brand Manager's", stageId: ctx.stages.regulatoryReview,
        createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure,
      });
      await addDocumentToAgenda(ctx.tdb, m.id, visible, ctx.users.admin);
      await addDocumentToAgenda(ctx.tdb, m.id, hidden, ctx.users.admin);

      const result = await runBatchApproval(ctx.db, TENANT_ID, ctx.users.brandManager, m.id, {
        targetStageId: ctx.stages.medicalReview,
        assignedUserId: ctx.users.medical,
      });

      // Only the document this caller can see was even submitted — the other is
      // not in requested_ids at all, so a reviewer cannot transition material
      // they could not open just because somebody agenda'd it.
      assert.deepEqual(result.requested_ids, [visible]);

      const untouched = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [hidden],
      );
      assert.equal(untouched!.current_stage_id, ctx.stages.regulatoryReview);
    });
  });

  it("refuses a batch on a meeting that does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => runBatchApproval(ctx.db, TENANT_ID, ctx.users.author, 99_999_999, {
          targetStageId: ctx.stages.brandReview,
        }),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "meeting_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("review meetings — tenant isolation", () => {
  it("never lists another tenant's meetings or agenda", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);
      const otherUser = Number((await otdb.run(
        "INSERT INTO users (email, password_hash, name, status) VALUES ('x@other.test', 'x', 'X', 'active')",
      )).lastInsertRowid);

      const ours = await createMeeting(ctx.tdb, { title: "Ours", createdBy: ctx.users.admin });
      const doc = await draftDoc(ctx.tdb, ctx, "Our doc");
      await addDocumentToAgenda(ctx.tdb, ours.id, doc, ctx.users.admin);

      const theirs = await createMeeting(otdb, { title: "Theirs", createdBy: otherUser });

      assert.deepEqual((await listMeetings(ctx.tdb)).map((x) => x.title), ["Ours"]);
      assert.deepEqual((await listMeetings(otdb)).map((x) => x.title), ["Theirs"]);

      // Our meeting id is simply not found from the other tenant's context.
      assert.equal(await getMeeting(otdb, ours.id), null);
      await assert.rejects(
        () => listAgenda(otdb, ours.id, otherUser),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "meeting_not_found",
      );
      // And theirs is not found from ours.
      assert.equal(await getMeeting(ctx.tdb, theirs.id), null);
    });
  });

  it("cannot agenda another tenant's document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);
      const otherUser = Number((await otdb.run(
        "INSERT INTO users (email, password_hash, name, status) VALUES ('x@other.test', 'x', 'X', 'active')",
      )).lastInsertRowid);
      const otherOt = Number((await otdb.run(
        "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'OTH', 24)",
      )).lastInsertRowid);
      const otherLc = Number((await otdb.run(
        "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
        [otherOt],
      )).lastInsertRowid);
      const otherStage = Number((await otdb.run(
        "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)",
        [otherLc],
      )).lastInsertRowid);
      const otherDoc = Number((await otdb.run(
        `INSERT INTO documents
           (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
         VALUES (?, ?, 'OTH-0001', 'Their Brochure', ?, ?)`,
        [otherOt, otherLc, otherStage, otherUser],
      )).lastInsertRowid);

      const ours = await createMeeting(ctx.tdb, { title: "Ours", createdBy: ctx.users.admin });

      // not_found, not forbidden: the tenantDb predicate means the row does not
      // exist as far as this tenant is concerned, which leaks nothing.
      await assert.rejects(
        () => addDocumentToAgenda(ctx.tdb, ours.id, otherDoc, ctx.users.admin),
        (e: unknown) => e instanceof ReviewMeetingError && e.code === "document_not_found",
      );
      assert.equal((await listAgenda(ctx.tdb, ours.id, ctx.users.admin)).length, 0);
    });
  });
});
