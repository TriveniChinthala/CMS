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
  PiLinkError,
  propagatePiChange,
  setDocumentPiLink,
} from "../src/services/piPropagation.js";
import { TEMPLATE_REGISTRY } from "../src/services/notifications.js";
import { buildPushPayload } from "../src/services/pushNotifications.js";

// ---------------------------------------------------------------------------
// Parent-child document notifications on PI update — Roadmap #22.
//
// The things that would actually hurt:
//
//   1. UNDER-FLAGGING. A document whose label changed and was NOT flagged is
//      material still in the field against a label that no longer exists. That
//      is the compliance failure this feature exists to prevent.
//   2. OVER-FLAGGING. Flagging documents that reference a DIFFERENT PI, or that
//      belong to another tenant, destroys trust in the flag — and a flag nobody
//      believes is the same as no flag.
//   3. THE SUPERSEDE CASE SPECIFICALLY. Documents still pointing at the OLD id
//      are the ones that most need attention. Matching only the new id would
//      flag nobody, which is the silent-failure mode.
//   4. THE DURABLE STATE. A notification with no queryable record means the
//      backlog cannot be worked. The flag has to survive on the row.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

async function makePi(
  tdb: TenantDb,
  opts: { version: string; brandId?: number | null; supersedes?: number | null; country?: string },
): Promise<number> {
  return Number((await tdb.run(
    `INSERT INTO pi_documents (brand_id, country_code, version, effective_date, supersedes_pi_id, status)
     VALUES (?, ?, ?, '2026-01-01', ?, 'active')`,
    [opts.brandId ?? null, opts.country ?? "IN", opts.version, opts.supersedes ?? null],
  )).lastInsertRowid);
}

async function docOnPi(
  tdb: TenantDb,
  fx: InnovationFixture,
  piId: number | null,
  title = "Promo Material",
): Promise<number> {
  const id = await makeDocument(tdb, fx, {
    title,
    stageId: fx.stages.approved,
    createdBy: fx.users.author,
    brandId: fx.brands.alpha,
    documentTypeId: fx.contentTypes.brochure,
    targetCountry: "IN",
    approvedAt: "2026-02-01 09:00:00",
  });
  if (piId != null) {
    await tdb.run("UPDATE documents SET pi_document_id = ? WHERE id = ?", [piId, id]);
  }
  return id;
}

interface FlagState {
  needs_re_review: number;
  re_review_reason: string | null;
  needs_pi_rereview_since: string | null;
}

async function flagOf(tdb: TenantDb, docId: number): Promise<FlagState> {
  return (await tdb.get<FlagState>(
    "SELECT needs_re_review, re_review_reason, needs_pi_rereview_since FROM documents WHERE id = ?",
    [docId],
  ))!;
}

// ---------------------------------------------------------------------------
describe("PI update cascade — the event type", () => {
  it("is its own EventType, not a second meaning for rereview_due", () => {
    const keys = TEMPLATE_REGISTRY.map((t) => t.key);
    assert.ok(keys.includes("pi_updated_rereview"));
    // Both still exist and are distinct. Collapsing them would make a
    // label-change cascade indistinguishable from a calendar re-review to every
    // webhook subscriber and every tenant-admin template override.
    assert.ok(keys.includes("rereview_due"));
    assert.notEqual(
      TEMPLATE_REGISTRY.find((t) => t.key === "pi_updated_rereview")!.label,
      TEMPLATE_REGISTRY.find((t) => t.key === "rereview_due")!.label,
    );
  });

  it("has its own push copy rather than falling through to the generic text", () => {
    const payload = buildPushPayload({
      eventType: "pi_updated_rereview",
      documentId: 1,
      context: { document_number: "HET-2026-0001" },
    });
    assert.equal(payload.title, "Prescribing Information updated");
    assert.match(payload.body, /HET-2026-0001/);
    assert.match(payload.body, /Prescribing Information/);
    // The generic fallback would be the app name — proof the key is registered.
    assert.notEqual(payload.title, "Sciagen CMS");
  });
});

