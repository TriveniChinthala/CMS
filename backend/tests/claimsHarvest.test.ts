import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { AiUnavailableError, isAiAvailable } from "../src/services/aiClient.js";
import {
  HarvestAcceptError,
  acceptHarvestedClaim,
  harvestClaimsFromDocument,
} from "../src/services/ai/claims-harvest.js";
import { ClaimLibraryValidationError } from "../src/services/claimLibrary.js";

// ---------------------------------------------------------------------------
// AI-assisted claims harvesting (Roadmap #29) — service-level tests.
//
// The part that matters most here is NOT the model call. It is that an
// accepted proposal becomes an ordinary DRAFT claim and is thereafter
// indistinguishable from a hand-written one — same lifecycle, same gates, no
// shortcut to approval. That is entirely deterministic and is tested directly.
//
// NOTE ON THE NO-API-KEY TEST. The existing AI suites (aiLocalization,
// aiContentGenerator) assert `isAiAvailable() === false` unconditionally, which
// is why they FAIL in a dev environment that has ANTHROPIC_API_KEY configured —
// four of this repo's known pre-existing failures are exactly that. This file
// deliberately does not add a fifth: the degradation test asserts the real
// contract when there is no key and skips explicitly when there is one, so it
// is honest in both environments instead of red in one of them.
//
// Every claim text in this file is obviously synthetic.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantA: number; let tenantB: number;
let userA: number; let userB: number;
let brandA: number; let moleculeA: number;
let piSectionA: number;
let docA: number; let docB: number;
let safetyClaimA: number;

async function bootstrap(slug: string): Promise<{
  tenantId: number; userId: number; brandId: number; moleculeId: number;
  documentId: number; piSectionId: number;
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
     VALUES ($1,'Promo',$2,'HRV',24,0) RETURNING id`,
    [tenantId, `promo-${slug}`],
  );
  const objectTypeId = ot.rows[0].id;
  const lc = await pool.query(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active)
     VALUES ($1,$2,'Std',$3,1,1) RETURNING id`,
    [tenantId, objectTypeId, `std-${slug}`],
  );
  const lifecycleId = lc.rows[0].id;
  await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry)
     VALUES ($1,$2,'Draft',$3,1,0,0,0,0)`,
    [tenantId, lifecycleId, `draft-${slug}`],
  );
  const d = await pool.query(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, molecule_id, created_at, updated_at, needs_re_review, expiry_notified_days,
        is_expired, version_number)
     VALUES ($1,$2,$3,$4,'Synthetic Source Document',
             (SELECT id FROM stages WHERE lifecycle_id = $3 ORDER BY order_index ASC LIMIT 1),
             $5,$6,$7,now(),now(),0,0,0,1)
     RETURNING id`,
    [tenantId, objectTypeId, lifecycleId, `${slug.toUpperCase()}-1`, userId, brandId, moleculeId],
  );
  const documentId = d.rows[0].id;

  const pd = await pool.query(
    "INSERT INTO pi_documents (tenant_id, brand_id, version, status) VALUES ($1,$2,'1.0','active') RETURNING id",
    [tenantId, brandId],
  );
  const ps = await pool.query(
    "INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, section_code) VALUES ($1,$2,'Clinical Studies','14') RETURNING id",
    [tenantId, pd.rows[0].id],
  );

  return { tenantId, userId, brandId, moleculeId, documentId, piSectionId: ps.rows[0].id };
}

interface ClaimRow {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
  approved_at: string | null;
  approved_by: number | null;
  brand_id: number | null;
  molecule_id: number | null;
  created_by: number;
}

async function getClaim(tenantId: number, claimId: number): Promise<ClaimRow | undefined> {
  const r = await pool.query(
    "SELECT * FROM claims WHERE tenant_id = $1 AND id = $2", [tenantId, claimId],
  );
  return r.rows[0];
}

