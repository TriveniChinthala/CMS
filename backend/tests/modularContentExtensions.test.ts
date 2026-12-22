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
  TextAssetConflictError,
  TextAssetValidationError,
  createNewVersion,
  createTextAsset,
  createTextAssetLocalization,
  deleteTextAsset,
  getTextAsset,
  getVersionHistory,
  listTextAssetLocalizations,
  transitionTextAsset,
  transitionTextAssetLocalization,
  updateTextAssetLocalization,
} from "../src/services/textAssets.js";
import {
  assembleDocument,
  listDocumentModules,
  pushToAssemblies,
} from "../src/services/modularContent.js";
import { validateAssembly } from "../src/services/modularContentValidator.js";
import {
  applyModuleApprovalCeremony,
  chainModuleEsignature,
  computeModuleBindingHash,
  getModuleApprovalSettings,
} from "../src/services/moduleApproval.js";
import { verifyChain } from "../src/services/audit.js";

// ---------------------------------------------------------------------------
// Extensions to Modular Content: versioning (094), localization (095), the
// optional approval ceremony (096) and assembly validation.
//
// What these pin is the same thing the base feature's tests pin — the SEAMS,
// not the CRUD:
//
//   1. A VERSION MUST NOT CHANGE AN ASSEMBLED DOCUMENT. That is the entire
//      reason a version is a new row, and if it ever stopped being true the
//      feature would be silently rewriting reviewed material.
//   2. PUSHING IS DELIBERATE, GATED AND GOES THROUGH ASSEMBLY, so it inherits
//      the usage log and the migration-093 claim reconciliation instead of
//      bypassing both.
//   3. A LOCALIZATION'S APPROVAL IS ITS OWN. An approved source must never
//      produce an approved translation.
//   4. THE CEREMONY IS OFF BY DEFAULT AND CHANGES NOTHING WHEN OFF. This is
//      the promise migration 096 makes to every tenant that did not opt in.
//   5. ERRORS BLOCK, WARNINGS INFORM — and the two must not be confused,
//      because a warning that blocks trains authors to route around the
//      validator.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

async function approvedModule(
  tdb: TenantDb,
  ctx: InnovationFixture,
  name: string,
  content: string,
  opts: { assetType?: string; modulePayload?: unknown; brandId?: number | null } = {},
): Promise<number> {
  const id = await createTextAsset(tdb, {
    name,
    assetType: opts.assetType ?? "copy_block",
    content,
    modulePayload: opts.modulePayload,
    brandId: opts.brandId === undefined ? null : opts.brandId,
  }, ctx.users.author);
  await transitionTextAsset(tdb, id, "under_review", ctx.users.author);
  await transitionTextAsset(tdb, id, "approved", ctx.users.medical);
  return id;
}

/** Approve a module that was minted as a new version (it starts in draft). */
async function approve(tdb: TenantDb, ctx: InnovationFixture, id: number): Promise<void> {
  await transitionTextAsset(tdb, id, "under_review", ctx.users.author);
  await transitionTextAsset(tdb, id, "approved", ctx.users.medical);
}

async function doc(tdb: TenantDb, ctx: InnovationFixture, title: string) {
  return makeDocument(tdb, ctx, {
    title,
    stageId: ctx.stages.draft,
    createdBy: ctx.users.author,
    brandId: ctx.brands.alpha,
    documentTypeId: ctx.contentTypes.brochure,
  });
}

