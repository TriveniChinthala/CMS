import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture,
  linkClaim,
  makeDocument,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import {
  FairBalanceViolationError,
  validateFairBalance,
} from "../src/services/fairBalance.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  TEXT_ASSET_TYPES,
  TextAssetConflictError,
  TextAssetValidationError,
  createTextAsset,
  getTextAsset,
  listTextAssetUsages,
  transitionTextAsset,
  updateTextAsset,
} from "../src/services/textAssets.js";
import {
  ModularContentError,
  appendModule,
  assembleDocument,
  listDocumentModules,
  listDocumentsAffectedByModule,
  listDriftedModules,
  moveModule,
  removeModuleAt,
} from "../src/services/modularContent.js";

// ---------------------------------------------------------------------------
// Modular Content, full — Roadmap #97.
//
// The premise of this feature is that it is a LAYER on the reusable-module
// library that Roadmap #27 already shipped, not a second library. So the things
// worth pinning are the seams:
//
//   1. ORDER IS THE WHOLE POINT. An assembly whose order is not preserved is
//      not an assembly. Reorder, remove and re-add all have to keep it.
//   2. THE APPROVED-ONLY GATE IS INHERITED, not re-implemented. If assembly
//      grew its own status check, the two would eventually disagree and
//      "pre-approved" would become a claim the system does not back.
//   3. WITHDRAWAL AFTER ASSEMBLY FLAGS, NEVER REMOVES. Silently changing the
//      content of a document that has already been approved — with no
//      transition, no signature and no audit row — is the most serious thing
//      this feature could do.
//   4. REUSE TRACKING SURVIVES. text_asset_usages is the number the business
//      asks for. If assembling stopped writing to it, the reuse rate would
//      quietly fall as authors moved from pasting to composing.
//   5. TENANT ISOLATION.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

/** An APPROVED module in the library, ready to assemble. */
async function approvedModule(
  tdb: TenantDb,
  ctx: InnovationFixture,
  name: string,
  content: string,
  opts: { assetType?: string; modulePayload?: unknown } = {},
): Promise<number> {
  const id = await createTextAsset(tdb, {
    name,
    assetType: opts.assetType ?? "copy_block",
    content,
    modulePayload: opts.modulePayload,
  }, ctx.users.author);
  await transitionTextAsset(tdb, id, "under_review", ctx.users.author);
  await transitionTextAsset(tdb, id, "approved", ctx.users.medical);
  return id;
}

async function draftModule(
  tdb: TenantDb,
  ctx: InnovationFixture,
  name: string,
): Promise<number> {
  return createTextAsset(tdb, {
    name, assetType: "copy_block", content: `${name} body`,
  }, ctx.users.author);
}

async function doc(tdb: TenantDb, ctx: InnovationFixture, title: string, stageId?: number) {
  return makeDocument(tdb, ctx, {
    title,
    stageId: stageId ?? ctx.stages.draft,
    createdBy: ctx.users.author,
    brandId: ctx.brands.alpha,
    documentTypeId: ctx.contentTypes.brochure,
  });
}

