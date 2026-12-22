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
  EVENT_TYPES,
  EventError,
  addDocumentToEvent,
  createEvent,
  deleteEvent,
  getEvent,
  getEventReadiness,
  listEventContent,
  listEvents,
  listEventsForDocument,
  removeDocumentFromEvent,
  updateEvent,
} from "../src/services/events.js";

// ---------------------------------------------------------------------------
// Events management — Roadmap #103.
//
// What is worth pinning:
//
//   1. THE BUNDLE IS NOT A GRANT. An event's content list must not become a way
//      to hand somebody a pointer to material they cannot open, nor a way to
//      enumerate the library by probing which document ids are accepted. This
//      is the same rule binders and review meetings follow and the one most
//      likely to be quietly lost in a refactor.
//   2. THE DATES ARE REAL DATES. start/end are `date`, not instants, because a
//      congress runs on days in its own city. Accepting an ISO timestamp would
//      shift the date by one in half the world, and an end before a start would
//      silently break every "what is running now" query.
//   3. NO SECOND APPROVAL PATH. Linking a document to an event changes nothing
//      about that document. The readiness summary is a READ over the same
//      stages.issues_approval_code flag the rest of the system uses — a report,
//      never a gate.
//   4. TENANT ISOLATION, on both the event and the link table.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

async function congress(
  tdb: TenantDb,
  ctx: InnovationFixture,
  over: Record<string, unknown> = {},
) {
  return createEvent(tdb, {
    name: "ESC 2027",
    event_type: "congress",
    start_date: "2027-08-28",
    end_date: "2027-08-31",
    location: "Amsterdam",
    createdBy: ctx.users.admin,
    ...over,
  });
}

/** A document the given user can read, at the given stage. */
async function doc(
  tdb: TenantDb,
  ctx: InnovationFixture,
  opts: { title: string; stageId?: number; brandId?: number | null; createdBy?: number },
): Promise<number> {
  return makeDocument(tdb, ctx, {
    title: opts.title,
    stageId: opts.stageId ?? ctx.stages.draft,
    createdBy: opts.createdBy ?? ctx.users.author,
    brandId: opts.brandId === undefined ? ctx.brands.alpha : opts.brandId,
    moleculeId: ctx.molecules.alpha,
    therapyAreaId: ctx.therapyAreas.cardio,
    documentTypeId: ctx.contentTypes.brochure,
  });
}

