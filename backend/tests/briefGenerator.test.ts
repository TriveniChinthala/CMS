import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { AiUnavailableError, isAiAvailable } from "../src/services/aiClient.js";
import {
  generateFromBrief, fetchApprovedClaims, fetchClaimPiReferences, fetchPairedSafetyClaims,
  estimateCharBudget, truncateToBudget,
} from "../src/services/briefGenerator.js";

// ---------------------------------------------------------------------------
// "Generate from Brief" — the claims-library and PI-reference plumbing is
// real DB logic and fully testable without AI; the creative-copy step is
// gated the same way as every other AI feature (AiUnavailableError, no side
// effects, matching Phase 2/6/7's established contract).
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantId: number;
let userId: number;
let brandId: number;
let efficacyClaimId: number;
let safetyClaimId: number;
let unpairedClaimId: number;
let piSectionId: number;

describe("briefGenerator — claims/PI/pairing plumbing", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('brief-t1','brief-t1') RETURNING id");
    tenantId = t.rows[0].id;
    const u = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'author@brief-t1','x') RETURNING id",
      [tenantId],
    );
    userId = u.rows[0].id;
    const brand = await pool.query("INSERT INTO brands (tenant_id, name) VALUES ($1,'Empazox-L') RETURNING id", [tenantId]);
    brandId = brand.rows[0].id;

    const piDoc = await pool.query(
      "INSERT INTO pi_documents (tenant_id, brand_id, country_code, version, status) VALUES ($1,$2,'VN','1.0','active') RETURNING id",
      [tenantId, brandId],
    );
    const piSection = await pool.query(
      "INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, content, ordinal) VALUES ($1,$2,'Cardiovascular Outcomes','...trial data...',1) RETURNING id",
      [tenantId, piDoc.rows[0].id],
    );
    piSectionId = piSection.rows[0].id;

    const efficacy = await pool.query(
      "INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by) VALUES ($1,'Reduces major adverse cardiovascular events by 20%.','efficacy',$2,'approved',$3) RETURNING id",
      [tenantId, brandId, userId],
    );
    efficacyClaimId = efficacy.rows[0].id;
    const safety = await pool.query(
      "INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by) VALUES ($1,'See Warnings and Precautions for hypoglycemia risk.','safety',$2,'approved',$3) RETURNING id",
      [tenantId, brandId, userId],
    );
    safetyClaimId = safety.rows[0].id;
    const unpaired = await pool.query(
      "INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by) VALUES ($1,'Once-daily dosing.','efficacy',$2,'approved',$3) RETURNING id",
      [tenantId, brandId, userId],
    );
    unpairedClaimId = unpaired.rows[0].id;

    await pool.query(
      "INSERT INTO claim_pi_sections (tenant_id, claim_id, pi_section_id) VALUES ($1,$2,$3)",
      [tenantId, efficacyClaimId, piSectionId],
    );
    await pool.query(
      "INSERT INTO claim_pairings (tenant_id, efficacy_claim_id, safety_claim_id) VALUES ($1,$2,$3)",
      [tenantId, efficacyClaimId, safetyClaimId],
    );
  });

  after(async () => {
    await pool.query("DELETE FROM claim_pairings WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM claim_pi_sections WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM claims WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM pi_sections WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM pi_documents WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM brands WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("fetches only approved claims matching the given ids", async () => {
    const tdb = getTenantDb(db, tenantId);
    const claims = await fetchApprovedClaims(tdb, [efficacyClaimId, safetyClaimId, 999999]);
    assert.equal(claims.length, 2);
    assert.ok(claims.every((c) => [efficacyClaimId, safetyClaimId].includes(c.id)));
  });

  it("resolves a claim's real PI section reference via claim_pi_sections", async () => {
    const tdb = getTenantDb(db, tenantId);
    const refs = await fetchClaimPiReferences(tdb, [efficacyClaimId, unpairedClaimId]);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].claimId, efficacyClaimId);
    assert.equal(refs[0].sectionName, "Cardiovascular Outcomes");
  });

  it("finds the real paired safety claim for an efficacy claim, and reports unpaired ones", async () => {
    const tdb = getTenantDb(db, tenantId);
    const { paired, unpairedClaimIds } = await fetchPairedSafetyClaims(tdb, [efficacyClaimId, unpairedClaimId]);
    assert.equal(paired.length, 1);
    assert.equal(paired[0].claimId, safetyClaimId);
    assert.deepEqual(unpairedClaimIds, [unpairedClaimId]);
  });

  it("tenant-scopes claim fetches (a claim id from another tenant resolves to nothing)", async () => {
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('brief-t2','brief-t2') RETURNING id");
    const tdb2 = getTenantDb(db, t2.rows[0].id);
    assert.equal((await fetchApprovedClaims(tdb2, [efficacyClaimId])).length, 0);
    await pool.query("DELETE FROM tenants WHERE id = $1", [t2.rows[0].id]);
  });

  it("prefers a brand-specific template over the tenant-wide standard, and falls back correctly for a different brand", async () => {
    // Regression: an earlier `ORDER BY (brand_id = ?) DESC` ranking looked
    // right but breaks on ties (NULL = x is NULL, not false in SQL), which
    // made an unrelated OTHER brand's specific template outrank the correct
    // tenant-wide fallback. The real query now filters candidates first
    // (brand_id = ? OR brand_id IS NULL) instead of trying to rank all of
    // them in one expression.
    const tdb = getTenantDb(db, tenantId);
    const otherBrand = await pool.query("INSERT INTO brands (tenant_id, name) VALUES ($1,'OtherBrand') RETURNING id", [tenantId]);
    const otherBrandId = otherBrand.rows[0].id;
    await pool.query(
      "INSERT INTO design_templates (tenant_id, name, subtype_code, brand_id) VALUES ($1,'Standard Email','email',NULL)",
      [tenantId],
    );
    await pool.query(
      "INSERT INTO design_templates (tenant_id, name, subtype_code, brand_id) VALUES ($1,'Brand-Specific Email','email',$2)",
      [tenantId, brandId],
    );
    const sql = `SELECT name FROM design_templates WHERE subtype_code = ? AND is_active = 1 AND (brand_id = ? OR brand_id IS NULL)
                 ORDER BY brand_id NULLS LAST LIMIT 1`;
    const forThisBrand = await tdb.get<{ name: string }>(sql, ["email", brandId]);
    const forOtherBrand = await tdb.get<{ name: string }>(sql, ["email", otherBrandId]);
    assert.equal(forThisBrand?.name, "Brand-Specific Email");
    assert.equal(forOtherBrand?.name, "Standard Email");
    await pool.query("DELETE FROM design_templates WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM brands WHERE id = $1", [otherBrandId]);
  });

  it("generateFromBrief degrades gracefully (no side effects) with no ANTHROPIC_API_KEY configured", async () => {
    assert.equal(isAiAvailable(), false);
    const tdb = getTenantDb(db, tenantId);
    const before = await pool.query("SELECT COUNT(*) AS n FROM documents WHERE tenant_id = $1", [tenantId]);
    await assert.rejects(
      () => generateFromBrief(db, tdb, tenantId, {
        brandId, countryCode: "VN", objectTypeId: 1, documentTypeId: 1,
        brief: "Empazox-L CV outcomes visual aid for endocrinologists in Vietnam.",
        claimIds: [efficacyClaimId], actingUserId: userId,
      }),
      AiUnavailableError,
    );
    const after = await pool.query("SELECT COUNT(*) AS n FROM documents WHERE tenant_id = $1", [tenantId]);
    assert.equal(before.rows[0].n, after.rows[0].n, "no document should be created when AI is unavailable");
  });

  it("estimateCharBudget: a short single-line headline box budgets far less than a tall multi-line paragraph box (regression: unbounded AI copy overflowing a zone)", () => {
    const headlineBox = estimateCharBudget(680, 60, 36); // one line, large display font
    const paragraphBox = estimateCharBudget(321, 227, 18); // body_text half-column, from the real Standard Brochure template
    assert.ok(headlineBox > 0, `expected a positive budget for the headline box, got ${headlineBox}`);
    assert.ok(paragraphBox > headlineBox, `expected the taller paragraph box to budget more than the one-line headline box: ${paragraphBox} vs ${headlineBox}`);
  });

  it("truncateToBudget: leaves text under budget untouched", () => {
    assert.equal(truncateToBudget("short headline", 80), "short headline");
  });

  it("truncateToBudget: cuts at a word boundary with an ellipsis, never mid-word", () => {
    const long = "Demonstrated Cardiovascular Protection in High-Risk Patients With Type 2 Diabetes";
    const result = truncateToBudget(long, 40);
    assert.ok(result.length <= 41, `expected <=41 chars (40 + ellipsis), got ${result.length}: ${result}`);
    assert.ok(result.endsWith("…"), `expected an ellipsis, got: ${result}`);
    assert.ok(!result.slice(0, -1).endsWith(" "), `should trim trailing space before the ellipsis: ${result}`);
    assert.ok(long.startsWith(result.slice(0, -1)), `truncated text should be a prefix of the original: ${result}`);
  });
});