// ---------------------------------------------------------------------------
describe("module versioning — a version is a new row, so assemblies do not move", () => {
  it("mints v2 in draft, links the family, and leaves v1 approved", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const v2 = await createNewVersion(ctx.tdb, v1, ctx.users.author, {
        content: "Alpha works well.", versionNotes: "Softened per medical",
      });

      const a = (await getTextAsset(ctx.tdb, v1))!;
      const b = (await getTextAsset(ctx.tdb, v2))!;

      // The new row has NOT been reviewed. Nothing about descending from an
      // approved row makes new words approved.
      assert.equal(b.approval_status, "draft");
      assert.equal(b.version, 2);
      assert.equal(b.root_asset_id, v1, "v2 points at the family root");
      assert.equal(b.version_notes, "Softened per medical");
      assert.equal(b.content, "Alpha works well.");

      // v1 is untouched except for the forward pointer.
      assert.equal(a.approval_status, "approved");
      assert.equal(a.version, 1);
      assert.equal(a.root_asset_id, null, "the root's root_asset_id stays NULL");
      assert.equal(a.superseded_by_id, v2);
      assert.equal(a.content, "Alpha works.");

      // Same NAME — a name identifies a family under versioning, which is what
      // widening the unique constraint to (tenant, name, version) bought.
      assert.equal(b.name, a.name);
    });
  });

  it("DOES NOT CHANGE A DOCUMENT ALREADY ASSEMBLED FROM v1 — the point of the feature", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [v1] });

      const v2 = await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "Alpha works well." });
      await approve(ctx.tdb, ctx, v2);

      const modules = await listDocumentModules(ctx.tdb, d);
      assert.deepEqual(modules.map((m) => m.text_asset_id), [v1]);
      assert.equal(modules[0]!.content, "Alpha works.", "the assembled words did not move");
      // Still approved, so NOT needs_attention — a superseded module is not a
      // drifted one, and conflating them would cry wolf on every document.
      assert.equal(modules[0]!.needs_attention, false);
      assert.equal(modules[0]!.superseded_by_id, v2);
    });
  });

  it("returns the whole family from ANY member, oldest first", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "one");
      const v2 = await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two" });
      await approve(ctx.tdb, ctx, v2);
      const v3 = await createNewVersion(ctx.tdb, v2, ctx.users.author, { content: "three" });

      // document_modules rows point at whichever version was assembled, not at
      // the root, so history has to resolve from any member.
      for (const from of [v1, v2, v3]) {
        const history = await getVersionHistory(ctx.tdb, from);
        assert.deepEqual(history.map((h) => h.version), [1, 2, 3]);
        assert.deepEqual(history.map((h) => h.id), [v1, v2, v3]);
      }
    });
  });

  it("refuses versioning a draft, and refuses forking an already-superseded row", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // While a module can still be EDITED, editing is the right move.
      const draft = await createTextAsset(ctx.tdb, {
        name: "Draft", assetType: "copy_block", content: "x",
      }, ctx.users.author);
      await assert.rejects(
        () => createNewVersion(ctx.tdb, draft, ctx.users.author, {}),
        (e: unknown) => e instanceof TextAssetConflictError,
      );

      // superseded_by_id is ONE forward pointer, so a family is a line.
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "one");
      await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two" });
      await assert.rejects(
        () => createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two-prime" }),
        (e: unknown) => e instanceof TextAssetConflictError,
      );
    });
  });

  it("revalidates a claim_block's payload on the new version rather than copying it blindly", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const v1 = await approvedModule(ctx.tdb, ctx, "Efficacy", "Alpha cures.", {
        assetType: "claim_block", modulePayload: { claim_id: ctx.claims.efficacyAlpha },
      });
      // A new version is a new act of assertion, so pointing it at an
      // unapproved claim must fail exactly as creating one would.
      const pending = Number((await ctx.tdb.run(
        `INSERT INTO claims (claim_text, claim_type, brand_id, approval_status, created_by)
         VALUES ('Alpha cures everything.', 'efficacy', ?, 'draft', ?)`,
        [ctx.brands.alpha, ctx.users.author],
      )).lastInsertRowid);
      await assert.rejects(
        () => createNewVersion(ctx.tdb, v1, ctx.users.author, { modulePayload: { claim_id: pending } }),
        (e: unknown) => e instanceof TextAssetConflictError,
      );
    });
  });

  it("refuses deleting a row later versions descend from", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "one");
      await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two" });
      await assert.rejects(
        () => deleteTextAsset(ctx.tdb, v1),
        (e: unknown) => e instanceof TextAssetConflictError
          && /Later versions/.test((e as Error).message),
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("push to assemblies — deliberate, gated, and through the assembly path", () => {
  it("moves every permitted document onto the new version and reports what it did", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d1 = await doc(ctx.tdb, ctx, "Email One");
      const d2 = await doc(ctx.tdb, ctx, "Email Two");
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "one");
      await assembleDocument(ctx.db, TENANT_ID, d1, ctx.users.author, { moduleIds: [v1] });
      await assembleDocument(ctx.db, TENANT_ID, d2, ctx.users.author, { moduleIds: [v1] });

      const v2 = await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two" });
      await approve(ctx.tdb, ctx, v2);

      const result = await pushToAssemblies(ctx.db, TENANT_ID, v1, v2, ctx.users.admin);
      assert.equal(result.updated, 2);
      assert.deepEqual(result.documents.sort((a, b) => a - b), [d1, d2].sort((a, b) => a - b));
      assert.deepEqual(result.skipped, []);

      for (const d of [d1, d2]) {
        const modules = await listDocumentModules(ctx.tdb, d);
        assert.deepEqual(modules.map((m) => m.text_asset_id), [v2]);
        assert.equal(modules[0]!.content, "two");
      }
    });
  });

  it("RECONCILES document_claims when the pushed module is a claim_block", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // The reason pushing re-assembles instead of UPDATE-ing document_modules:
      // a raw update would leave document_claims describing the OLD claim, and
      // Fair Balance would then validate against claims the document no longer
      // carries.
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const v1 = await approvedModule(ctx.tdb, ctx, "Claim Block", "Alpha cures.", {
        assetType: "claim_block", modulePayload: { claim_id: ctx.claims.efficacyAlpha },
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [v1] });

      const v2 = await createNewVersion(ctx.tdb, v1, ctx.users.author, {
        modulePayload: { claim_id: ctx.claims.dosageAlpha },
      });
      await approve(ctx.tdb, ctx, v2);
      await pushToAssemblies(ctx.db, TENANT_ID, v1, v2, ctx.users.admin);

      const links = await ctx.tdb.all<{ claim_id: number; linked_via: string }>(
        "SELECT claim_id, linked_via FROM document_claims WHERE document_id = ?", [d],
      );
      assert.deepEqual(links, [{ claim_id: ctx.claims.dosageAlpha, linked_via: "module" }]);
    });
  });

  it("refuses an unapproved target, and a target from a different module", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "one");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [v1] });

      // Checked ONCE up front rather than discovered on the first document —
      // otherwise a partial push would commit with no record of where it stopped.
      const v2 = await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two" });
      await assert.rejects(
        () => pushToAssemblies(ctx.db, TENANT_ID, v1, v2, ctx.users.admin),
        (e: Error) => /cannot be assembled into documents until it is approved/.test(e.message),
      );
      // The document did not move.
      assert.deepEqual(
        (await listDocumentModules(ctx.tdb, d)).map((m) => m.text_asset_id), [v1],
      );

      // A different family would be a content substitution wearing the clothes
      // of a version bump.
      const other = await approvedModule(ctx.tdb, ctx, "Unrelated", "different copy");
      await assert.rejects(
        () => pushToAssemblies(ctx.db, TENANT_ID, v1, other, ctx.users.admin),
        (e: Error) => /different module/.test(e.message),
      );
    });
  });

  it("SKIPS documents the caller did not permit, and says so", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // The authorization seam: the service does not decide who may be moved,
      // because assembleDocument carries no permission check and a blind loop
      // would walk past the document edit gate.
      const d1 = await doc(ctx.tdb, ctx, "Email One");
      const d2 = await doc(ctx.tdb, ctx, "Email Two");
      const v1 = await approvedModule(ctx.tdb, ctx, "Headline", "one");
      await assembleDocument(ctx.db, TENANT_ID, d1, ctx.users.author, { moduleIds: [v1] });
      await assembleDocument(ctx.db, TENANT_ID, d2, ctx.users.author, { moduleIds: [v1] });

      const v2 = await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two" });
      await approve(ctx.tdb, ctx, v2);

      const result = await pushToAssemblies(
        ctx.db, TENANT_ID, v1, v2, ctx.users.admin, { documentIds: [d1] },
      );
      assert.equal(result.updated, 1);
      assert.deepEqual(result.documents, [d1]);
      assert.deepEqual(result.skipped, [d2]);

      assert.deepEqual((await listDocumentModules(ctx.tdb, d1)).map((m) => m.text_asset_id), [v2]);
      assert.deepEqual((await listDocumentModules(ctx.tdb, d2)).map((m) => m.text_asset_id), [v1]);
    });
  });
});