// ---------------------------------------------------------------------------
describe("modular content — the library was widened, not duplicated", () => {
  it("keeps the four original snippet types and adds the two structured module types", async () => {
    // The four from 073 must still be storable — widening the CHECK must not
    // have disturbed existing rows or existing callers — and the two new ones
    // must be, or the exported vocabulary is a lie the database will reject at
    // runtime rather than at validation time.
    assert.deepEqual([...TEXT_ASSET_TYPES], [
      "headline", "copy_block", "cta", "boilerplate", "image", "claim_block",
    ]);
    await withInnovationFixture(pool, appDb, async (ctx) => {
      for (const t of ["headline", "copy_block", "cta", "boilerplate"]) {
        const id = await createTextAsset(ctx.tdb, {
          name: `${t} sample`, assetType: t, content: "text",
        }, ctx.users.author);
        const row = await getTextAsset(ctx.tdb, id);
        assert.equal(row!.asset_type, t);
        // A pre-089 row has no payload, and a plain-copy row still has none.
        assert.deepEqual(row!.module_payload, {});
      }
    });
  });

  it("stores an image module's structured payload and refuses a non-absolute src", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const id = await createTextAsset(ctx.tdb, {
        name: "Hero Image", assetType: "image", content: "Alpha pack shot",
        modulePayload: { src: "https://cdn.example.com/alpha.png", alt: "Alpha pack", width: 600 },
      }, ctx.users.author);
      const row = await getTextAsset(ctx.tdb, id);
      assert.deepEqual(row!.module_payload, {
        src: "https://cdn.example.com/alpha.png", alt: "Alpha pack", width: 600,
      });
      // content keeps its meaning for every type: what a human reads and what a
      // reviewer approved.
      assert.equal(row!.content, "Alpha pack shot");

      // A path that only resolves inside this app would render as a broken
      // image in a mail client, which is the one place it matters.
      for (const bad of ["/uploads/alpha.png", "alpha.png", "ftp://x/y.png", ""]) {
        await assert.rejects(
          () => createTextAsset(ctx.tdb, {
            name: `Bad ${bad}`, assetType: "image", content: "x",
            modulePayload: { src: bad },
          }, ctx.users.author),
          (e: unknown) => e instanceof TextAssetValidationError,
        );
      }
    });
  });

  it("a claim-block module must name a claim, and an APPROVED one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const id = await createTextAsset(ctx.tdb, {
        name: "Efficacy Block", assetType: "claim_block",
        content: "Alpha achieves high clinical cure rates.",
        modulePayload: { claim_id: ctx.claims.efficacyAlpha },
      }, ctx.users.author);
      assert.deepEqual(
        (await getTextAsset(ctx.tdb, id))!.module_payload,
        { claim_id: ctx.claims.efficacyAlpha },
      );

      await assert.rejects(
        () => createTextAsset(ctx.tdb, {
          name: "No Claim", assetType: "claim_block", content: "x", modulePayload: {},
        }, ctx.users.author),
        (e: unknown) => e instanceof TextAssetValidationError,
      );

      // A module rendering an unsubstantiated assertion would launder it
      // through a second library.
      const pending = Number((await ctx.tdb.run(
        `INSERT INTO claims (claim_text, claim_type, brand_id, approval_status, created_by)
         VALUES ('Alpha cures everything.', 'efficacy', ?, 'draft', ?)`,
        [ctx.brands.alpha, ctx.users.author],
      )).lastInsertRowid);
      await assert.rejects(
        () => createTextAsset(ctx.tdb, {
          name: "Unapproved Claim Block", assetType: "claim_block", content: "x",
          modulePayload: { claim_id: pending },
        }, ctx.users.author),
        (e: unknown) => e instanceof TextAssetConflictError,
      );
    });
  });

  it("lets a CTA module carry an approved link, and refuses a bad one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // A call to action that cannot be clicked is not a call to action, and
      // WHERE a prescriber is sent is a compliance question — so the URL is part
      // of what the reviewer approves, not something supplied per use.
      const id = await createTextAsset(ctx.tdb, {
        name: "Book a visit", assetType: "cta", content: "Request a visit",
        modulePayload: { href: "https://alpha.example.com/request" },
      }, ctx.users.author);
      assert.deepEqual(
        (await getTextAsset(ctx.tdb, id))!.module_payload,
        { href: "https://alpha.example.com/request" },
      );

      // Optional: the same CTA module is legitimately reused in a print
      // leave-piece, where there is nothing to click.
      const plain = await createTextAsset(ctx.tdb, {
        name: "Ask your rep", assetType: "cta", content: "Ask your representative",
      }, ctx.users.author);
      assert.deepEqual((await getTextAsset(ctx.tdb, plain))!.module_payload, {});

      for (const bad of ["/request", "javascript:alert(1)", "alpha.example.com"]) {
        await assert.rejects(
          () => createTextAsset(ctx.tdb, {
            name: `Bad CTA ${bad}`, assetType: "cta", content: "x",
            modulePayload: { href: bad },
          }, ctx.users.author),
          (e: unknown) => e instanceof TextAssetValidationError,
        );
      }
    });
  });

  it("refuses a payload on a plain-copy type rather than ignoring it", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Silently dropping it would let an author believe they had configured
      // something that nothing reads.
      for (const type of ["copy_block", "headline", "boilerplate"]) {
        await assert.rejects(
          () => createTextAsset(ctx.tdb, {
            name: `Confused ${type}`, assetType: type, content: "text",
            modulePayload: { src: "https://cdn.example.com/x.png" },
          }, ctx.users.author),
          (e: unknown) => e instanceof TextAssetValidationError,
        );
      }
    });
  });

  it("revalidates the payload against the RESOLVED type on update", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const id = await draftModule(ctx.tdb, ctx, "Becoming An Image");
      // Changing the type without supplying a payload is how this gets
      // violated; checking only the supplied field would let it through.
      await assert.rejects(
        () => updateTextAsset(ctx.tdb, id, { assetType: "image" }),
        (e: unknown) => e instanceof TextAssetValidationError,
      );
      await updateTextAsset(ctx.tdb, id, {
        assetType: "image",
        modulePayload: { src: "https://cdn.example.com/x.png" },
      });
      const row = await getTextAsset(ctx.tdb, id);
      assert.equal(row!.asset_type, "image");
      assert.deepEqual(row!.module_payload, { src: "https://cdn.example.com/x.png" });
    });
  });
});

