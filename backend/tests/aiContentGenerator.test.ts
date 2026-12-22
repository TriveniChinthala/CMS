import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { screenClaimText } from "../src/services/complianceScreen.js";
import { generateContent } from "../src/services/aiContentGenerator.js";
import { AiUnavailableError, isAiAvailable } from "../src/services/aiClient.js";

// ---------------------------------------------------------------------------
// Phase 2 — AI content generation assistant.
//   - screenClaimText: the shared heuristic (also used by MCP's
//     check_claim_compliance) flags what it should and nothing it shouldn't.
//   - generateContent: MUST degrade gracefully (AiUnavailableError, never a
//     crash) when ANTHROPIC_API_KEY is unset — the test env has no key, so
//     this exercises exactly the path every real "no key configured"
//     deployment hits.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
let tenantId: number;

describe("screenClaimText", () => {
  it("flags an unqualified superlative as a blocking finding", () => {
    const result = screenClaimText("This is the safest option available.", []);
    assert.equal(result.passed, false);
    assert.ok(result.findings.some((f) => f.rule_key === "no_superlatives_unqualified" && f.severity === "must"));
  });

  it("passes plain, unremarkable copy with no rules configured", () => {
    const result = screenClaimText("Ask your doctor if this treatment is right for you.", []);
    assert.equal(result.passed, true);
    assert.equal(result.findings.length, 0);
  });

  it("adds an info-level substantiation reminder when the country requires it", () => {
    const result = screenClaimText("Reduces symptoms in most patients.", [
      { rule_key: "substantiation_required", severity: "must" },
    ]);
    assert.ok(result.findings.some((f) => f.rule_key === "substantiation_required" && f.severity === "info"));
    assert.equal(result.passed, true); // info-only findings never fail the screen
  });
});

describe("generateContent — graceful degradation", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('ai-gen-t1','ai-gen-t1') RETURNING id");
    tenantId = t.rows[0].id;
  });

  after(async () => {
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("throws AiUnavailableError instead of crashing when no API key is configured", async () => {
    // This test env has no ANTHROPIC_API_KEY (see tests/helpers/loadTestEnv.ts) —
    // asserting on isAiAvailable() first makes that assumption explicit rather
    // than silently skipping the real check if the environment ever changes.
    assert.equal(isAiAvailable(), false);
    const tdb = getTenantDb(db, tenantId);
    await assert.rejects(
      () => generateContent(tdb, { brandId: 1, countryCode: "IN", contentType: "promotional", instructions: "x" }),
      AiUnavailableError,
    );
  });
});
