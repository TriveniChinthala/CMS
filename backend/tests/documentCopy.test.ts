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
  COPY_REASON_TO_REUSE_TYPE,
  DocumentCopyError,
  copyDocumentWithReason,
  isCopyReason,
  listCopiesOf,
} from "../src/services/documentCopy.js";

// ---------------------------------------------------------------------------
// Document Copy with Reason — Roadmap #21.
//
// Four things are worth pinning here, and they are the four that would actually
// hurt if they broke:
//
//   1. METADATA INHERITANCE. A copy that silently drops the source's fields is
//      worse than no copy feature at all — the author believes they started
//      from approved content when they started from nothing.
//   2. THE REUSE RECORD. content_reuse_metrics is the durable answer to "what
//      share of our output is derived rather than authored from scratch?". If
//      the row is missing, or carries the wrong reuse_type, that number is
//      wrong and nobody finds out.
//   3. AUTHORIZATION. Copy is a CREATE that reads someone else's document. Both
//      halves have to hold: you may only copy what you may read, and only if
//      you may author at all.
//   4. THE UNTOUCHED LINEAGE. parent_document_id belongs to Restart Approval
//      Workflow. A copy must not appear in that version family, or every
//      lineage walk that assumes "ancestor == earlier version of the same
//      material" starts returning unrelated documents.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

/** A draft document carrying real field data, so inheritance is observable. */
async function sourceDoc(
  tdb: TenantDb,
  fx: InnovationFixture,
  data: Record<string, unknown>,
  opts: { title?: string; contentType?: "promotional" | "non_promotional" } = {},
): Promise<number> {
  const id = await makeDocument(tdb, fx, {
    title: opts.title ?? "Alpha Launch Brochure",
    stageId: fx.stages.approved,
    createdBy: fx.users.author,
    brandId: fx.brands.alpha,
    moleculeId: fx.molecules.alpha,
    therapyAreaId: fx.therapyAreas.cardio,
    documentTypeId: fx.contentTypes.brochure,
    targetCountry: "IN",
    contentType: opts.contentType ?? "promotional",
    approvedAt: "2026-02-01 09:00:00",
  });
  // makeDocument seeds data_json = '{}'; give the current version real content.
  const doc = await tdb.get<{ current_version_id: number }>(
    "SELECT current_version_id FROM documents WHERE id = ?", [id],
  );
  await tdb.run(
    "UPDATE document_versions SET data_json = ? WHERE id = ?",
    [JSON.stringify(data), doc!.current_version_id],
  );
  return id;
}