// ---------------------------------------------------------------------------
describe("modular content — assembly preserves order", () => {
  it("assembles a document from modules in the order given", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const head = await approvedModule(ctx.tdb, ctx, "Headline", "Once daily", { assetType: "headline" });
      const body = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      const cta = await approvedModule(ctx.tdb, ctx, "CTA", "Request a visit", { assetType: "cta" });

      const modules = await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, {
        moduleIds: [head, body, cta],
      });

      assert.deepEqual(modules.map((m) => m.text_asset_id), [head, body, cta]);
      assert.deepEqual(modules.map((m) => m.order_index), [0, 1, 2]);
      assert.deepEqual(modules.map((m) => m.content), ["Once daily", "Alpha works.", "Request a visit"]);
      // Re-read, so the order is a property of the stored composition and not
      // of the value the writer happened to return.
      const reread = await listDocumentModules(ctx.tdb, d);
      assert.deepEqual(reread.map((m) => m.text_asset_id), [head, body, cta]);
    });
  });

  it("a reassembly replaces the whole list — reordering is not a patch", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const a = await approvedModule(ctx.tdb, ctx, "A", "first");
      const b = await approvedModule(ctx.tdb, ctx, "B", "second");
      const c = await approvedModule(ctx.tdb, ctx, "C", "third");

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [a, b, c] });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [c, a] });

      const modules = await listDocumentModules(ctx.tdb, d);
      assert.deepEqual(modules.map((m) => m.text_asset_id), [c, a]);
      assert.deepEqual(modules.map((m) => m.order_index), [0, 1]);
      // No orphan rows from the previous composition.
      const raw = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM document_modules WHERE document_id = ?", [d],
      );
      assert.equal(raw.length, 2);
    });
  });

  it("allows the same module twice in one document, at different positions", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const cta = await approvedModule(ctx.tdb, ctx, "CTA", "Request a visit", { assetType: "cta" });
      const body = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");

      // A CTA at the top and again at the foot is the obvious real case, and it
      // is why there is no UNIQUE (document_id, text_asset_id).
      const modules = await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, {
        moduleIds: [cta, body, cta],
      });
      assert.deepEqual(modules.map((m) => m.text_asset_id), [cta, body, cta]);
      assert.deepEqual(modules.map((m) => m.order_index), [0, 1, 2]);
    });
  });

  it("moves a module by position, keeping everything else in order", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const a = await approvedModule(ctx.tdb, ctx, "A", "first");
      const b = await approvedModule(ctx.tdb, ctx, "B", "second");
      const c = await approvedModule(ctx.tdb, ctx, "C", "third");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [a, b, c] });

      const moved = await moveModule(ctx.db, TENANT_ID, d, ctx.users.author, 2, 0);
      assert.deepEqual(moved.map((m) => m.text_asset_id), [c, a, b]);

      await assert.rejects(
        () => moveModule(ctx.db, TENANT_ID, d, ctx.users.author, 0, 9),
        (e: unknown) => e instanceof ModularContentError && e.code === "module_not_found",
      );
    });
  });

  it("removes by POSITION, not by module id, so a repeated module is unambiguous", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const cta = await approvedModule(ctx.tdb, ctx, "CTA", "Request a visit", { assetType: "cta" });
      const body = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [cta, body, cta] });

      // "Remove module 7" would be ambiguous here and would delete the wrong
      // block half the time.
      const after = await removeModuleAt(ctx.db, TENANT_ID, d, ctx.users.author, 0);
      assert.deepEqual(after.map((m) => m.text_asset_id), [body, cta]);

      await assert.rejects(
        () => removeModuleAt(ctx.db, TENANT_ID, d, ctx.users.author, 5),
        (e: unknown) => e instanceof ModularContentError && e.code === "module_not_found",
      );
    });
  });

  it("appends to the end without disturbing the existing order", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const a = await approvedModule(ctx.tdb, ctx, "A", "first");
      const b = await approvedModule(ctx.tdb, ctx, "B", "second");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [a] });
      const after = await appendModule(ctx.db, TENANT_ID, d, ctx.users.author, b);
      assert.deepEqual(after.map((m) => m.text_asset_id), [a, b]);
    });
  });

  it("refuses a document that does not exist, and a list that is not a list", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await approvedModule(ctx.tdb, ctx, "A", "first");
      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, 999_999, ctx.users.author, { moduleIds: [m] }),
        (e: unknown) => e instanceof ModularContentError && e.code === "document_not_found",
      );
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author,
          { moduleIds: "not-a-list" as never }),
        (e: unknown) => e instanceof ModularContentError && e.code === "invalid_module_list",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("modular content — an unapproved module cannot be assembled", () => {
  it("refuses a draft module, and leaves the composition untouched", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const good = await approvedModule(ctx.tdb, ctx, "Good", "approved copy");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [good] });

      const draft = await draftModule(ctx.tdb, ctx, "Still In Draft");
      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [good, draft] }),
        // The refusal comes from recordTextAssetUsage, unchanged since 073 —
        // assembly deliberately does NOT carry its own status check, so the two
        // can never disagree about what "pre-approved" means.
        (e: unknown) => e instanceof TextAssetConflictError
          && /Only approved text assets can be used/.test((e as Error).message),
      );

      // ONE TRANSACTION: the failed reassembly did not leave the document with
      // a half-written composition, and did not destroy the good one.
      const modules = await listDocumentModules(ctx.tdb, d);
      assert.deepEqual(modules.map((m) => m.text_asset_id), [good]);
    });
  });

  it("refuses an under_review module and a withdrawn one alike", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");

      const submitted = await draftModule(ctx.tdb, ctx, "Submitted");
      await transitionTextAsset(ctx.tdb, submitted, "under_review", ctx.users.author);
      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [submitted] }),
        (e: unknown) => e instanceof TextAssetConflictError,
      );

      const retired = await approvedModule(ctx.tdb, ctx, "Retired", "old copy");
      await transitionTextAsset(ctx.tdb, retired, "withdrawn", ctx.users.medical, "superseded");
      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [retired] }),
        (e: unknown) => e instanceof TextAssetConflictError,
      );

      assert.equal((await listDocumentModules(ctx.tdb, d)).length, 0);
    });
  });

  it("refuses a module id that does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [999_999] }),
        (e: unknown) => e instanceof TextAssetValidationError,
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("modular content — a module withdrawn AFTER assembly is flagged, not removed", () => {
  it("leaves the composition intact and raises needs_attention", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const keep = await approvedModule(ctx.tdb, ctx, "Keep", "still good");
      const retire = await approvedModule(ctx.tdb, ctx, "Retire", "about to go");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [keep, retire] });

      await transitionTextAsset(ctx.tdb, retire, "withdrawn", ctx.users.medical, "data superseded");

      const modules = await listDocumentModules(ctx.tdb, d);
      // STILL TWO. A document that has already been reviewed must not change
      // its content because a librarian retired a snippet months later — that
      // would alter approved material with no transition, no signature and no
      // audit row.
      assert.deepEqual(modules.map((m) => m.text_asset_id), [keep, retire]);
      assert.equal(modules[0]!.needs_attention, false);
      assert.equal(modules[1]!.needs_attention, true);
      assert.equal(modules[1]!.module_status, "withdrawn");
      assert.equal(modules[1]!.withdrawn_reason, "data superseded");
      // And the text is still the text that was assembled.
      assert.equal(modules[1]!.content, "about to go");
    });
  });

  it("answers which documents carry a module, so a withdrawal is actionable", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const email = await doc(ctx.tdb, ctx, "Alpha Email");
      const brochure = await doc(ctx.tdb, ctx, "Alpha Brochure");
      const shared = await approvedModule(ctx.tdb, ctx, "Shared ISI", "safety boilerplate", {
        assetType: "boilerplate",
      });
      const other = await approvedModule(ctx.tdb, ctx, "Other", "x");

      await assembleDocument(ctx.db, TENANT_ID, email, ctx.users.author,
        { moduleIds: [shared, other, shared] });
      await assembleDocument(ctx.db, TENANT_ID, brochure, ctx.users.author,
        { moduleIds: [shared] });

      const affected = await listDocumentsAffectedByModule(ctx.tdb, shared);
      assert.deepEqual(affected.map((a) => a.document_id).sort((x, y) => x - y),
        [email, brochure].sort((x, y) => x - y));
      // Counts POSITIONS, not documents: the email carries it twice.
      const emailRow = affected.find((a) => a.document_id === email)!;
      assert.equal(Number(emailRow.positions), 2);
      assert.ok(emailRow.title === "Alpha Email");
    });
  });

  it("the drift sweep lists every assembled module that is no longer approved", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const good = await approvedModule(ctx.tdb, ctx, "Good", "fine");
      const bad = await approvedModule(ctx.tdb, ctx, "Bad", "going away");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [good, bad] });

      assert.deepEqual(await listDriftedModules(ctx.tdb), []);

      await transitionTextAsset(ctx.tdb, bad, "withdrawn", ctx.users.medical, "retired");
      const drifted = await listDriftedModules(ctx.tdb);
      assert.equal(drifted.length, 1);
      assert.equal(drifted[0]!.text_asset_id, bad);
      assert.equal(drifted[0]!.document_id, d);
      assert.equal(drifted[0]!.module_status, "withdrawn");
    });
  });
});