// ---------------------------------------------------------------------------
describe("PI update cascade — in-place edit", () => {
  it("flags exactly the documents referencing the edited PI", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const piA = await makePi(ctx.tdb, { version: "3.0", brandId: ctx.brands.alpha });
      const piB = await makePi(ctx.tdb, { version: "1.0", brandId: ctx.brands.beta });

      const onA1 = await docOnPi(ctx.tdb, ctx, piA, "Alpha Brochure");
      const onA2 = await docOnPi(ctx.tdb, ctx, piA, "Alpha Detail Aid");
      const onB = await docOnPi(ctx.tdb, ctx, piB, "Beta Brochure");
      const onNone = await docOnPi(ctx.tdb, ctx, null, "Unlinked Leaflet");

      const result = await propagatePiChange(ctx.db, TENANT_ID, {
        piDocumentId: piA,
        trigger: "edited",
        actorUserId: ctx.users.medical,
      });

      assert.deepEqual(result.flagged.map((d) => d.id).sort((a, b) => a - b), [onA1, onA2]);

      for (const id of [onA1, onA2]) {
        const f = await flagOf(ctx.tdb, id);
        assert.equal(f.needs_re_review, 1);
        assert.ok(f.needs_pi_rereview_since, "expected a PI-rereview timestamp");
        assert.match(f.re_review_reason!, /Prescribing Information/);
        assert.match(f.re_review_reason!, /updated/);
      }
      // And nobody else moved.
      for (const id of [onB, onNone]) {
        const f = await flagOf(ctx.tdb, id);
        assert.equal(f.needs_re_review, 0, `document ${id} should not have been flagged`);
        assert.equal(f.needs_pi_rereview_since, null);
      }
    });
  });

  it("does nothing at all when the PI has no referencing documents", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const orphanPi = await makePi(ctx.tdb, { version: "1.0", brandId: ctx.brands.alpha });
      const unrelated = await docOnPi(ctx.tdb, ctx, null, "Unrelated");

      const result = await propagatePiChange(ctx.db, TENANT_ID, {
        piDocumentId: orphanPi,
        trigger: "edited",
        actorUserId: ctx.users.medical,
      });

      assert.equal(result.flagged.length, 0);
      // No recipients means no notification — which also means no webhook fan-out
      // telling an external system that material needs re-review when none does.
      assert.equal(result.notifiedUserIds.length, 0);
      assert.equal((await flagOf(ctx.tdb, unrelated)).needs_re_review, 0);

      // email_log is what sendNotification writes per recipient, keyed by
      // event_type — the observable proof that no notification was dispatched.
      // (in_app_notifications.type is a coarse category enum, not the EventType,
      // and is written by createNotification, which this cascade does not use —
      // matching the claim-withdrawal cascade it is modelled on.)
      const sent = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM email_log WHERE event_type = ?", ["pi_updated_rereview"],
      );
      assert.equal(sent.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("PI update cascade — supersede", () => {
  it("flags documents still pointing at the OLD, now-superseded id", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const oldPi = await makePi(ctx.tdb, { version: "3.0", brandId: ctx.brands.alpha });
      const stale = await docOnPi(ctx.tdb, ctx, oldPi, "Still on v3");

      // A new version supersedes it. `stale` has NOT been re-pointed — that is
      // precisely the document somebody has to look at.
      const newPi = await makePi(ctx.tdb, {
        version: "4.0", brandId: ctx.brands.alpha, supersedes: oldPi,
      });
      const alreadyMoved = await docOnPi(ctx.tdb, ctx, newPi, "Already on v4");

      const result = await propagatePiChange(ctx.db, TENANT_ID, {
        piDocumentId: newPi,
        supersededPiId: oldPi,
        trigger: "superseded",
        actorUserId: ctx.users.medical,
      });

      const flaggedIds = result.flagged.map((d) => d.id).sort((a, b) => a - b);
      assert.deepEqual(flaggedIds, [stale, alreadyMoved].sort((a, b) => a - b));

      const f = await flagOf(ctx.tdb, stale);
      assert.equal(f.needs_re_review, 1);
      assert.match(f.re_review_reason!, /superseded/i);
      // The reason names the NEW label so the reviewer knows what to diff against.
      assert.match(f.re_review_reason!, /v4\.0/);
    });
  });

  it("flags nothing when the superseded PI had no dependents", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const oldPi = await makePi(ctx.tdb, { version: "1.0", brandId: ctx.brands.alpha });
      const newPi = await makePi(ctx.tdb, {
        version: "2.0", brandId: ctx.brands.alpha, supersedes: oldPi,
      });
      const result = await propagatePiChange(ctx.db, TENANT_ID, {
        piDocumentId: newPi, supersededPiId: oldPi, trigger: "superseded",
        actorUserId: ctx.users.medical,
      });
      assert.equal(result.flagged.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("PI update cascade — notification recipients", () => {
  it("notifies the document creator and the tenant's medical reviewers", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const pi = await makePi(ctx.tdb, { version: "3.0", brandId: ctx.brands.alpha });
      const doc = await docOnPi(ctx.tdb, ctx, pi);

      const result = await propagatePiChange(ctx.db, TENANT_ID, {
        piDocumentId: pi, trigger: "edited", actorUserId: ctx.users.admin,
      });

      // The fixture's `author` created the document; `medical` holds the
      // medical-reviewer role.
      assert.ok(result.notifiedUserIds.includes(ctx.users.author),
        "document creator must be notified");
      assert.ok(result.notifiedUserIds.includes(ctx.users.medical),
        "medical reviewers must be notified");
      // Nobody unrelated.
      assert.ok(!result.notifiedUserIds.includes(ctx.users.outsider));

      // The REAL pipeline ran, not a stub: sendNotification rendered the new
      // template and logged a row per recipient under the new event type.
      const rows = await ctx.tdb.all<{ recipient_user_id: number; event_type: string; subject: string }>(
        "SELECT recipient_user_id, event_type, subject FROM email_log WHERE document_id = ?", [doc],
      );
      assert.ok(rows.length > 0, "expected email_log rows to be written");
      for (const r of rows) assert.equal(r.event_type, "pi_updated_rereview");
      // The subject is the new template's, proving it resolved rather than
      // falling through to a generic one.
      assert.match(rows[0]!.subject, /Prescribing Information updated/);
      const notifiedByEmail = new Set(rows.map((r) => r.recipient_user_id));
      assert.ok(notifiedByEmail.has(ctx.users.author));
      assert.ok(notifiedByEmail.has(ctx.users.medical));
    });
  });
});