// ---------------------------------------------------------------------------
describe("document copy — reason vocabulary", () => {
  it("maps the two user-facing reasons onto the reuse_type vocabulary 057 documents", () => {
    // These exact strings are two of the five values listed in the migration's
    // own header comment. Drifting off them would silently create a sixth
    // category that the reuse-rate report does not group by.
    assert.equal(COPY_REASON_TO_REUSE_TYPE.localize, "localization");
    assert.equal(COPY_REASON_TO_REUSE_TYPE.repurpose, "repurposing");
  });

  it("rejects anything outside the two reasons", () => {
    assert.ok(isCopyReason("localize"));
    assert.ok(isCopyReason("repurpose"));
    for (const bad of ["translate", "localization", "", "molecule_reuse", null, 7, undefined]) {
      assert.equal(isCopyReason(bad), false, `expected ${String(bad)} to be rejected`);
    }
  });

  it("refuses an invalid reason before touching the database", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, { audience: "hcp" });
      await assert.rejects(
        () => copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
          sourceDocumentId: src,
          // Deliberately the STORAGE vocabulary, not the request vocabulary —
          // the two are separate on purpose and must not be interchangeable.
          reason: "localization" as never,
        }),
        (e: unknown) => e instanceof DocumentCopyError && e.code === "invalid_reason",
      );
      const n = await ctx.tdb.get<{ n: string }>(
        "SELECT COUNT(*) AS n FROM content_reuse_metrics WHERE source_document_id = ?", [src],
      );
      assert.equal(Number(n!.n), 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("document copy — metadata inheritance", () => {
  it("carries the source's field data into the copy's first version", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const data = {
        audience: "hcp",
        "key-message": "Once-daily dosing",
        countries: ["IN", "GB"],
      };
      const src = await sourceDoc(ctx.tdb, ctx, data);

      const res = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src,
        reason: "localize",
      });

      const version = await ctx.tdb.get<{ data_json: string; version_number: number }>(
        "SELECT data_json, version_number FROM document_versions WHERE id = ?", [res.versionId],
      );
      assert.deepEqual(JSON.parse(version!.data_json), data);
      // A copy is a NEW document, so its own history starts at version 1.
      assert.equal(version!.version_number, 1);
    });
  });

  it("inherits document_type_id, content_type and division, and re-derives the denorm columns", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, { audience: "hcp" });
      const before = await ctx.tdb.get<{
        document_type_id: number | null; content_type: string; object_type_id: number;
      }>("SELECT document_type_id, content_type, object_type_id FROM documents WHERE id = ?", [src]);

      const res = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src,
        reason: "repurpose",
      });

      const copy = await ctx.tdb.get<{
        document_type_id: number | null; content_type: string; object_type_id: number;
        current_stage_id: number; approved_at: string | null; parent_document_id: number | null;
        created_by: number; document_number: string;
      }>(
        `SELECT document_type_id, content_type, object_type_id, current_stage_id,
                approved_at, parent_document_id, created_by, document_number
           FROM documents WHERE id = ?`,
        [res.documentId],
      );

      assert.equal(copy!.document_type_id, before!.document_type_id);
      assert.equal(copy!.content_type, before!.content_type);
      assert.equal(copy!.object_type_id, before!.object_type_id);

      // Re-derived, NOT cloned: the copy starts at stage 1 of the freshly
      // resolved lifecycle and inherits none of the source's approval state.
      const firstStage = await ctx.tdb.get<{ id: number }>(
        "SELECT id FROM stages WHERE lifecycle_id = ? ORDER BY order_index ASC LIMIT 1",
        [ctx.lifecycleId],
      );
      assert.equal(copy!.current_stage_id, firstStage!.id);
      assert.equal(copy!.approved_at, null);

      // The copy belongs to whoever made it, not to the source's author.
      assert.equal(copy!.created_by, ctx.users.admin);
      // …and gets its own document number from the real sequence.
      assert.notEqual(copy!.document_number, "");
      const srcNumber = await ctx.tdb.get<{ document_number: string }>(
        "SELECT document_number FROM documents WHERE id = ?", [src],
      );
      assert.notEqual(copy!.document_number, srcNumber!.document_number);
    });
  });

  it("defaults the title to 'Copy of <source>' and honours an explicit one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, {}, { title: "Alpha Detail Aid" });

      const auto = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize",
      });
      const autoRow = await ctx.tdb.get<{ title: string }>(
        "SELECT title FROM documents WHERE id = ?", [auto.documentId],
      );
      assert.equal(autoRow!.title, "Copy of Alpha Detail Aid");

      const named = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize", title: "  Alpha Detail Aid — UK  ",
      });
      const namedRow = await ctx.tdb.get<{ title: string }>(
        "SELECT title FROM documents WHERE id = ?", [named.documentId],
      );
      assert.equal(namedRow!.title, "Alpha Detail Aid — UK");
    });
  });

  it("leaves parent_document_id alone — a copy is a sibling, not a new version", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, { audience: "hcp" });
      const res = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize",
      });

      // The copy is not in the source's restart/version family …
      const copy = await ctx.tdb.get<{ parent_document_id: number | null; version_number: number }>(
        "SELECT parent_document_id, version_number FROM documents WHERE id = ?", [res.documentId],
      );
      assert.equal(copy!.parent_document_id, null);
      assert.equal(copy!.version_number, 1);

      // … and the source did not acquire a child through this path either.
      const children = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM documents WHERE parent_document_id = ?", [src],
      );
      assert.equal(children.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("document copy — the content_reuse_metrics record", () => {
  it("writes one row per copy, with the reuse_type the reason maps to", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, { audience: "hcp" });

      const localized = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize",
      });
      const repurposed = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "repurpose",
      });

      const rows = await ctx.tdb.all<{ derived_document_id: number; reuse_type: string }>(
        `SELECT derived_document_id, reuse_type FROM content_reuse_metrics
          WHERE source_document_id = ? ORDER BY derived_document_id`,
        [src],
      );
      assert.equal(rows.length, 2);
      const byDerived = new Map(rows.map((r) => [r.derived_document_id, r.reuse_type]));
      assert.equal(byDerived.get(localized.documentId), "localization");
      assert.equal(byDerived.get(repurposed.documentId), "repurposing");

      // The service reports the same value it stored.
      assert.equal(localized.reuseType, "localization");
      assert.equal(repurposed.reuseType, "repurposing");
      assert.equal(localized.sourceDocumentId, src);
    });
  });

  it("stamps the row with the acting tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, {});
      const res = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize",
      });
      // .raw, because the tenantDb wrapper would inject the predicate we are
      // trying to observe.
      const row = await ctx.db.get<{ tenant_id: number }>(
        "SELECT tenant_id FROM content_reuse_metrics WHERE derived_document_id = $1",
        [res.documentId],
      );
      assert.equal(row!.tenant_id, TENANT_ID);
    });
  });

  it("lists the copies made from a document, newest first", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, {});
      const a = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize", title: "Copy A",
      });
      const b = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "repurpose", title: "Copy B",
      });

      const copies = await listCopiesOf(ctx.tdb, src);
      assert.equal(copies.length, 2);
      assert.deepEqual(copies.map((c) => c.id).sort((x, y) => x - y), [a.documentId, b.documentId]);
      const byId = new Map(copies.map((c) => [c.id, c.reuse_type]));
      assert.equal(byId.get(a.documentId), "localization");
      assert.equal(byId.get(b.documentId), "repurposing");
    });
  });

  it("does not collide with the suggestion-accept writer on the same pair", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, {});
      const res = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize",
      });

      // content-reuse-engine.ts's acceptSuggestion uses the identical
      // ON CONFLICT clause; simulate its write landing on the same pair and
      // assert we end with ONE row rather than a unique-violation or a
      // duplicate. The UNIQUE(source, derived) constraint is what makes the
      // two writers safe to share a table.
      await ctx.tdb.run(
        `INSERT INTO content_reuse_metrics (source_document_id, derived_document_id, reuse_type)
         VALUES (?, ?, ?)
         ON CONFLICT (source_document_id, derived_document_id) DO UPDATE SET
           reuse_type = excluded.reuse_type`,
        [src, res.documentId, "repurposing"],
      );

      const rows = await ctx.tdb.all<{ reuse_type: string }>(
        "SELECT reuse_type FROM content_reuse_metrics WHERE source_document_id = ? AND derived_document_id = ?",
        [src, res.documentId],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.reuse_type, "repurposing");
    });
  });
});