// ---------------------------------------------------------------------------
describe("modular content — reuse tracking still works", () => {
  it("every assembled position writes a usage event, so the reuse rate stays right", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");

      // Before this feature, the only way a module entered a document was
      // pasting it, which called recordTextAssetUsage. If composing had
      // bypassed the log, the reuse rate would have quietly fallen as authors
      // moved from pasting to assembling.
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const usages = await listTextAssetUsages(ctx.tdb, m);
      assert.equal(usages.length, 1);
      assert.equal(usages[0]!.document_id, d);
      assert.equal(usages[0]!.usage_context, "module:0");
      assert.equal(usages[0]!.used_by, ctx.users.author);

      // And the library's own counters see it.
      const asset = await getTextAsset(ctx.tdb, m);
      assert.equal(Number(asset!.usage_count), 1);
      assert.equal(Number(asset!.document_count), 1);
    });
  });

  it("links each composition row to the usage event it produced", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m, m] });

      const modules = await listDocumentModules(ctx.tdb, d);
      const usages = await listTextAssetUsages(ctx.tdb, m);
      assert.equal(usages.length, 2);
      // Without usage_id, removing a module and re-adding it would leave two
      // usage events with no way to tell which position each belongs to.
      const usageIds = new Set(usages.map((u) => u.id));
      for (const mod of modules) {
        assert.ok(mod.usage_id !== null);
        assert.ok(usageIds.has(mod.usage_id!));
      }
      assert.notEqual(modules[0]!.usage_id, modules[1]!.usage_id);
    });
  });

  it("a reassembly adds uses and never destroys the history of the old one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const a = await approvedModule(ctx.tdb, ctx, "A", "first");
      const b = await approvedModule(ctx.tdb, ctx, "B", "second");

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [a, b] });
      // A now drops out of the composition entirely.
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [b] });

      assert.deepEqual((await listDocumentModules(ctx.tdb, d)).map((m) => m.text_asset_id), [b]);
      // The append-only log keeps the fact that A was used — 073's whole point.
      // document_modules.usage_id is ON DELETE SET NULL, not CASCADE, so
      // replacing a composition can never take history with it.
      assert.equal((await listTextAssetUsages(ctx.tdb, a)).length, 1);
      assert.equal((await listTextAssetUsages(ctx.tdb, b)).length, 2);
    });
  });

  it("a module that has been assembled cannot be hard-deleted from the library", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      // The existing deleteTextAsset guard, inherited rather than re-created:
      // assembling wrote a usage row, and that refusal is what stops an
      // assembled module vanishing from under a document.
      const { deleteTextAsset } = await import("../src/services/textAssets.js");
      await assert.rejects(
        () => deleteTextAsset(ctx.tdb, m),
        (e: unknown) => e instanceof TextAssetConflictError,
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("modular content — tenant isolation", () => {
  it("a module from another tenant cannot be assembled", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");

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
      const theirModule = Number((await otdb.run(
        `INSERT INTO text_assets (name, asset_type, content, approval_status, created_by)
         VALUES ('Their Boilerplate', 'boilerplate', 'their safety text', 'approved', ?)`,
        [otherUser],
      )).lastInsertRowid);

      // Approved — in the WRONG tenant. Through the wrapper it does not exist,
      // so the refusal is not-found, which leaks nothing.
      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [theirModule] }),
        (e: unknown) => e instanceof TextAssetValidationError
          && /Text asset not found/.test((e as Error).message),
      );
      assert.equal((await listDocumentModules(ctx.tdb, d)).length, 0);
    });
  });

  it("one tenant's composition is invisible to another", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);

      // Asking tenant 2 about tenant 1's document id returns nothing, rather
      // than the composition that really does reference that id.
      assert.deepEqual(await listDocumentModules(otdb, d), []);
      assert.deepEqual(await listDocumentsAffectedByModule(otdb, m), []);
      assert.deepEqual(await listDriftedModules(otdb), []);
      assert.equal((await listDocumentModules(ctx.tdb, d)).length, 1);
    });
  });

  it("assembling into another tenant's document fails rather than crossing over", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");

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
      const theirDoc = Number((await otdb.run(
        `INSERT INTO documents
           (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
         VALUES (?, ?, 'OTH-0001', 'Their Email', ?, ?)`,
        [otherOt, otherLc, otherStage, otherUser],
      )).lastInsertRowid);

      await assert.rejects(
        () => assembleDocument(ctx.db, TENANT_ID, theirDoc, ctx.users.author, { moduleIds: [m] }),
        (e: unknown) => e instanceof ModularContentError && e.code === "document_not_found",
      );
      const anywhere = await ctx.db.all<{ id: number }>("SELECT id FROM document_modules");
      assert.equal(anywhere.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// FIX (migration 093): a claim_block module LINKS ITS CLAIM to the document.
//
// Before this, assembly wrote document_modules and nothing else, while
// services/fairBalance.ts reads document_claims and nothing else. A document
// assembled entirely from claim_block modules therefore carried efficacy claims
// that Fair Balance could not see — the validator enforcing PhRMA Code §6 /
// 21 CFR 202.1(e) was bypassable by choosing the newer authoring surface.
//
// The invariant these tests pin: after ANY assembleDocument call, the
// document_claims rows with linked_via='module' are exactly the claim ids of
// that document's current claim_block modules — and a row a HUMAN created is
// never touched, whatever the modules do.
// ---------------------------------------------------------------------------
describe("modular content — a claim_block module populates document_claims", () => {
  /** An APPROVED claim_block module wrapping `claimId`. */
  async function claimModule(
    tdb: TenantDb,
    ctx: InnovationFixture,
    name: string,
    claimId: number,
  ): Promise<number> {
    return approvedModule(tdb, ctx, name, `${name} rendering`, {
      assetType: "claim_block",
      modulePayload: { claim_id: claimId },
    });
  }

  async function links(ctx: InnovationFixture & { tdb: TenantDb }, documentId: number) {
    return ctx.tdb.all<{ claim_id: number; linked_via: string }>(
      "SELECT claim_id, linked_via FROM document_claims WHERE document_id = ? ORDER BY claim_id ASC",
      [documentId],
    );
  }

  it("creates a document_claims row with linked_via='module' when assembled", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await claimModule(ctx.tdb, ctx, "Efficacy Block", ctx.claims.efficacyAlpha);

      // Nothing is linked before assembly — the module exists in the library
      // but this document is not made of it yet.
      assert.deepEqual(await links(ctx, d), []);

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.efficacyAlpha, linked_via: "module" },
      ]);
    });
  });

  it("removes the module-linked row when the module leaves the composition", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await claimModule(ctx.tdb, ctx, "Efficacy Block", ctx.claims.efficacyAlpha);
      const plain = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m, plain] });
      assert.equal((await links(ctx, d)).length, 1);

      // Removing by POSITION, through the ordinary builder action.
      await removeModuleAt(ctx.db, TENANT_ID, d, ctx.users.author, 0);

      // The claim is no longer carried by anything, and the row this
      // reconciler created goes with it.
      assert.deepEqual(await links(ctx, d), []);
      // ...while the composition itself is still correct.
      assert.deepEqual(
        (await listDocumentModules(ctx.tdb, d)).map((x) => x.text_asset_id),
        [plain],
      );
    });
  });

  it("keeps the link while ANOTHER claim_block module still carries the same claim", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      // Two DIFFERENT modules — a top block and a footer restatement — that
      // happen to render the same approved claim.
      const top = await claimModule(ctx.tdb, ctx, "Efficacy Top", ctx.claims.efficacyAlpha);
      const foot = await claimModule(ctx.tdb, ctx, "Efficacy Footer", ctx.claims.efficacyAlpha);
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [top, foot] });
      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.efficacyAlpha, linked_via: "module" },
      ]);

      await removeModuleAt(ctx.db, TENANT_ID, d, ctx.users.author, 0);

      // The claim is STILL in the document, so unlinking it would misreport the
      // document to Fair Balance in the dangerous direction.
      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.efficacyAlpha, linked_via: "module" },
      ]);
    });
  });

  it("FAIR BALANCE NOW SEES A MODULE-DELIVERED EFFICACY CLAIM — the bug this fixes", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      // efficacyAlpha is canonically paired to safetyAlpha in the fixture. A
      // document carrying the efficacy claim without its paired safety claim is
      // precisely the violation the validator exists to catch.
      const m = await claimModule(ctx.tdb, ctx, "Efficacy Block", ctx.claims.efficacyAlpha);
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      await assert.rejects(
        () => validateFairBalance(ctx.tdb, d),
        (e: unknown) => {
          assert.ok(e instanceof FairBalanceViolationError);
          const v = (e as FairBalanceViolationError).violations;
          assert.equal(v.length, 1);
          assert.equal(v[0]!.efficacy_claim_id, ctx.claims.efficacyAlpha);
          assert.deepEqual(
            v[0]!.missing_paired_claims.map((c) => c.id),
            [ctx.claims.safetyAlpha],
          );
          return true;
        },
      );

      // And assembling the paired safety claim as a module SATISFIES it — the
      // fix has to make Fair Balance passable the same way, not merely
      // failable, or authors would have no module-only route to a valid piece.
      const safety = await claimModule(ctx.tdb, ctx, "Safety Block", ctx.claims.safetyAlpha);
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m, safety] });
      await validateFairBalance(ctx.tdb, d);
    });
  });

  it("NEVER touches a manually linked row, even when a module carries the same claim", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");

      // A reviewer links the claim by hand first, through the claims tab.
      await linkClaim(ctx.tdb, d, ctx.claims.efficacyAlpha, ctx.users.medical);
      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.efficacyAlpha, linked_via: "manual" },
      ]);

      // Then an author wraps the SAME claim in a module and assembles it.
      const m = await claimModule(ctx.tdb, ctx, "Efficacy Block", ctx.claims.efficacyAlpha);
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      // One row, still 'manual'. Downgrading it to 'module' would hand the
      // assembler the power to delete it later.
      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.efficacyAlpha, linked_via: "manual" },
      ]);

      // Removing the module must leave the human's link standing.
      await removeModuleAt(ctx.db, TENANT_ID, d, ctx.users.author, 0);
      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.efficacyAlpha, linked_via: "manual" },
      ]);
    });
  });

  it("leaves unrelated manual links alone while reconciling its own", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      // A hand-linked claim that NO module carries. The reconciler sees it in
      // document_claims and must not read its absence from the composition as
      // permission to delete it.
      await linkClaim(ctx.tdb, d, ctx.claims.dosageAlpha, ctx.users.medical);

      const m = await claimModule(ctx.tdb, ctx, "Efficacy Block", ctx.claims.efficacyAlpha);
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });
      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.efficacyAlpha, linked_via: "module" },
        { claim_id: ctx.claims.dosageAlpha, linked_via: "manual" },
      ].sort((a, b) => a.claim_id - b.claim_id));

      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [] });
      assert.deepEqual(await links(ctx, d), [
        { claim_id: ctx.claims.dosageAlpha, linked_via: "manual" },
      ]);
    });
  });

  it("a reorder is idempotent — it does not churn the claim links", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const eff = await claimModule(ctx.tdb, ctx, "Efficacy Block", ctx.claims.efficacyAlpha);
      const saf = await claimModule(ctx.tdb, ctx, "Safety Block", ctx.claims.safetyAlpha);
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [eff, saf] });
      const before = await links(ctx, d);
      assert.equal(before.length, 2);

      await moveModule(ctx.db, TENANT_ID, d, ctx.users.author, 0, 1);

      assert.deepEqual(await links(ctx, d), before);
    });
  });

  it("a plain copy module contributes no claim link at all", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const body = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      const cta = await approvedModule(ctx.tdb, ctx, "Book", "Request a visit", {
        assetType: "cta", modulePayload: { href: "https://alpha.example.com/x" },
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [body, cta] });
      assert.deepEqual(await links(ctx, d), []);
    });
  });
});