// ---------------------------------------------------------------------------
describe("module localization — the source's approval never crosses the border", () => {
  it("always starts in draft, even from an approved source", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const locId = await createTextAssetLocalization(ctx.tdb, src, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese", targetCountryCode: "br",
        localizedName: "Manchete", localizedContent: "Alpha funciona.",
      }, ctx.users.author);

      const [loc] = await listTextAssetLocalizations(ctx.tdb, src);
      assert.equal(loc!.id, locId);
      // The load-bearing rule of the whole feature.
      assert.equal(loc!.approval_status, "draft");
      assert.equal(loc!.target_country_code, "BR", "country is normalised upper-case");
      assert.equal(loc!.source_version_at_localization, 1);
      assert.equal(loc!.requires_update, false);
    });
  });

  it("runs its own lifecycle, independent of the source", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const locId = await createTextAssetLocalization(ctx.tdb, src, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese", targetCountryCode: "BR",
        localizedName: "Manchete", localizedContent: "Alpha funciona.",
      }, ctx.users.author);

      // Same illegal moves as the source's lifecycle — approve cannot skip review.
      await assert.rejects(
        () => transitionTextAssetLocalization(ctx.tdb, locId, "approved", ctx.users.medical),
        (e: unknown) => e instanceof TextAssetConflictError,
      );
      await transitionTextAssetLocalization(ctx.tdb, locId, "under_review", ctx.users.author);
      const approved = await transitionTextAssetLocalization(
        ctx.tdb, locId, "approved", ctx.users.medical,
      );
      assert.equal(approved.approval_status, "approved");

      // Withdrawal requires a reason, as the source's does.
      await assert.rejects(
        () => transitionTextAssetLocalization(ctx.tdb, locId, "withdrawn", ctx.users.medical),
        (e: unknown) => e instanceof TextAssetValidationError,
      );
      const withdrawn = await transitionTextAssetLocalization(
        ctx.tdb, locId, "withdrawn", ctx.users.medical, "market label changed",
      );
      assert.equal(withdrawn.withdrawn_reason, "market label changed");

      // The SOURCE is untouched throughout.
      assert.equal((await getTextAsset(ctx.tdb, src))!.approval_status, "approved");
    });
  });

  it("FLAGS localizations when the source is versioned, and never rewrites them", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const locId = await createTextAssetLocalization(ctx.tdb, src, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese", targetCountryCode: "BR",
        localizedName: "Manchete", localizedContent: "Alpha funciona.",
      }, ctx.users.author);
      await transitionTextAssetLocalization(ctx.tdb, locId, "under_review", ctx.users.author);
      await transitionTextAssetLocalization(ctx.tdb, locId, "approved", ctx.users.medical);

      await createNewVersion(ctx.tdb, src, ctx.users.author, { content: "Alpha works well." });

      const [loc] = await listTextAssetLocalizations(ctx.tdb, src);
      assert.equal(loc!.requires_update, true);
      assert.equal(loc!.update_reason, "Source module updated to version 2");
      // FLAGGED, not rewritten — an automatic re-translation would put
      // unreviewed words in front of a prescriber in a market nobody looked at.
      assert.equal(loc!.localized_content, "Alpha funciona.");
      // And still APPROVED: an approved translation of superseded copy is
      // exactly the row a reviewer needs shown, not one to silently demote.
      assert.equal(loc!.approval_status, "approved");
    });
  });

  it("clears the drift flag when somebody actually revisits the translation", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const locId = await createTextAssetLocalization(ctx.tdb, src, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese", targetCountryCode: "BR",
        localizedName: "Manchete", localizedContent: "Alpha funciona.",
      }, ctx.users.author);
      await createNewVersion(ctx.tdb, src, ctx.users.author, { content: "Alpha works well." });
      assert.equal((await listTextAssetLocalizations(ctx.tdb, src))[0]!.requires_update, true);

      await updateTextAssetLocalization(ctx.tdb, locId, {
        localizedContent: "Alpha funciona bem.",
      });

      const [loc] = await listTextAssetLocalizations(ctx.tdb, src);
      assert.equal(loc!.requires_update, false, "a permanent flag would train reviewers to ignore it");
      assert.equal(loc!.update_reason, null);
      assert.equal(loc!.localized_content, "Alpha funciona bem.");
    });
  });

  it("refuses a duplicate language+country, and localizing a module into what it already is", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const src = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      await createTextAssetLocalization(ctx.tdb, src, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese", targetCountryCode: "BR",
        localizedName: "Manchete", localizedContent: "Alpha funciona.",
      }, ctx.users.author);

      await assert.rejects(
        () => createTextAssetLocalization(ctx.tdb, src, {
          targetLanguageCode: "pt", targetLanguageLabel: "Portuguese", targetCountryCode: "BR",
          localizedName: "Outra", localizedContent: "Outro texto.",
        }, ctx.users.author),
        (e: unknown) => e instanceof TextAssetValidationError,
      );

      // pt-PT is a DIFFERENT market and is allowed — which is why the unique
      // key is language AND country.
      await createTextAssetLocalization(ctx.tdb, src, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese", targetCountryCode: "PT",
        localizedName: "Manchete", localizedContent: "Alpha funciona.",
      }, ctx.users.author);
      assert.equal((await listTextAssetLocalizations(ctx.tdb, src)).length, 2);

      // The source is en / global by default, so en+"" is not reachable here;
      // scope it to a market and then try to localize into that same market.
      await ctx.tdb.run("UPDATE text_assets SET country_code = 'IN' WHERE id = ?", [src]);
      await assert.rejects(
        () => createTextAssetLocalization(ctx.tdb, src, {
          targetLanguageCode: "en", targetLanguageLabel: "English", targetCountryCode: "IN",
          localizedName: "Same", localizedContent: "Alpha works.",
        }, ctx.users.author),
        (e: unknown) => e instanceof TextAssetValidationError
          && /already en for IN/.test((e as Error).message),
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("module approval ceremony — optional, tenant-gated, off by default", () => {
  /**
   * tenant_settings OUTLIVES THE FIXTURE, so these tests clean up after
   * themselves.
   *
   * withInnovationFixture resets via `TRUNCATE tenants RESTART IDENTITY
   * CASCADE`, and CASCADE reaches a table only through a foreign key —
   * tenant_settings has none to `tenants` (checked: the table carries only its
   * primary key and four CHECKs). So a row written here survives every
   * subsequent fixture and every later test FILE in the run, and would silently
   * switch this feature on for anything else that reads these columns.
   *
   * Hence delete-then-insert on the way in, and an explicit clear on the way
   * out, rather than the usual reliance on the fixture to undo things.
   */
  async function setSwitches(
    tdb: TenantDb,
    esignature: number,
    code: number,
  ): Promise<void> {
    await clearSwitches(tdb);
    await tdb.run(
      "INSERT INTO tenant_settings (module_esignature_required, module_approval_code_required) VALUES (?, ?)",
      [esignature, code],
    );
  }

  async function clearSwitches(tdb: TenantDb): Promise<void> {
    await tdb.run("DELETE FROM tenant_settings");
  }

  // Belt and braces: whatever these tests did, the row is gone before any other
  // file runs.
  after(async () => {
    await getTenantDb(appDb, TENANT_ID).run("DELETE FROM tenant_settings").catch(() => undefined);
  });

  it("is OFF by default — the approve flow is unchanged for a tenant that never opted in", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Explicitly the "never configured anything" state, not merely whatever
      // the previous test left behind — see setSwitches on why that matters here.
      await clearSwitches(ctx.tdb);
      const settings = await getModuleApprovalSettings(ctx.tdb);
      assert.deepEqual(settings, { esignatureRequired: false, approvalCodeRequired: false });

      const id = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const asset = (await getTextAsset(ctx.tdb, id))!;
      const result = await applyModuleApprovalCeremony(ctx.tdb, asset, ctx.users.medical);

      assert.deepEqual(result, { esignatureId: null, approvalCode: null });
      const after = (await getTextAsset(ctx.tdb, id))!;
      assert.equal(after.esignature_id, null);
      assert.equal(after.approval_code, null);
      assert.equal(
        (await ctx.tdb.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM text_asset_esignatures"))!.n, 0,
      );
    });
  });

  it("captures a signature bound to the module's exact content when switched on", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await setSwitches(ctx.tdb, 1, 0);
      const id = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const asset = (await getTextAsset(ctx.tdb, id))!;

      const result = await applyModuleApprovalCeremony(ctx.tdb, asset, ctx.users.medical, {
        intent: "final medical sign-off",
      });
      assert.ok(result.esignatureId);
      assert.equal(result.approvalCode, null, "the code switch was off");

      const sig = (await ctx.tdb.get<{
        text_asset_id: number; signer_user_id: number; meaning: string;
        binding_hash: string; intent: string; signer_email_snapshot: string;
      }>("SELECT * FROM text_asset_esignatures WHERE id = ?", [result.esignatureId]))!;
      assert.equal(sig.text_asset_id, id);
      assert.equal(sig.signer_user_id, ctx.users.medical);
      assert.equal(sig.intent, "final medical sign-off");
      assert.match(sig.meaning, /I approve this content module/);
      // Bound to content AND payload — for a structured module the payload is
      // half of what was approved.
      assert.equal(sig.binding_hash, computeModuleBindingHash(asset.content, asset.module_payload));

      assert.equal((await getTextAsset(ctx.tdb, id))!.esignature_id, result.esignatureId);
    });
  });

  it("the signature row is append-only and hash-chained", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await setSwitches(ctx.tdb, 1, 0);
      const id = await approvedModule(ctx.tdb, ctx, "Headline", "Alpha works.");
      const asset = (await getTextAsset(ctx.tdb, id))!;
      const { esignatureId } = await applyModuleApprovalCeremony(ctx.tdb, asset, ctx.users.medical);

      // The one permitted write is the hash backfill, while row_hash IS NULL.
      await chainModuleEsignature(ctx.db, esignatureId!);
      const row = (await ctx.tdb.get<{ prev_hash: string; row_hash: string }>(
        "SELECT prev_hash, row_hash FROM text_asset_esignatures WHERE id = ?", [esignatureId],
      ))!;
      assert.ok(row.row_hash, "chainRow is generic over any registered table");
      assert.ok(row.prev_hash);
      assert.deepEqual(await verifyChain(ctx.db, "text_asset_esignatures", TENANT_ID), []);

      // Everything else is refused by the trigger pair.
      await assert.rejects(
        pool.query("UPDATE text_asset_esignatures SET meaning = 'x' WHERE id = $1", [esignatureId]),
        /immutable/,
      );
      await assert.rejects(
        pool.query("DELETE FROM text_asset_esignatures WHERE id = $1", [esignatureId]),
        /append-only/,
      );
    });
  });

  it("mints a MOD- code in the documented shape, and sequences it per scope", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await setSwitches(ctx.tdb, 0, 1);

      const a = await approvedModule(ctx.tdb, ctx, "One", "copy one", { brandId: ctx.brands.alpha });
      const b = await approvedModule(ctx.tdb, ctx, "Two", "copy two", { brandId: ctx.brands.alpha });
      const codeA = (await applyModuleApprovalCeremony(
        ctx.tdb, (await getTextAsset(ctx.tdb, a))!, ctx.users.medical,
      )).approvalCode!;
      const codeB = (await applyModuleApprovalCeremony(
        ctx.tdb, (await getTextAsset(ctx.tdb, b))!, ctx.users.medical,
      )).approvalCode!;

      // MOD-{BRAND:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}. The module has no country,
      // so COUNTRY renders as XXX — readable, rather than silently shorter.
      assert.match(codeA, /^MOD-ALP-XXX-Q[1-4]-\d{2}-0001$/, codeA);
      assert.match(codeB, /^MOD-ALP-XXX-Q[1-4]-\d{2}-0002$/, codeB);
      assert.equal((await getTextAsset(ctx.tdb, a))!.approval_code, codeA);

      // A DIFFERENT scope counts independently — a sequence spanning markets
      // would make the code say less than it appears to.
      const c = await approvedModule(ctx.tdb, ctx, "Three", "copy three", { brandId: ctx.brands.beta });
      const codeC = (await applyModuleApprovalCeremony(
        ctx.tdb, (await getTextAsset(ctx.tdb, c))!, ctx.users.medical,
      )).approvalCode!;
      assert.match(codeC, /^MOD-BET-XXX-Q[1-4]-\d{2}-0001$/, codeC);
    });
  });
});