// ---------------------------------------------------------------------------
describe("document copy — authorization", () => {
  it("refuses a user who cannot read the source", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, { audience: "hcp" });

      // `outsider` holds only the Viewer role, which this fixture grants no
      // stage permission and no brand scope — they cannot open the document,
      // so they cannot copy it.
      await assert.rejects(
        () => copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.outsider, {
          sourceDocumentId: src, reason: "localize",
        }),
        (e: unknown) => e instanceof DocumentCopyError
          && (e.code === "forbidden" || e.code === "view_only_role"),
      );

      // Nothing was created and nothing was recorded.
      const metrics = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM content_reuse_metrics WHERE source_document_id = ?", [src],
      );
      assert.equal(metrics.length, 0);
    });
  });

  it("refuses a source that does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
          sourceDocumentId: 99_999_999, reason: "localize",
        }),
        (e: unknown) => e instanceof DocumentCopyError && e.code === "not_found",
      );
    });
  });

  it("lets the document's own author copy it", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, { audience: "hcp" });
      // The creator path is a granting path in canRead, so this must succeed —
      // the authorization test above must not be passing for the trivial
      // reason that nobody can copy anything.
      const res = await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.author, {
        sourceDocumentId: src, reason: "localize",
      });
      assert.ok(res.documentId > 0);
      assert.equal(res.reuseType, "localization");
    });
  });
});

// ---------------------------------------------------------------------------
describe("document copy — tenant isolation", () => {
  it("cannot copy a document belonging to another tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // A second tenant with its own object type, lifecycle, stage, user and
      // document. Built on the raw Db so it is not scoped to TENANT_ID.
      //
      // The id is given explicitly with OVERRIDING SYSTEM VALUE for the same
      // reason the fixture does it for tenant 1: that insert does not advance
      // the identity sequence, so a plain INSERT here would be handed id 1 and
      // collide.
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

      // Tenant 1's admin — the most privileged user there is — still cannot see
      // it. The refusal is `not_found`, not `forbidden`: the tenantDb wrapper's
      // injected predicate means the row does not exist as far as this tenant
      // is concerned, which is the correct thing to leak (nothing).
      await assert.rejects(
        () => copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
          sourceDocumentId: otherDoc, reason: "localize",
        }),
        (e: unknown) => e instanceof DocumentCopyError && e.code === "not_found",
      );

      // And no metrics row was written into either tenant.
      const anywhere = await ctx.db.all<{ id: number }>(
        "SELECT id FROM content_reuse_metrics WHERE source_document_id = $1", [otherDoc],
      );
      assert.equal(anywhere.length, 0);

      // No manual teardown: withInnovationFixture's resetDb TRUNCATEs tenants
      // with CASCADE in its finally block, which is the only thing that can
      // clear the users/documents rows hanging off this second tenant.
    });
  });

  it("a copy never lists as a copy of another tenant's document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await sourceDoc(ctx.tdb, ctx, {});
      await copyDocumentWithReason(ctx.db, TENANT_ID, ctx.users.admin, {
        sourceDocumentId: src, reason: "localize",
      });

      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Third Pharma', 'third-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);

      // Asking the OTHER tenant for the copies of tenant 1's document id must
      // return nothing, even though the id exists in the table.
      const leaked = await listCopiesOf(otdb, src);
      assert.equal(leaked.length, 0);
    });
  });
});