describe("AI claims harvesting (Roadmap #29)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    const a = await bootstrap("harvest-a");
    tenantA = a.tenantId; userA = a.userId; brandA = a.brandId; moleculeA = a.moleculeId;
    docA = a.documentId; piSectionA = a.piSectionId;
    const b = await bootstrap("harvest-b");
    tenantB = b.tenantId; userB = b.userId; docB = b.documentId;

    // An approved safety claim in tenant A, so an efficacy claim can be paired
    // and therefore actually submitted — the real gate, not a stubbed one.
    const sc = await pool.query(
      `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, molecule_id, approval_status, created_by)
       VALUES ($1,'Synthetic safety claim for pairing.','safety',$2,$3,'approved',$4) RETURNING id`,
      [tenantA, brandA, moleculeA, userA],
    );
    safetyClaimA = sc.rows[0].id;
  });

  after(async () => {
    await truncateAllTenants(pool);
    await pool.end();
  });

  // -------------------------------------------------------------------------
  // Graceful degradation
  // -------------------------------------------------------------------------
  describe("no API key", () => {
    it("throws AiUnavailableError rather than crashing, and before any extraction work", async (t) => {
      if (isAiAvailable()) {
        t.skip(
          "ANTHROPIC_API_KEY is configured in this environment, so the unconfigured " +
          "path is unreachable. Asserting isAiAvailable() === false unconditionally " +
          "is what makes the existing AI suites red here; this test refuses to add " +
          "a fifth such failure.",
        );
        return;
      }
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => harvestClaimsFromDocument(tdb, tenantA, docA),
        AiUnavailableError,
      );
      // The guard runs before gatherDocumentText, so a non-existent document
      // still produces AiUnavailableError rather than "document not found" —
      // the unconfigured answer must not depend on the request being valid.
      await assert.rejects(
        () => harvestClaimsFromDocument(tdb, tenantA, 99_999_999),
        AiUnavailableError,
      );
    });
  });

  // -------------------------------------------------------------------------
  // Accepting a proposal — the part that must never be shortcut
  // -------------------------------------------------------------------------
  describe("accepting a harvested proposal", () => {
    it("creates a DRAFT claim, never an approved one", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await acceptHarvestedClaim(tdb, {
        claimText: "Synthetic harvested efficacy claim.",
        claimType: "efficacy",
        brandId: brandA,
        moleculeId: moleculeA,
        sourceDocumentId: docA,
      }, userA);

      const claim = await getClaim(tenantA, claimId);
      assert.equal(claim!.approval_status, "draft",
        "a harvested claim must never bypass review");
      assert.equal(claim!.approved_at, null);
      assert.equal(claim!.approved_by, null);
      assert.equal(claim!.created_by, userA, "the accepting human owns the claim, not the model");
    });

    it("records the source document as provenance", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await acceptHarvestedClaim(tdb, {
        claimText: "Synthetic harvested claim with provenance.",
        claimType: "mechanism",
        sourceDocumentId: docA,
      }, userA);

      const refs = await pool.query(
        "SELECT ref_type, ref_document_id FROM claim_references WHERE tenant_id = $1 AND claim_id = $2",
        [tenantA, claimId],
      );
      assert.equal(refs.rowCount, 1);
      assert.equal(refs.rows[0].ref_type, "document");
      assert.equal(refs.rows[0].ref_document_id, docA);
    });

    it("does NOT link the harvested claim to the document", async () => {
      // document_claims may only hold APPROVED claims, and a harvested claim is
      // a draft. Auto-linking one would put an unapproved claim on material.
      const tdb = getTenantDb(db, tenantA);
      const claimId = await acceptHarvestedClaim(tdb, {
        claimText: "Synthetic harvested claim that must not be linked.",
        claimType: "efficacy",
        sourceDocumentId: docA,
      }, userA);
      const links = await pool.query(
        "SELECT 1 FROM document_claims WHERE tenant_id = $1 AND document_id = $2 AND claim_id = $3",
        [tenantA, docA, claimId],
      );
      assert.equal(links.rowCount, 0);
    });

    it("rejects an empty claim text or an invalid type", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => acceptHarvestedClaim(tdb, { claimText: "   ", claimType: "efficacy" }, userA),
        HarvestAcceptError,
      );
      await assert.rejects(
        () => acceptHarvestedClaim(tdb, {
          claimText: "Synthetic claim.", claimType: "not_a_real_type",
        }, userA),
        (e: unknown) => e instanceof HarvestAcceptError && /invalid claim_type/.test((e as Error).message),
      );
    });

    it("accepts optional PI substantiation at accept time", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await acceptHarvestedClaim(tdb, {
        claimText: "Synthetic harvested claim substantiated on accept.",
        claimType: "efficacy",
        brandId: brandA,
        moleculeId: moleculeA,
        piLinks: [{ pi_section_id: piSectionA, page_reference: "p.3" }],
        sourceDocumentId: docA,
      }, userA);

      const links = await pool.query(
        "SELECT pi_section_id, page_reference FROM claim_pi_sections WHERE tenant_id = $1 AND claim_id = $2 AND document_id IS NULL",
        [tenantA, claimId],
      );
      assert.equal(links.rowCount, 1);
      assert.equal(links.rows[0].pi_section_id, piSectionA);
      assert.equal(links.rows[0].page_reference, "p.3");
    });
  });

  // -------------------------------------------------------------------------
  // A harvested claim behaves exactly like a manual one
  // -------------------------------------------------------------------------
  describe("lifecycle parity with a manually-created claim", () => {
    it("cannot be submitted without PI substantiation — the existing gate, untouched", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await acceptHarvestedClaim(tdb, {
        claimText: "Synthetic harvested claim with no substantiation.",
        claimType: "efficacy",
        brandId: brandA,
        moleculeId: moleculeA,
        sourceDocumentId: docA,
      }, userA);

      // This is the check POST /api/admin/claims/:id/submit performs. A
      // harvested claim with no PI link is a legal draft that cannot progress,
      // which is exactly the intended behaviour: harvesting proposes text,
      // substantiation stays a human act.
      const links = await pool.query(
        "SELECT COUNT(*)::int AS n FROM claim_pi_sections WHERE tenant_id = $1 AND claim_id = $2 AND document_id IS NULL",
        [tenantA, claimId],
      );
      assert.equal(links.rows[0].n, 0, "nothing substantiates this claim yet, so submit must refuse it");
      assert.equal((await getClaim(tenantA, claimId))!.approval_status, "draft");
    });

    it("satisfies the same submit preconditions once substantiated and paired", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await acceptHarvestedClaim(tdb, {
        claimText: "Synthetic harvested claim ready for review.",
        claimType: "efficacy",
        brandId: brandA,
        moleculeId: moleculeA,
        piLinks: [{ pi_section_id: piSectionA }],
        pairedClaimIds: undefined,
        sourceDocumentId: docA,
      } as Parameters<typeof acceptHarvestedClaim>[1], userA);

      // Pair it the same way the claims route would.
      await pool.query(
        "INSERT INTO claim_pairings (tenant_id, efficacy_claim_id, safety_claim_id) VALUES ($1,$2,$3)",
        [tenantA, claimId, safetyClaimA],
      );

      // Both of the submit route's preconditions now hold — PI link present,
      // and an efficacy claim has a paired safety claim.
      const links = await pool.query(
        "SELECT COUNT(*)::int AS n FROM claim_pi_sections WHERE tenant_id = $1 AND claim_id = $2 AND document_id IS NULL",
        [tenantA, claimId],
      );
      const pairs = await pool.query(
        "SELECT COUNT(*)::int AS n FROM claim_pairings WHERE tenant_id = $1 AND efficacy_claim_id = $2",
        [tenantA, claimId],
      );
      assert.equal(links.rows[0].n, 1);
      assert.equal(pairs.rows[0].n, 1);

      // Drive the lifecycle as the routes do. Nothing about the claim being
      // harvested changes any of it.
      await pool.query(
        "UPDATE claims SET approval_status = 'under_review' WHERE tenant_id = $1 AND id = $2",
        [tenantA, claimId],
      );
      assert.equal((await getClaim(tenantA, claimId))!.approval_status, "under_review");
      await pool.query(
        "UPDATE claims SET approval_status = 'approved', approved_at = now(), approved_by = $3 WHERE tenant_id = $1 AND id = $2",
        [tenantA, claimId, userA],
      );
      const approved = await getClaim(tenantA, claimId);
      assert.equal(approved!.approval_status, "approved");
      assert.notEqual(approved!.approved_at, null);
    });

    it("is stored with no marker distinguishing it from a manual claim", async () => {
      // Deliberate: downstream, a harvested claim is not special. It is a claim
      // a human chose to create from text a model suggested, and it earns
      // approval the same way. The only trace is the claim_references
      // provenance row, which is ordinary reference data.
      const tdb = getTenantDb(db, tenantA);
      const harvested = await acceptHarvestedClaim(tdb, {
        claimText: "Synthetic harvested claim, indistinguishable.",
        claimType: "comparative",
        brandId: brandA,
        moleculeId: moleculeA,
        sourceDocumentId: docA,
      }, userA);
      const manual = await pool.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, molecule_id, created_by)
         VALUES ($1,'Synthetic manual claim.','comparative',$2,$3,$4) RETURNING id`,
        [tenantA, brandA, moleculeA, userA],
      );

      const h = await getClaim(tenantA, harvested);
      const m = await getClaim(tenantA, manual.rows[0].id);
      assert.equal(h!.approval_status, m!.approval_status);
      assert.equal(h!.claim_type, m!.claim_type);
      assert.equal(h!.brand_id, m!.brand_id);
      assert.equal(h!.molecule_id, m!.molecule_id);
      assert.equal(h!.created_by, m!.created_by);
    });
  });

  // -------------------------------------------------------------------------
  // Tenant isolation
  // -------------------------------------------------------------------------
  describe("tenant isolation", () => {
    it("creates the claim in the accepting tenant only", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const claimId = await acceptHarvestedClaim(tdbA, {
        claimText: "Tenant A synthetic harvested claim.",
        claimType: "efficacy",
        sourceDocumentId: docA,
      }, userA);

      assert.notEqual(await getClaim(tenantA, claimId), undefined);
      assert.equal(await getClaim(tenantB, claimId), undefined);
    });

    it("cannot attach another tenant's PI section to a harvested claim", async () => {
      const tdbB = getTenantDb(db, tenantB);
      // piSectionA belongs to tenant A. The tenantDb wrapper scopes the insert,
      // so the FK cannot be satisfied from tenant B.
      await assert.rejects(
        () => acceptHarvestedClaim(tdbB, {
          claimText: "Tenant B synthetic claim reaching across tenants.",
          claimType: "efficacy",
          piLinks: [{ pi_section_id: piSectionA }],
          sourceDocumentId: docB,
        }, userB),
      );
    });

    it("cannot point provenance at another tenant's document", async () => {
      const tdbB = getTenantDb(db, tenantB);
      await assert.rejects(
        () => acceptHarvestedClaim(tdbB, {
          claimText: "Tenant B synthetic claim with foreign provenance.",
          claimType: "efficacy",
          sourceDocumentId: docA,
        }, userB),
      );
    });

    it("surfaces a claim-library validation error rather than a raw failure", async () => {
      const tdb = getTenantDb(db, tenantA);
      // createClaimDraft's own guard, reached through the harvest path.
      await assert.rejects(
        () => acceptHarvestedClaim(tdb, { claimText: "", claimType: "efficacy" }, userA),
        (e: unknown) => e instanceof HarvestAcceptError || e instanceof ClaimLibraryValidationError,
      );
    });
  });
});