// ---------------------------------------------------------------------------
describe("assembly validation — errors block, warnings inform", () => {
  it("passes an empty composition and a clean one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      // Most documents are not assembled from modules at all; reporting that as
      // a failure would make this validator noise across the whole system.
      assert.deepEqual(await validateAssembly(ctx.tdb, d), { valid: true, errors: [], warnings: [] });

      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.", {
        brandId: ctx.brands.alpha,
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });
      const v = await validateAssembly(ctx.tdb, d);
      assert.equal(v.valid, true);
      assert.deepEqual(v.errors, []);
    });
  });

  it("reports a withdrawn module ONCE, as an error, with drift-specific wording", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });
      await transitionTextAsset(ctx.tdb, m, "withdrawn", ctx.users.medical, "data superseded");

      const v = await validateAssembly(ctx.tdb, d);
      assert.equal(v.valid, false);
      // ONE finding: needs_attention IS module_status !== 'approved', not a
      // second fact, so reporting both would count one problem twice.
      const notApproved = v.errors.filter((e) => e.rule === "module_not_approved");
      assert.equal(notApproved.length, 1);
      assert.match(notApproved[0]!.message, /withdrawn after it was assembled/);
      assert.match(notApproved[0]!.message, /data superseded/);
      assert.equal(v.warnings.filter((w) => w.rule === "module_not_approved").length, 0);
    });
  });

  it("warns — does not block — on a superseded version", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const v1 = await approvedModule(ctx.tdb, ctx, "Body", "one", { brandId: ctx.brands.alpha });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [v1] });
      await createNewVersion(ctx.tdb, v1, ctx.users.author, { content: "two" });

      const v = await validateAssembly(ctx.tdb, d);
      // Carrying v1 is often exactly right — the document was approved with
      // those words, which is why versioning exists at all.
      assert.equal(v.valid, true);
      assert.equal(v.warnings.filter((w) => w.rule === "module_superseded").length, 1);
    });
  });

  it("surfaces Fair Balance as an ERROR by calling the real validator", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      const m = await approvedModule(ctx.tdb, ctx, "Efficacy", "Alpha cures.", {
        assetType: "claim_block", modulePayload: { claim_id: ctx.claims.efficacyAlpha },
        brandId: ctx.brands.alpha,
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const v = await validateAssembly(ctx.tdb, d);
      assert.equal(v.valid, false);
      const fb = v.errors.filter((e) => e.rule === "fair_balance");
      assert.equal(fb.length, 1);
      assert.match(fb[0]!.message, /requires its paired safety claim/);
      // And the editorial ratio warning fires alongside it.
      assert.equal(v.warnings.filter((w) => w.rule === "fair_balance_ratio").length, 1);
    });
  });

  it("BLOCKS another brand's module, and only WARNS on another market's", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      await ctx.tdb.run("UPDATE documents SET target_country = 'IN' WHERE id = ?", [d]);

      const wrongBrand = await approvedModule(ctx.tdb, ctx, "Beta Copy", "Beta works.", {
        brandId: ctx.brands.beta,
      });
      const wrongCountry = await approvedModule(ctx.tdb, ctx, "VN Copy", "Alpha works.", {
        brandId: ctx.brands.alpha,
      });
      await ctx.tdb.run("UPDATE text_assets SET country_code = 'VN' WHERE id = ?", [wrongCountry]);
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, {
        moduleIds: [wrongBrand, wrongCountry],
      });

      const v = await validateAssembly(ctx.tdb, d);
      // Another brand's approved claim is never correct here.
      assert.equal(v.valid, false);
      assert.equal(v.errors.filter((e) => e.rule === "brand_mismatch").length, 1);
      // Reusing another market's approved copy is sometimes a reviewed choice.
      assert.equal(v.warnings.filter((w) => w.rule === "country_mismatch").length, 1);
    });
  });

  it("treats an unscoped module as in scope for every brand and market", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      await ctx.tdb.run("UPDATE documents SET target_country = 'IN' WHERE id = ?", [d]);
      // NULL brand / NULL country means "not scoped", the same convention
      // listTextAssets already applies when filtering by brand.
      const global = await approvedModule(ctx.tdb, ctx, "Global Boilerplate", "Standard text.");
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [global] });

      const v = await validateAssembly(ctx.tdb, d);
      assert.equal(v.errors.filter((e) => e.rule === "brand_mismatch").length, 0);
      assert.equal(v.warnings.filter((w) => w.rule === "country_mismatch").length, 0);
    });
  });

  it("warns about module types a content type normally carries", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const d = await doc(ctx.tdb, ctx, "Alpha Email");
      // The fixture's brochure content type — REQUIRED_MODULE_TYPES expects a
      // boilerplate block on one.
      await ctx.tdb.run(
        "UPDATE content_taxonomy SET type_code = 'brochure' WHERE id = ?",
        [ctx.contentTypes.brochure],
      );
      const m = await approvedModule(ctx.tdb, ctx, "Body", "Alpha works.", {
        brandId: ctx.brands.alpha,
      });
      await assembleDocument(ctx.db, TENANT_ID, d, ctx.users.author, { moduleIds: [m] });

      const v = await validateAssembly(ctx.tdb, d);
      // A convention, not a regulation — so it must never block.
      assert.equal(v.valid, true);
      assert.equal(v.warnings.filter((w) => w.rule === "missing_module_type").length, 1);
    });
  });
});
