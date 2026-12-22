import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  MAX_CLAIM_TEXT_VARIATIONS,
  ClaimLibraryValidationError,
  assertIndicationMatchesMolecule,
  createClaimLocalization,
  listClaimLocalizations,
  listClaimTextVariations,
  replaceClaimTextVariations,
  transitionClaimLocalization,
  updateClaimLocalizationText,
} from "../src/services/claimLibrary.js";

// ---------------------------------------------------------------------------
// Advanced Claims Library (Roadmap #25) — service-level tests, following this
// codebase's convention of calling the service function directly rather than
// going through HTTP (see translations.test.ts, briefGenerator.test.ts).
//
// Every claim text in this file is obviously synthetic. Nothing here should be
// mistaken for a real pharmaceutical claim: the molecules are invented and the
// numbers are placeholders.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantA: number;
let tenantB: number;
let userA: number;
let userB: number;
let moleculeA: number;
let moleculeA2: number;
let moleculeB: number;
let indicationA: number;   // belongs to moleculeA
let indicationA2: number;  // belongs to moleculeA2 — the "wrong molecule" case
let indicationInactive: number;
let brandA: number;

async function makeTenant(slug: string): Promise<number> {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  return t.rows[0].id;
}

async function makeUser(tid: number, email: string): Promise<number> {
  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, status) VALUES ($1,$2,'x','active') RETURNING id",
    [tid, email],
  );
  return u.rows[0].id;
}

async function makeClaim(
  tid: number,
  uid: number,
  claimText: string,
  opts: { moleculeId?: number | null; brandId?: number | null; status?: string } = {},
): Promise<number> {
  const c = await pool.query(
    `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, molecule_id, approval_status, created_by)
     VALUES ($1,$2,'efficacy',$3,$4,$5,$6) RETURNING id`,
    [tid, claimText, opts.brandId ?? null, opts.moleculeId ?? null, opts.status ?? "draft", uid],
  );
  return c.rows[0].id;
}

