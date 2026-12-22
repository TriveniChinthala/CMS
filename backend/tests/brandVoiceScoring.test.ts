import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { scoreContent } from "../src/services/brandVoiceScoring.js";

// ---------------------------------------------------------------------------
// Phase 3 — brand voice + compliance scoring (pure heuristic, no AI call).
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;
let brand1Id: number;

describe("scoreContent", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('score-t1','score-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('score-t2','score-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
    const b1 = await pool.query("INSERT INTO brands (tenant_id, name) VALUES ($1,'ScoreBrand') RETURNING id", [tenant1Id]);
    brand1Id = b1.rows[0].id;
    await pool.query(
      `INSERT INTO brand_voice_guidelines (tenant_id, brand_id, tone, preferred_terms, prohibited_terms)
       VALUES ($1, $2, 'warm and reassuring', '["once-daily"]', '["miracle"]')`,
      [tenant1Id, brand1Id],
    );
    await pool.query(
      `INSERT INTO regulatory_rules (tenant_id, country_code, rule_key, rule_text, severity)
       VALUES ($1, 'IN', 'substantiation_required', 'Every claim must be substantiated.', 'must')`,
      [tenant1Id],
    );
    // Migration 040 only seeds compliance_screening_terms for tenants that
    // already existed at migration time — same fresh-tenant caveat as
    // regulatory_rules above.
    await pool.query("INSERT INTO compliance_screening_terms (tenant_id, term) VALUES ($1, 'safest')", [tenant1Id]);
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM compliance_screening_terms WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM regulatory_rules WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM brand_voice_guidelines WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM brands WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("scores clean copy near-perfect", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const result = await scoreContent(tdb, {
      brandId: brand1Id, countryCode: "IN", text: "Ask your doctor about the once-daily dosing option.",
    });
    assert.equal(result.brandVoiceScore, 100);
    assert.ok(result.brandVoiceFindings.some((f) => f.type === "preferred_term_used" && f.term === "once-daily"));
  });

  it("penalizes a prohibited term and an unqualified superlative", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const result = await scoreContent(tdb, {
      brandId: brand1Id, countryCode: "IN", text: "This is a miracle treatment — the safest option available.",
    });
    assert.ok(result.brandVoiceScore < 100);
    assert.ok(result.complianceScore < 100);
    assert.equal(result.passed, false);
    assert.ok(result.brandVoiceFindings.some((f) => f.type === "prohibited_term_used" && f.term === "miracle"));
    assert.ok(result.complianceFindings.some((f) => f.rule_key === "no_superlatives_unqualified"));
  });

  it("rejects a brand id from another tenant", async () => {
    const tdb2 = getTenantDb(db, tenant2Id);
    await assert.rejects(() => scoreContent(tdb2, { brandId: brand1Id, countryCode: "IN", text: "hello" }));
  });
});