// ---------------------------------------------------------------------------
describe("PI update cascade — tenant isolation", () => {
  it("never flags a document in another tenant, even on the same PI id", async () => {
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
      const otherPi = await makePi(otdb, { version: "9.9" });
      const otherDoc = Number((await otdb.run(
        `INSERT INTO documents
           (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, pi_document_id)
         VALUES (?, ?, 'OTH-0001', 'Their Brochure', ?, ?, ?)`,
        [otherOt, otherLc, otherStage, otherUser, otherPi],
      )).lastInsertRowid);

      // Tenant 1 edits a PI that happens to carry the SAME id as the other
      // tenant's. This is the cross-tenant case that a query without the
      // tenant predicate would get wrong.
      const ourPi = await makePi(ctx.tdb, { version: "3.0", brandId: ctx.brands.alpha });
      const ours = await docOnPi(ctx.tdb, ctx, ourPi);

      await propagatePiChange(ctx.db, TENANT_ID, {
        piDocumentId: ourPi, trigger: "edited", actorUserId: ctx.users.medical,
      });

      assert.equal((await flagOf(ctx.tdb, ours)).needs_re_review, 1);

      // The other tenant's document is untouched.
      const theirs = await otdb.get<FlagState>(
        "SELECT needs_re_review, re_review_reason, needs_pi_rereview_since FROM documents WHERE id = ?",
        [otherDoc],
      );
      assert.equal(theirs!.needs_re_review, 0);
      assert.equal(theirs!.needs_pi_rereview_since, null);

      // And running the OTHER tenant's cascade does not reach back into ours.
      await propagatePiChange(ctx.db, otherTenant, {
        piDocumentId: otherPi, trigger: "edited", actorUserId: otherUser,
      });
      const oursAfter = await flagOf(ctx.tdb, ours);
      assert.match(oursAfter.re_review_reason!, /v3\.0/,
        "our document's reason must still name OUR PI, not the other tenant's");
    });
  });
});

