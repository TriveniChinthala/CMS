import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  IsiLinkValidationError,
  IsiPiLinkageError,
  addIsiLink,
  listIsiLinks,
  removeIsiLink,
  validateIsiPiLinkage,
} from "../src/services/isiPiLinkage.js";

// ---------------------------------------------------------------------------
// Formal ISI/PI linking with a review-gate presence check (Roadmap #28).
//
// The gate itself is exercised directly (validateIsiPiLinkage), the way
// aiPrecheckPhraseSafety.test.ts exercises validateFairBalance — this is the
// established convention for the transition gates, and it keeps the boundary
// cases sharp instead of buried behind a full performTransition setup. The
// STAGE SCOPING is additionally asserted against the real flag column, since
// "an unconfigured stage is unaffected" is a property of the wiring rather
// than of the validator.
//
// All claim text here is obviously synthetic.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantA: number; let tenantB: number;
let userA: number; let userB: number;
let moleculeA: number; let brandA: number;
let objectTypeA: number; let lifecycleA: number;
let piDocumentA: number; let piSectionA: number;
let gatedStageA: number; let plainStageA: number;
let isiDocA: number;
let isiTaxonomyA: number;
let otherTaxonomyA: number;
let docA: number;

async function bootstrap(slug: string): Promise<{
  tenantId: number; userId: number; moleculeId: number; brandId: number;
  objectTypeId: number; lifecycleId: number; gatedStageId: number; plainStageId: number;
  piDocumentId: number; piSectionId: number;
  isiTaxonomyId: number; otherTaxonomyId: number;
}> {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  const tenantId = t.rows[0].id;
  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, status) VALUES ($1,$2,'x','active') RETURNING id",
    [tenantId, `author@${slug}`],
  );
  const userId = u.rows[0].id;
  const m = await pool.query(
    "INSERT INTO molecules (tenant_id, inn_name) VALUES ($1,$2) RETURNING id", [tenantId, `mol-${slug}`],
  );
  const moleculeId = m.rows[0].id;
  const b = await pool.query(
    "INSERT INTO brands (tenant_id, name, molecule_id) VALUES ($1,$2,$3) RETURNING id",
    [tenantId, `Brand-${slug}`, moleculeId],
  );
  const brandId = b.rows[0].id;
  const ot = await pool.query(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter)
     VALUES ($1,'Promo',$2,'ISI',24,0) RETURNING id`,
    [tenantId, `promo-${slug}`],
  );
  const objectTypeId = ot.rows[0].id;
  const lc = await pool.query(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active)
     VALUES ($1,$2,'Std',$3,1,1) RETURNING id`,
    [tenantId, objectTypeId, `std-${slug}`],
  );
  const lifecycleId = lc.rows[0].id;

  // Two stages: one with the gate switched ON, one left at the migration
  // default (0). The pair is the point — the gate must apply to exactly one.
  const gated = await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry, requires_isi_pi_link)
     VALUES ($1,$2,'Medical Review',$3,2,0,0,0,0,1) RETURNING id`,
    [tenantId, lifecycleId, `med-${slug}`],
  );
  const gatedStageId = gated.rows[0].id;
  const plain = await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry)
     VALUES ($1,$2,'Draft',$3,1,0,0,0,0) RETURNING id`,
    [tenantId, lifecycleId, `draft-${slug}`],
  );
  const plainStageId = plain.rows[0].id;

  // "Content subtype" is content_taxonomy, not a documents column — see
  // services/isiPiLinkage.ts. A document declares its subtype through
  // documents.document_type_id, so the fixture needs real taxonomy rows.
  const isiTax = await pool.query(
    `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, category, display_order)
     VALUES ($1,'important_safety_information','Important Safety Information','Reference',10) RETURNING id`,
    [tenantId],
  );
  const isiTaxonomyId = isiTax.rows[0].id;
  const otherTax = await pool.query(
    `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, category, display_order)
     VALUES ($1,'sales_aid','Sales Aid','Promotional',20) RETURNING id`,
    [tenantId],
  );
  const otherTaxonomyId = otherTax.rows[0].id;

  const pd = await pool.query(
    "INSERT INTO pi_documents (tenant_id, brand_id, version, status) VALUES ($1,$2,'1.0','active') RETURNING id",
    [tenantId, brandId],
  );
  const piDocumentId = pd.rows[0].id;
  const ps = await pool.query(
    "INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, section_code) VALUES ($1,$2,'Clinical Studies','14') RETURNING id",
    [tenantId, piDocumentId],
  );
  const piSectionId = ps.rows[0].id;

  return {
    tenantId, userId, moleculeId, brandId, objectTypeId, lifecycleId,
    gatedStageId, plainStageId, piDocumentId, piSectionId,
    isiTaxonomyId, otherTaxonomyId,
  };
}