describe("Advanced Claims Library (Roadmap #25)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    // Same reset every fixture in this suite uses — a plain DELETE FROM tenants
    // cannot work, since most of the schema references it without ON DELETE.
    await truncateAllTenants(pool);

    tenantA = await makeTenant("claimlib-a");
    tenantB = await makeTenant("claimlib-b");
    userA = await makeUser(tenantA, "author@claimlib-a");
    userB = await makeUser(tenantB, "author@claimlib-b");

    const mA = await pool.query(
      "INSERT INTO molecules (tenant_id, inn_name) VALUES ($1,'synthozumab') RETURNING id", [tenantA],
    );
    moleculeA = mA.rows[0].id;
    const mA2 = await pool.query(
      "INSERT INTO molecules (tenant_id, inn_name) VALUES ($1,'placebomycin') RETURNING id", [tenantA],
    );
    moleculeA2 = mA2.rows[0].id;
    const mB = await pool.query(
      "INSERT INTO molecules (tenant_id, inn_name) VALUES ($1,'othertenantine') RETURNING id", [tenantB],
    );
    moleculeB = mB.rows[0].id;

    const bA = await pool.query(
      "INSERT INTO brands (tenant_id, name, molecule_id) VALUES ($1,'Synthozia',$2) RETURNING id",
      [tenantA, moleculeA],
    );
    brandA = bA.rows[0].id;

    const iA = await pool.query(
      "INSERT INTO indications (tenant_id, molecule_id, code, label) VALUES ($1,$2,'TEST-IND-1','Test Indication One') RETURNING id",
      [tenantA, moleculeA],
    );
    indicationA = iA.rows[0].id;
    const iA2 = await pool.query(
      "INSERT INTO indications (tenant_id, molecule_id, code, label) VALUES ($1,$2,'TEST-IND-2','Test Indication Two') RETURNING id",
      [tenantA, moleculeA2],
    );
    indicationA2 = iA2.rows[0].id;
    const iInactive = await pool.query(
      "INSERT INTO indications (tenant_id, molecule_id, code, label, is_active) VALUES ($1,$2,'TEST-IND-OLD','Retired Indication',0) RETURNING id",
      [tenantA, moleculeA],
    );
    indicationInactive = iInactive.rows[0].id;
  });

  after(async () => {
    await truncateAllTenants(pool);
    await pool.end();
  });

  // -------------------------------------------------------------------------
  // Text variations
  // -------------------------------------------------------------------------
  describe("text variations", () => {
    it(`accepts exactly ${MAX_CLAIM_TEXT_VARIATIONS} variations and rejects the next one`, async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim for the variation ceiling.", {
        moleculeId: moleculeA, brandId: brandA,
      });

      const nine = Array.from({ length: MAX_CLAIM_TEXT_VARIATIONS }, (_, i) => `Synthetic variant number ${i + 1}.`);
      await replaceClaimTextVariations(tdb, claimId, nine);
      const stored = await listClaimTextVariations(tdb, claimId);
      assert.equal(stored.length, MAX_CLAIM_TEXT_VARIATIONS);
      // order_index must be dense and in the order supplied.
      assert.deepEqual(stored.map((v) => v.order_index), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
      assert.equal(stored[0].variant_text, "Synthetic variant number 1.");

      const ten = [...nine, "Synthetic variant number 10."];
      await assert.rejects(
        () => replaceClaimTextVariations(tdb, claimId, ten),
        (err: unknown) =>
          err instanceof ClaimLibraryValidationError && /at most 9 text variations/.test(err.message),
      );

      // The rejected save must not have disturbed what was already stored.
      const after = await listClaimTextVariations(tdb, claimId);
      assert.equal(after.length, MAX_CLAIM_TEXT_VARIATIONS);
    });

    it("ignores blank entries when counting toward the ceiling", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim for blank-entry handling.", {
        moleculeId: moleculeA,
      });
      // 9 real + 3 blanks is a legal save: the blanks are dropped, not counted.
      const withBlanks = [
        ...Array.from({ length: MAX_CLAIM_TEXT_VARIATIONS }, (_, i) => `Variant ${i + 1}`),
        "", "   ", "\n",
      ];
      await replaceClaimTextVariations(tdb, claimId, withBlanks);
      assert.equal((await listClaimTextVariations(tdb, claimId)).length, MAX_CLAIM_TEXT_VARIATIONS);
    });

    it("is replace-strategy: a shorter save removes the surplus rows", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim for replace strategy.", {
        moleculeId: moleculeA,
      });
      await replaceClaimTextVariations(tdb, claimId, ["one", "two", "three"]);
      assert.equal((await listClaimTextVariations(tdb, claimId)).length, 3);
      await replaceClaimTextVariations(tdb, claimId, ["only"]);
      const after = await listClaimTextVariations(tdb, claimId);
      assert.equal(after.length, 1);
      assert.equal(after[0].variant_text, "only");
      assert.equal(after[0].order_index, 0);
    });

    it("does not leak variations across tenants", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      const claimA = await makeClaim(tenantA, userA, "Tenant A synthetic claim.", { moleculeId: moleculeA });
      await replaceClaimTextVariations(tdbA, claimA, ["A-only variant"]);

      // Tenant B asking for tenant A's claim id gets nothing — the tenantDb
      // wrapper injects its own tenant_id predicate.
      assert.equal((await listClaimTextVariations(tdbB, claimA)).length, 0);
      assert.equal((await listClaimTextVariations(tdbA, claimA)).length, 1);
    });
  });

  // -------------------------------------------------------------------------
  // Localizations — the independent-lifecycle rule
  // -------------------------------------------------------------------------
  describe("localizations", () => {
    it("starts in draft even when the SOURCE claim is already approved", async () => {
      const tdb = getTenantDb(db, tenantA);
      // Source claim is approved — the exact situation where a naive
      // implementation would copy the status across.
      const claimId = await makeClaim(tenantA, userA, "Synthetic approved source claim.", {
        moleculeId: moleculeA, brandId: brandA, status: "approved",
      });
      const locId = await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "pt",
        targetLanguageLabel: "Portuguese",
        targetCountryCode: "br",
        localizedText: "Texto sintetico de exemplo.",
      }, userA);

      const [loc] = await listClaimLocalizations(tdb, claimId);
      assert.equal(loc.id, locId);
      assert.equal(loc.approval_status, "draft", "a localization of an approved claim must still start in draft");
      assert.equal(loc.approved_at, null);
      assert.equal(loc.target_country_code, "BR", "country code is normalised to upper case");
    });

    it("runs its own lifecycle without touching the source claim's status", async () => {
      // CMS-274 D274-3: this used to approve a localization of a DRAFT source,
      // which is the defect. A localization still never changes the source's
      // status, but it can only be approved once the source is.
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic source claim, still in draft.", {
        moleculeId: moleculeA, status: "draft",
      });
      const locId = await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "es",
        targetLanguageLabel: "Spanish",
        targetCountryCode: "MX",
        localizedText: "Texto sintetico de ejemplo.",
      }, userA);

      await transitionClaimLocalization(tdb, locId, "under_review", userA);
      await assert.rejects(
        () => transitionClaimLocalization(tdb, locId, "approved", userA),
        (err: unknown) => err instanceof ClaimLibraryValidationError && /source claim is draft/.test(err.message),
      );
      // Moving the localization through review did not touch the source.
      const src = await tdb.get<{ approval_status: string }>(
        "SELECT approval_status FROM claims WHERE id = ?", [claimId],
      );
      assert.equal(src!.approval_status, "draft");

      await tdb.run("UPDATE claims SET approval_status = 'approved' WHERE id = ?", [claimId]);
      const approved = await transitionClaimLocalization(tdb, locId, "approved", userA);
      assert.equal(approved.approval_status, "approved");
      assert.notEqual(approved.approved_at, null);
    });

    it("lets two markets of the same claim sit at different statuses simultaneously", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim cleared in one market only.", {
        moleculeId: moleculeA, status: "approved",
      });
      const usLoc = await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "en", targetLanguageLabel: "English",
        targetCountryCode: "US", localizedText: "Synthetic US wording.",
      }, userA);
      const brLoc = await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese",
        targetCountryCode: "BR", localizedText: "Texto sintetico BR.",
      }, userA);

      await transitionClaimLocalization(tdb, usLoc, "under_review", userA);
      await transitionClaimLocalization(tdb, usLoc, "approved", userA);

      const locs = await listClaimLocalizations(tdb, claimId);
      const byCountry = Object.fromEntries(locs.map((l) => [l.target_country_code, l.approval_status]));
      assert.equal(byCountry.US, "approved");
      assert.equal(byCountry.BR, "draft", "the Brazilian version is unaffected by the US approval");
      assert.equal(locs.find((l) => l.id === brLoc)!.approval_status, "draft");
    });

    it("keys on language AND country, so pt-BR and pt-PT can coexist", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim for two Portuguese markets.", {
        moleculeId: moleculeA,
      });
      await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese",
        targetCountryCode: "BR", localizedText: "Texto BR.",
      }, userA);
      await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "pt", targetLanguageLabel: "Portuguese",
        targetCountryCode: "PT", localizedText: "Texto PT.",
      }, userA);
      assert.equal((await listClaimLocalizations(tdb, claimId)).length, 2);

      // ...but the same (language, country) pair twice is a duplicate.
      await assert.rejects(
        () => createClaimLocalization(tdb, claimId, {
          targetLanguageCode: "pt", targetLanguageLabel: "Portuguese",
          targetCountryCode: "BR", localizedText: "Outro texto BR.",
        }, userA),
        ClaimLibraryValidationError,
      );
    });

    it("refuses illegal transitions and refuses to withdraw without a reason", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim for transition rules.", {
        moleculeId: moleculeA, status: "approved", // approving a localization needs an approved source (CMS-274)
      });
      const locId = await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "de", targetLanguageLabel: "German",
        targetCountryCode: "DE", localizedText: "Synthetischer Text.",
      }, userA);

      // draft -> approved is not a legal move; it must go through review.
      await assert.rejects(
        () => transitionClaimLocalization(tdb, locId, "approved", userA),
        (err: unknown) => err instanceof ClaimLibraryValidationError && /Cannot move/.test(err.message),
      );

      await transitionClaimLocalization(tdb, locId, "under_review", userA);
      await transitionClaimLocalization(tdb, locId, "approved", userA);

      await assert.rejects(
        () => transitionClaimLocalization(tdb, locId, "withdrawn", userA, "   "),
        (err: unknown) => err instanceof ClaimLibraryValidationError && /reason is required/.test(err.message),
      );

      const withdrawn = await transitionClaimLocalization(
        tdb, locId, "withdrawn", userA, "Synthetic withdrawal reason.",
      );
      assert.equal(withdrawn.approval_status, "withdrawn");
      assert.equal(withdrawn.withdrawn_reason, "Synthetic withdrawal reason.");
    });

    it("refuses to edit the text of a decided localization", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim for text immutability.", {
        moleculeId: moleculeA, status: "approved", // approving a localization needs an approved source (CMS-274)
      });
      const locId = await createClaimLocalization(tdb, claimId, {
        targetLanguageCode: "fr", targetLanguageLabel: "French",
        targetCountryCode: "FR", localizedText: "Texte synthetique.",
      }, userA);

      // Editable while in draft.
      await updateClaimLocalizationText(tdb, locId, "Texte synthetique revise.");
      await transitionClaimLocalization(tdb, locId, "under_review", userA);
      await transitionClaimLocalization(tdb, locId, "approved", userA);

      await assert.rejects(
        () => updateClaimLocalizationText(tdb, locId, "Texte apres approbation."),
        (err: unknown) => err instanceof ClaimLibraryValidationError && /Cannot edit/.test(err.message),
      );
    });

    it("does not leak localizations across tenants", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      const claimA = await makeClaim(tenantA, userA, "Tenant A synthetic claim for isolation.", {
        moleculeId: moleculeA,
      });
      await createClaimLocalization(tdbA, claimA, {
        targetLanguageCode: "it", targetLanguageLabel: "Italian",
        targetCountryCode: "IT", localizedText: "Testo sintetico.",
      }, userA);

      assert.equal((await listClaimLocalizations(tdbB, claimA)).length, 0);
      assert.equal((await listClaimLocalizations(tdbA, claimA)).length, 1);

      // Tenant B cannot create a localization against tenant A's claim either:
      // the claim lookup inside createClaimLocalization is tenant-scoped.
      await assert.rejects(
        () => createClaimLocalization(tdbB, claimA, {
          targetLanguageCode: "it", targetLanguageLabel: "Italian",
          targetCountryCode: "IT", localizedText: "Testo di un altro tenant.",
        }, userB),
        (err: unknown) => err instanceof ClaimLibraryValidationError && /Claim not found/.test(err.message),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Indication / molecule consistency
  // -------------------------------------------------------------------------
  describe("indication linkage", () => {
    it("accepts a null indication for any claim", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assertIndicationMatchesMolecule(tdb, null, moleculeA);
      await assertIndicationMatchesMolecule(tdb, null, null);
    });

    it("accepts an indication belonging to the claim's own molecule", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assertIndicationMatchesMolecule(tdb, indicationA, moleculeA);
    });

    it("rejects an indication belonging to a DIFFERENT molecule", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => assertIndicationMatchesMolecule(tdb, indicationA2, moleculeA),
        (err: unknown) =>
          err instanceof ClaimLibraryValidationError &&
          /does not belong to the selected Molecule/.test(err.message),
      );
    });

    it("rejects an indication on a claim that names no molecule", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => assertIndicationMatchesMolecule(tdb, indicationA, null),
        (err: unknown) =>
          err instanceof ClaimLibraryValidationError && /must name a Molecule/.test(err.message),
      );
    });

    it("rejects an inactive indication", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => assertIndicationMatchesMolecule(tdb, indicationInactive, moleculeA),
        (err: unknown) =>
          err instanceof ClaimLibraryValidationError && /not active/.test(err.message),
      );
    });

    it("rejects another tenant's indication", async () => {
      const tdbB = getTenantDb(db, tenantB);
      // indicationA belongs to tenant A. Tenant B must not be able to use it,
      // and must get the generic "not a valid Indication" answer rather than
      // anything that confirms the row exists somewhere.
      await assert.rejects(
        () => assertIndicationMatchesMolecule(tdbB, indicationA, moleculeB),
        (err: unknown) =>
          err instanceof ClaimLibraryValidationError && /valid Indication/.test(err.message),
      );
    });
  });
});