// ---------------------------------------------------------------------------
describe("PI link — setting and clearing", () => {
  it("links a document to a PI and refuses an unknown one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const pi = await makePi(ctx.tdb, { version: "3.0", brandId: ctx.brands.alpha });
      const doc = await docOnPi(ctx.tdb, ctx, null);

      await setDocumentPiLink(ctx.tdb, doc, pi);
      const row = await ctx.tdb.get<{ pi_document_id: number | null }>(
        "SELECT pi_document_id FROM documents WHERE id = ?", [doc],
      );
      assert.equal(row!.pi_document_id, pi);

      await assert.rejects(
        () => setDocumentPiLink(ctx.tdb, doc, 99_999_999),
        (e: unknown) => e instanceof PiLinkError && e.code === "pi_not_found",
      );
      await assert.rejects(
        () => setDocumentPiLink(ctx.tdb, 99_999_999, pi),
        (e: unknown) => e instanceof PiLinkError && e.code === "document_not_found",
      );
    });
  });

  it("re-pointing at a new PI clears the PI-driven re-review flag", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const oldPi = await makePi(ctx.tdb, { version: "3.0", brandId: ctx.brands.alpha });
      const doc = await docOnPi(ctx.tdb, ctx, oldPi);
      const newPi = await makePi(ctx.tdb, {
        version: "4.0", brandId: ctx.brands.alpha, supersedes: oldPi,
      });

      await propagatePiChange(ctx.db, TENANT_ID, {
        piDocumentId: newPi, supersededPiId: oldPi, trigger: "superseded",
        actorUserId: ctx.users.medical,
      });
      assert.equal((await flagOf(ctx.tdb, doc)).needs_re_review, 1);

      // The reviewer answers the question by moving the document onto v4.0.
      await setDocumentPiLink(ctx.tdb, doc, newPi);
      const after = await flagOf(ctx.tdb, doc);
      assert.equal(after.needs_re_review, 0);
      assert.equal(after.needs_pi_rereview_since, null);
      assert.equal(after.re_review_reason, null);
    });
  });

  it("does NOT clear a re-review flag that some other cascade set", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const pi = await makePi(ctx.tdb, { version: "3.0", brandId: ctx.brands.alpha });
      const doc = await docOnPi(ctx.tdb, ctx, null);

      // Stand in for the claim-withdrawal cascade: it sets the shared pair but
      // never needs_pi_rereview_since.
      await ctx.tdb.run(
        "UPDATE documents SET needs_re_review = 1, re_review_reason = ? WHERE id = ?",
        ["A linked claim was withdrawn.", doc],
      );

      await setDocumentPiLink(ctx.tdb, doc, pi);

      const after = await flagOf(ctx.tdb, doc);
      assert.equal(after.needs_re_review, 1,
        "a claim-driven re-review must survive a PI re-link");
      assert.equal(after.re_review_reason, "A linked claim was withdrawn.");
    });
  });
});