// ---------------------------------------------------------------------------
describe("events — CRUD", () => {
  it("creates a congress with its dates, venue and default status", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      assert.equal(e.name, "ESC 2027");
      assert.equal(e.event_type, "congress");
      // Dates come back as plain YYYY-MM-DD, not as an instant: the column is
      // `date`, and rendering it as a timestamp would reintroduce exactly the
      // timezone question the column type exists to avoid.
      assert.equal(e.start_date, "2027-08-28");
      assert.equal(e.end_date, "2027-08-31");
      assert.equal(e.location, "Amsterdam");
      // A newly-recorded event has not happened yet.
      assert.equal(e.status, "planned");
      assert.equal(e.created_by, ctx.users.admin);
    });
  });

  it("accepts every event type the roadmap names and the vocabulary offers", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // 'congress' and 'advisory_board' are the two the roadmap line names;
      // the rest exist so the CHECK never blocks somebody recording a real
      // event. All six must actually be storable — a constraint that disagrees
      // with the exported vocabulary is a runtime 500, not a validation error.
      assert.ok(EVENT_TYPES.includes("congress"));
      assert.ok(EVENT_TYPES.includes("advisory_board"));
      for (const [i, type] of EVENT_TYPES.entries()) {
        const e = await congress(ctx.tdb, ctx, { name: `Event ${i}`, event_type: type });
        assert.equal(e.event_type, type);
      }
    });
  });

  it("refuses an unknown event type and an unknown status", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => congress(ctx.tdb, ctx, { event_type: "webinar" }),
        (e: unknown) => e instanceof EventError && e.code === "invalid_event_type",
      );
      await assert.rejects(
        () => congress(ctx.tdb, ctx, { name: "X", status: "approved" }),
        (e: unknown) => e instanceof EventError && e.code === "invalid_status",
      );
    });
  });

  it("refuses a date that is not a plain calendar day, and an end before the start", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // An instant would force a timezone decision the business fact does not
      // contain — a congress runs on days, in its own city.
      await assert.rejects(
        () => congress(ctx.tdb, ctx, { start_date: "2027-08-28T09:00:00Z" }),
        (e: unknown) => e instanceof EventError && e.code === "invalid_start_date",
      );
      // 31 September is not a day.
      await assert.rejects(
        () => congress(ctx.tdb, ctx, { name: "A", start_date: "2027-09-31" }),
        (e: unknown) => e instanceof EventError && e.code === "invalid_start_date",
      );
      await assert.rejects(
        () => congress(ctx.tdb, ctx, { name: "B", start_date: "2027-08-28", end_date: "2027-08-01" }),
        (e: unknown) => e instanceof EventError && e.code === "end_before_start",
      );
    });
  });

  it("allows a one-day event with no end date", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx, {
        name: "Cardio Advisory Board",
        event_type: "advisory_board",
        end_date: null,
      });
      assert.equal(e.end_date, null);
      assert.equal(e.event_type, "advisory_board");
    });
  });

  it("refuses a duplicate name rather than surfacing a constraint violation", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await congress(ctx.tdb, ctx);
      await assert.rejects(
        () => congress(ctx.tdb, ctx),
        (e: unknown) => e instanceof EventError && e.code === "duplicate_name",
      );
    });
  });

  it("patches only what is supplied — a status change cannot blank the venue", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      const updated = await updateEvent(ctx.tdb, e.id, { status: "active" });
      assert.equal(updated.status, "active");
      assert.equal(updated.location, "Amsterdam");
      assert.equal(updated.start_date, "2027-08-28");
      assert.equal(updated.name, "ESC 2027");
    });
  });

  it("re-checks the date order against the RESOLVED pair, not just the supplied field", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      // Moving the START past an untouched END is how this is actually violated
      // in practice — validating only the supplied field would let it through.
      await assert.rejects(
        () => updateEvent(ctx.tdb, e.id, { start_date: "2027-12-01" }),
        (err: unknown) => err instanceof EventError && err.code === "end_before_start",
      );
      const unchanged = await getEvent(ctx.tdb, e.id);
      assert.equal(unchanged!.start_date, "2027-08-28");
    });
  });

  it("lists events newest-first and filters by status and type", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await congress(ctx.tdb, ctx, { name: "Old Congress", start_date: "2026-01-10", end_date: "2026-01-12" });
      await congress(ctx.tdb, ctx, { name: "Next Congress", start_date: "2027-06-01", end_date: "2027-06-03" });
      await congress(ctx.tdb, ctx, {
        name: "Board", event_type: "advisory_board", start_date: "2027-03-01",
        end_date: null, status: "completed",
      });

      const all = await listEvents(ctx.tdb);
      assert.deepEqual(all.map((e) => e.name), ["Next Congress", "Board", "Old Congress"]);
      assert.deepEqual(
        (await listEvents(ctx.tdb, { eventType: "advisory_board" })).map((e) => e.name),
        ["Board"],
      );
      assert.deepEqual(
        (await listEvents(ctx.tdb, { status: "completed" })).map((e) => e.name),
        ["Board"],
      );
      assert.deepEqual(
        (await listEvents(ctx.tdb, { search: "congress" })).map((e) => e.name),
        ["Next Congress", "Old Congress"],
      );
    });
  });

  it("deletes a cancelled event and its bundle, leaving the documents alone", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      const d = await doc(ctx.tdb, ctx, { title: "Booth Panel" });
      await addDocumentToEvent(ctx.tdb, e.id, d, ctx.users.admin);

      await deleteEvent(ctx.tdb, e.id);

      assert.equal(await getEvent(ctx.tdb, e.id), null);
      const links = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM event_documents WHERE event_id = ?", [e.id],
      );
      assert.equal(links.length, 0);
      // An event is an occurrence, not a filing location: it takes its list
      // with it, and the DOCUMENTS survive on their own terms.
      const stillThere = await ctx.tdb.get<{ id: number }>(
        "SELECT id FROM documents WHERE id = ?", [d],
      );
      assert.ok(stillThere);
    });
  });

  it("refuses to update or delete an event that does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => updateEvent(ctx.tdb, 999_999, { status: "active" }),
        (e: unknown) => e instanceof EventError && e.code === "event_not_found",
      );
      await assert.rejects(
        () => deleteEvent(ctx.tdb, 999_999),
        (e: unknown) => e instanceof EventError && e.code === "event_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("events — document association", () => {
  it("adds documents, preserves add order, and records the role", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      const booth = await doc(ctx.tdb, ctx, { title: "Booth Panel" });
      const deck = await doc(ctx.tdb, ctx, { title: "Symposium Deck" });

      await addDocumentToEvent(ctx.tdb, e.id, booth, ctx.users.admin, "booth panel");
      await addDocumentToEvent(ctx.tdb, e.id, deck, ctx.users.admin, "slide deck");

      const content = await listEventContent(ctx.tdb, e.id, ctx.users.admin);
      assert.deepEqual(content.map((c) => c.title), ["Booth Panel", "Symposium Deck"]);
      assert.deepEqual(content.map((c) => c.role), ["booth panel", "slide deck"]);
      assert.equal(content[0]!.added_by, ctx.users.admin);

      const listed = await listEvents(ctx.tdb);
      assert.equal(Number(listed[0]!.document_count), 2);
    });
  });

  it("adding the same document twice is a no-op, not a second line item", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      const d = await doc(ctx.tdb, ctx, { title: "Invitation" });
      await addDocumentToEvent(ctx.tdb, e.id, d, ctx.users.admin, "invite");
      await addDocumentToEvent(ctx.tdb, e.id, d, ctx.users.admin);
      const content = await listEventContent(ctx.tdb, e.id, ctx.users.admin);
      assert.equal(content.length, 1);
      // Re-adding without a role leaves the recorded role alone rather than
      // blanking it — COALESCE in the ON CONFLICT clause.
      assert.equal(content[0]!.role, "invite");

      // Re-adding WITH a role updates it: "actually, it's the booth panel".
      await addDocumentToEvent(ctx.tdb, e.id, d, ctx.users.admin, "booth panel");
      const after = await listEventContent(ctx.tdb, e.id, ctx.users.admin);
      assert.equal(after.length, 1);
      assert.equal(after[0]!.role, "booth panel");
    });
  });

  it("removes a document from the bundle", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      const a = await doc(ctx.tdb, ctx, { title: "A" });
      const b = await doc(ctx.tdb, ctx, { title: "B" });
      await addDocumentToEvent(ctx.tdb, e.id, a, ctx.users.admin);
      await addDocumentToEvent(ctx.tdb, e.id, b, ctx.users.admin);

      await removeDocumentFromEvent(ctx.tdb, e.id, a, ctx.users.admin);
      const content = await listEventContent(ctx.tdb, e.id, ctx.users.admin);
      assert.deepEqual(content.map((c) => c.title), ["B"]);
    });
  });

  it("answers which events a document is going to", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const esc = await congress(ctx.tdb, ctx);
      const board = await congress(ctx.tdb, ctx, {
        name: "Cardio Advisory Board", event_type: "advisory_board",
        start_date: "2027-10-01", end_date: null,
      });
      const d = await doc(ctx.tdb, ctx, { title: "Shared Deck" });
      await addDocumentToEvent(ctx.tdb, esc.id, d, ctx.users.admin, "slide deck");
      await addDocumentToEvent(ctx.tdb, board.id, d, ctx.users.admin, "pre-read");

      const events = await listEventsForDocument(ctx.tdb, d);
      assert.deepEqual(events.map((e) => e.name), ["Cardio Advisory Board", "ESC 2027"]);
      assert.deepEqual(events.map((e) => e.role), ["pre-read", "slide deck"]);
    });
  });

  it("refuses a document that does not exist, and an event that does not", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      await assert.rejects(
        () => addDocumentToEvent(ctx.tdb, e.id, 999_999, ctx.users.admin),
        (err: unknown) => err instanceof EventError && err.code === "document_not_found",
      );
      const d = await doc(ctx.tdb, ctx, { title: "Orphan" });
      await assert.rejects(
        () => addDocumentToEvent(ctx.tdb, 999_999, d, ctx.users.admin),
        (err: unknown) => err instanceof EventError && err.code === "event_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("events — document association respects visibility", () => {
  it("refuses to add a document the caller cannot read", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      // The outsider holds only the `viewer` role, is scoped to no brand and
      // authored nothing — canRead says no. An event bundle must not be a way
      // to hand them a pointer to material they cannot open.
      const hidden = await doc(ctx.tdb, ctx, { title: "Confidential Deck" });
      await assert.rejects(
        () => addDocumentToEvent(ctx.tdb, e.id, hidden, ctx.users.outsider),
        (err: unknown) => err instanceof EventError && err.code === "document_not_readable",
      );
      // Nothing was linked.
      const links = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM event_documents WHERE event_id = ?", [e.id],
      );
      assert.equal(links.length, 0);
    });
  });

  it("filters the bundle to what the reader may open, rather than refusing the event", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      // One document the outsider authored (so canRead allows it) and one they
      // did not. A shared event that refused the whole list would be unusable;
      // one that showed everything would be a way to enumerate the library.
      const theirs = await doc(ctx.tdb, ctx, {
        title: "Their Own Draft", createdBy: ctx.users.outsider,
      });
      const other = await doc(ctx.tdb, ctx, { title: "Somebody Else's" });
      await addDocumentToEvent(ctx.tdb, e.id, theirs, ctx.users.admin);
      await addDocumentToEvent(ctx.tdb, e.id, other, ctx.users.admin);

      const adminView = await listEventContent(ctx.tdb, e.id, ctx.users.admin);
      assert.equal(adminView.length, 2);

      const outsiderView = await listEventContent(ctx.tdb, e.id, ctx.users.outsider);
      assert.deepEqual(outsiderView.map((c) => c.title), ["Their Own Draft"]);
    });
  });

  it("refuses to remove a document the caller cannot read", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      const hidden = await doc(ctx.tdb, ctx, { title: "Confidential Deck" });
      await addDocumentToEvent(ctx.tdb, e.id, hidden, ctx.users.admin);

      // Otherwise removal is an oracle: try an id, see whether anything
      // happened, learn that the document exists and is on this event.
      await assert.rejects(
        () => removeDocumentFromEvent(ctx.tdb, e.id, hidden, ctx.users.outsider),
        (err: unknown) => err instanceof EventError && err.code === "document_not_readable",
      );
      const content = await listEventContent(ctx.tdb, e.id, ctx.users.admin);
      assert.equal(content.length, 1);
    });
  });

  it("the readiness summary counts only what the caller may see, and never gates anything", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const e = await congress(ctx.tdb, ctx);
      const approved = await doc(ctx.tdb, ctx, {
        title: "Approved Panel", stageId: ctx.stages.approved,
      });
      const inReview = await doc(ctx.tdb, ctx, {
        title: "Draft Deck", stageId: ctx.stages.medicalReview,
      });
      await addDocumentToEvent(ctx.tdb, e.id, approved, ctx.users.admin);
      await addDocumentToEvent(ctx.tdb, e.id, inReview, ctx.users.admin);

      // is_approved is READ from stages.issues_approval_code — the same fact
      // distribution's eligibility SQL reads — so "is the bundle ready" cannot
      // drift from what the rest of the system means by approved.
      const summary = await getEventReadiness(ctx.tdb, e.id, ctx.users.admin);
      assert.deepEqual(summary, { total: 2, approved: 1, pending: 1 });

      // And a NOT-approved document was still linkable: this is a report, not
      // a gate. Event content runs through the tenant's ordinary MLR workflow;
      // a second approval path for "event content" would mean material shipped
      // to a congress had cleared a different bar from the same material
      // shipped anywhere else.
      const content = await listEventContent(ctx.tdb, e.id, ctx.users.admin);
      assert.equal(content.length, 2);
      assert.equal(Number(content.find((c) => c.title === "Draft Deck")!.is_approved), 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("events — tenant isolation", () => {
  it("one tenant's events are invisible to another", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const mine = await congress(ctx.tdb, ctx);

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
      const theirs = await createEvent(otdb, {
        name: "Their Congress", event_type: "congress",
        start_date: "2027-05-01", createdBy: otherUser,
      });

      // Names collide across tenants without a problem — UNIQUE is
      // (tenant_id, name), not (name).
      await createEvent(otdb, {
        name: "ESC 2027", event_type: "congress",
        start_date: "2027-08-28", createdBy: otherUser,
      });

      assert.deepEqual((await listEvents(ctx.tdb)).map((e) => e.name), ["ESC 2027"]);
      assert.equal(await getEvent(ctx.tdb, theirs.id), null);
      assert.equal(await getEvent(otdb, mine.id), null);
      assert.equal(
        (await listEvents(otdb)).length, 2,
      );
    });
  });

  it("a document cannot be linked to another tenant's event, or vice versa", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const mine = await congress(ctx.tdb, ctx);
      const myDoc = await doc(ctx.tdb, ctx, { title: "My Panel" });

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
         VALUES (?, ?, 'OTH-0001', 'Their Panel', ?, ?)`,
        [otherOt, otherLc, otherStage, otherUser],
      )).lastInsertRowid);
      const theirEvent = await createEvent(otdb, {
        name: "Their Congress", event_type: "congress",
        start_date: "2027-05-01", createdBy: otherUser,
      });

      // The refusal is not_found, not forbidden: through the wrapper the row
      // does not exist as far as this tenant is concerned, which is the correct
      // thing to leak (nothing).
      await assert.rejects(
        () => addDocumentToEvent(ctx.tdb, mine.id, otherDoc, ctx.users.admin),
        (e: unknown) => e instanceof EventError && e.code === "document_not_found",
      );
      await assert.rejects(
        () => addDocumentToEvent(ctx.tdb, theirEvent.id, myDoc, ctx.users.admin),
        (e: unknown) => e instanceof EventError && e.code === "event_not_found",
      );
      await assert.rejects(
        () => addDocumentToEvent(otdb, theirEvent.id, myDoc, otherUser),
        (e: unknown) => e instanceof EventError && e.code === "document_not_found",
      );

      const links = await ctx.db.all<{ id: number }>("SELECT id FROM event_documents");
      assert.equal(links.length, 0);
    });
  });

  it("listEventsForDocument never returns another tenant's event", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const mine = await congress(ctx.tdb, ctx);
      const myDoc = await doc(ctx.tdb, ctx, { title: "My Panel" });
      await addDocumentToEvent(ctx.tdb, mine.id, myDoc, ctx.users.admin);

      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);

      // Asking tenant 2 about tenant 1's document id returns nothing, rather
      // than the event that really does reference that id.
      assert.deepEqual(await listEventsForDocument(otdb, myDoc), []);
      assert.equal((await listEventsForDocument(ctx.tdb, myDoc)).length, 1);
    });
  });
});