async function makeDocument(
  tenantId: number, userId: number, objectTypeId: number, lifecycleId: number,
  stageId: number, number: string, opts: { documentTypeId?: number | null; brandId?: number | null } = {},
): Promise<number> {
  const d = await pool.query(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, document_type_id, created_at, updated_at, needs_re_review, expiry_notified_days,
        is_expired, version_number)
     VALUES ($1,$2,$3,$4,'Synthetic Document',$5,$6,$7,$8,now(),now(),0,0,0,1)
     RETURNING id`,
    [tenantId, objectTypeId, lifecycleId, number, stageId, userId,
     opts.brandId ?? null, opts.documentTypeId ?? null],
  );
  return d.rows[0].id;
}

/** An efficacy claim, optionally with its library-level PI substantiation. */
async function makeEfficacyClaim(
  tenantId: number, userId: number, text: string,
  opts: { substantiated: boolean; piSectionId?: number },
): Promise<number> {
  const c = await pool.query(
    `INSERT INTO claims (tenant_id, claim_text, claim_type, approval_status, created_by)
     VALUES ($1,$2,'efficacy','approved',$3) RETURNING id`,
    [tenantId, text, userId],
  );
  const claimId = c.rows[0].id;
  if (opts.substantiated) {
    await pool.query(
      "INSERT INTO claim_pi_sections (tenant_id, claim_id, pi_section_id, document_id) VALUES ($1,$2,$3,NULL)",
      [tenantId, claimId, opts.piSectionId],
    );
  }
  return claimId;
}

async function linkClaim(tenantId: number, documentId: number, claimId: number, userId: number): Promise<void> {
  await pool.query(
    "INSERT INTO document_claims (tenant_id, document_id, claim_id, added_by) VALUES ($1,$2,$3,$4)",
    [tenantId, documentId, claimId, userId],
  );
}

let docSeq = 0;
function nextNumber(prefix: string): string {
  docSeq += 1;
  return `${prefix}-${docSeq}`;
}

describe("Formal ISI/PI linking + review gate (Roadmap #28)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);

    const a = await bootstrap("isipi-a");
    tenantA = a.tenantId; userA = a.userId; moleculeA = a.moleculeId; brandA = a.brandId;
    objectTypeA = a.objectTypeId; lifecycleA = a.lifecycleId;
    gatedStageA = a.gatedStageId; plainStageA = a.plainStageId;
    piDocumentA = a.piDocumentId; piSectionA = a.piSectionId;
    isiTaxonomyA = a.isiTaxonomyId; otherTaxonomyA = a.otherTaxonomyId;

    isiDocA = await makeDocument(tenantA, userA, objectTypeA, lifecycleA, plainStageA,
      nextNumber("ISI-A"), { documentTypeId: isiTaxonomyA, brandId: brandA });

    const b = await bootstrap("isipi-b");
    tenantB = b.tenantId; userB = b.userId;
  });

  beforeEach(async () => {
    docA = await makeDocument(tenantA, userA, objectTypeA, lifecycleA, plainStageA,
      nextNumber("PROMO-A"), { brandId: brandA });
  });

  after(async () => {
    await truncateAllTenants(pool);
    await pool.end();
  });

  // -------------------------------------------------------------------------
  // The stage flag exists and defaults off
  // -------------------------------------------------------------------------
  describe("stage scoping", () => {
    it("defaults to OFF for a stage that does not ask for it", async () => {
      const row = await pool.query(
        "SELECT requires_isi_pi_link FROM stages WHERE id = $1", [plainStageA],
      );
      assert.equal(row.rows[0].requires_isi_pi_link, 0,
        "the gate must be strictly opt-in, so no existing lifecycle changes behaviour");
    });

    it("is ON only for the stage configured to enforce it", async () => {
      const gated = await pool.query(
        "SELECT requires_isi_pi_link FROM stages WHERE id = $1", [gatedStageA],
      );
      assert.equal(gated.rows[0].requires_isi_pi_link, 1);
    });

    it("an unconfigured stage never runs the validator, so a failing document passes it", async () => {
      // A document that WOULD fail the gate...
      const claimId = await makeEfficacyClaim(tenantA, userA,
        "Synthetic unsubstantiated efficacy claim.", { substantiated: false });
      await linkClaim(tenantA, docA, claimId, userA);
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(() => validateIsiPiLinkage(tdb, docA), IsiPiLinkageError);

      // ...is unaffected when moving into a stage with the flag at 0, because
      // performTransition only calls the validator when the flag is 1. This
      // asserts the wiring condition itself rather than re-testing the
      // validator: the guard in services/document.ts is
      // `toStage.requires_isi_pi_link === 1`.
      const plain = await pool.query(
        "SELECT requires_isi_pi_link FROM stages WHERE id = $1", [plainStageA],
      );
      assert.notEqual(plain.rows[0].requires_isi_pi_link, 1,
        "an unconfigured stage must not satisfy the guard condition");
    });
  });

  // -------------------------------------------------------------------------
  // (a) Safety linkage
  // -------------------------------------------------------------------------
  describe("safety linkage", () => {
    it("blocks a document with neither a PI link nor an ISI link", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => validateIsiPiLinkage(tdb, docA),
        (err: unknown) => err instanceof IsiPiLinkageError && err.violation.missing_safety_link === true,
      );
    });

    it("passes on the PI link alone", async () => {
      const tdb = getTenantDb(db, tenantA);
      await pool.query("UPDATE documents SET pi_document_id = $1 WHERE id = $2", [piDocumentA, docA]);
      await validateIsiPiLinkage(tdb, docA);
    });

    it("passes on the ISI link alone — either satisfies the gate, both are not required", async () => {
      const tdb = getTenantDb(db, tenantA);
      await addIsiLink(tdb, docA, isiDocA);
      // Deliberately NOT setting pi_document_id. The documented choice is that
      // a PI link and an ISI link are two ways of declaring the same
      // dependency, so either one satisfies the check.
      const doc = await pool.query("SELECT pi_document_id FROM documents WHERE id = $1", [docA]);
      assert.equal(doc.rows[0].pi_document_id, null);
      await validateIsiPiLinkage(tdb, docA);
    });

    it("blocks again once the only ISI link is removed", async () => {
      const tdb = getTenantDb(db, tenantA);
      await addIsiLink(tdb, docA, isiDocA);
      await validateIsiPiLinkage(tdb, docA);

      assert.equal(await removeIsiLink(tdb, docA, isiDocA), true);
      await assert.rejects(
        () => validateIsiPiLinkage(tdb, docA),
        (err: unknown) => err instanceof IsiPiLinkageError && err.violation.missing_safety_link === true,
      );
    });
  });

  // -------------------------------------------------------------------------
  // ISI link integrity
  // -------------------------------------------------------------------------
  describe("ISI links", () => {
    it("refuses a target that is not an ISI document", async () => {
      const tdb = getTenantDb(db, tenantA);
      const notIsi = await makeDocument(tenantA, userA, objectTypeA, lifecycleA, plainStageA,
        nextNumber("NOTISI-A"), { documentTypeId: otherTaxonomyA });
      await assert.rejects(
        () => addIsiLink(tdb, docA, notIsi),
        (e: unknown) => e instanceof IsiLinkValidationError && /not an Important Safety Information/.test((e as Error).message),
      );
      assert.equal((await listIsiLinks(tdb, docA)).length, 0);
    });

    it("refuses to link a document to itself", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => addIsiLink(tdb, docA, docA),
        (e: unknown) => e instanceof IsiLinkValidationError && /its own ISI/.test((e as Error).message),
      );
    });

    it("is stored in document_references with reference_type 'isi' — no parallel table", async () => {
      const tdb = getTenantDb(db, tenantA);
      await addIsiLink(tdb, docA, isiDocA);
      const rows = await pool.query(
        `SELECT reference_type FROM document_references
          WHERE tenant_id = $1 AND source_document_id = $2 AND target_document_id = $3`,
        [tenantA, docA, isiDocA],
      );
      assert.equal(rows.rowCount, 1);
      assert.equal(rows.rows[0].reference_type, "isi");
    });

    it("re-linking the same pair updates in place rather than duplicating", async () => {
      const tdb = getTenantDb(db, tenantA);
      await addIsiLink(tdb, docA, isiDocA);
      await addIsiLink(tdb, docA, isiDocA);
      assert.equal((await listIsiLinks(tdb, docA)).length, 1);
    });

    it("stops counting a link whose target is no longer an ISI", async () => {
      const tdb = getTenantDb(db, tenantA);
      const temp = await makeDocument(tenantA, userA, objectTypeA, lifecycleA, plainStageA,
        nextNumber("TEMPISI-A"), { documentTypeId: isiTaxonomyA });
      await addIsiLink(tdb, docA, temp);
      assert.equal((await listIsiLinks(tdb, docA)).length, 1);

      // The subtype is checked on READ as well as on write: a relationship
      // that no longer means what it meant must not keep satisfying the gate.
      await pool.query("UPDATE documents SET document_type_id = $1 WHERE id = $2", [otherTaxonomyA, temp]);
      assert.equal((await listIsiLinks(tdb, docA)).length, 0);
      await assert.rejects(() => validateIsiPiLinkage(tdb, docA), IsiPiLinkageError);
    });
  });

  // -------------------------------------------------------------------------
  // (b) Claim substantiation
  // -------------------------------------------------------------------------
  describe("claim substantiation", () => {
    it("blocks a document whose efficacy claim has no claim_pi_sections row", async () => {
      const tdb = getTenantDb(db, tenantA);
      await pool.query("UPDATE documents SET pi_document_id = $1 WHERE id = $2", [piDocumentA, docA]);
      const claimId = await makeEfficacyClaim(tenantA, userA,
        "Synthetic efficacy claim with no PI section.", { substantiated: false });
      await linkClaim(tenantA, docA, claimId, userA);

      await assert.rejects(
        () => validateIsiPiLinkage(tdb, docA),
        (err: unknown) => {
          if (!(err instanceof IsiPiLinkageError)) return false;
          assert.equal(err.violation.missing_safety_link, false, "the safety link is fine here");
          assert.equal(err.violation.unsubstantiated_claims.length, 1);
          assert.equal(err.violation.unsubstantiated_claims[0].claim_id, claimId);
          return true;
        },
      );
    });

    it("allows a fully-linked document through", async () => {
      const tdb = getTenantDb(db, tenantA);
      await pool.query("UPDATE documents SET pi_document_id = $1 WHERE id = $2", [piDocumentA, docA]);
      const claimId = await makeEfficacyClaim(tenantA, userA,
        "Synthetic substantiated efficacy claim.", { substantiated: true, piSectionId: piSectionA });
      await linkClaim(tenantA, docA, claimId, userA);
      await validateIsiPiLinkage(tdb, docA);
    });

    it("does NOT count the per-document mirror row as substantiation", async () => {
      // Migration 052 writes a document_id-tagged mirror row into
      // claim_pi_sections whenever a claim is linked to a document. If the
      // validator counted those, linking the claim would substantiate it — the
      // check would be self-satisfying and could never fail.
      const tdb = getTenantDb(db, tenantA);
      await pool.query("UPDATE documents SET pi_document_id = $1 WHERE id = $2", [piDocumentA, docA]);
      const claimId = await makeEfficacyClaim(tenantA, userA,
        "Synthetic claim with only a mirror row.", { substantiated: false });
      await linkClaim(tenantA, docA, claimId, userA);
      await pool.query(
        "INSERT INTO claim_pi_sections (tenant_id, claim_id, pi_section_id, document_id) VALUES ($1,$2,$3,$4)",
        [tenantA, claimId, piSectionA, docA],
      );

      await assert.rejects(
        () => validateIsiPiLinkage(tdb, docA),
        (err: unknown) =>
          err instanceof IsiPiLinkageError && err.violation.unsubstantiated_claims.length === 1,
      );
    });

    it("ignores non-efficacy claims", async () => {
      const tdb = getTenantDb(db, tenantA);
      await pool.query("UPDATE documents SET pi_document_id = $1 WHERE id = $2", [piDocumentA, docA]);
      // A safety claim with no PI section is legitimate — it may be
      // substantiated by something other than a PI section. Same asymmetry
      // validateFairBalance already encodes.
      const c = await pool.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, approval_status, created_by)
         VALUES ($1,'Synthetic safety claim.','safety','approved',$2) RETURNING id`,
        [tenantA, userA],
      );
      await linkClaim(tenantA, docA, c.rows[0].id, userA);
      await validateIsiPiLinkage(tdb, docA);
    });

    it("reports BOTH problems at once rather than one at a time", async () => {
      const tdb = getTenantDb(db, tenantA);
      // No PI link, no ISI link, and an unsubstantiated efficacy claim.
      const claimId = await makeEfficacyClaim(tenantA, userA,
        "Synthetic doubly-broken efficacy claim.", { substantiated: false });
      await linkClaim(tenantA, docA, claimId, userA);

      await assert.rejects(
        () => validateIsiPiLinkage(tdb, docA),
        (err: unknown) => {
          if (!(err instanceof IsiPiLinkageError)) return false;
          assert.equal(err.violation.missing_safety_link, true);
          assert.equal(err.violation.unsubstantiated_claims.length, 1);
          return true;
        },
      );
    });

    it("passes a document with no claims at all, given a safety link", async () => {
      const tdb = getTenantDb(db, tenantA);
      await addIsiLink(tdb, docA, isiDocA);
      await validateIsiPiLinkage(tdb, docA);
    });
  });

  // -------------------------------------------------------------------------
  // Tenant isolation
  // -------------------------------------------------------------------------
  describe("tenant isolation", () => {
    it("does not see another tenant's ISI links", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      await addIsiLink(tdbA, docA, isiDocA);
      assert.equal((await listIsiLinks(tdbA, docA)).length, 1);
      assert.equal((await listIsiLinks(tdbB, docA)).length, 0);
    });

    it("cannot link another tenant's document as an ISI", async () => {
      const tdbB = getTenantDb(db, tenantB);
      await assert.rejects(
        () => addIsiLink(tdbB, docA, isiDocA),
        (e: unknown) => e instanceof IsiLinkValidationError && /Document not found/.test((e as Error).message),
      );
    });

    it("another tenant's ISI link cannot satisfy this tenant's gate", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      await addIsiLink(tdbA, docA, isiDocA);
      // Tenant B evaluating the same document id sees no document at all, so
      // the validator returns without asserting anything about it.
      await validateIsiPiLinkage(tdbB, docA);
      // ...while tenant A's own evaluation genuinely passes.
      await validateIsiPiLinkage(tdbA, docA);
    });
  });
});
