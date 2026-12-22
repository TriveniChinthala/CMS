import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { AiUnavailableError, isAiAvailable } from "../src/services/aiClient.js";
import {
  localizeDocument,
  tryParseJsonObject,
  computeClaimsMappingAndRegulatoryDiff,
} from "../src/services/aiLocalization.js";
import { extractTextFields } from "../src/services/documentText.js";

// ---------------------------------------------------------------------------
// Phase 6 — AI localization agent.
//   - Pure helpers: field extraction and defensive JSON parsing of the
//     model's response (a model can wrap JSON in prose despite instructions).
//   - localizeDocument MUST degrade gracefully with no ANTHROPIC_API_KEY,
//     same contract as Phase 2's generateContent.
// ---------------------------------------------------------------------------

describe("extractTextFields", () => {
  it("keeps only non-empty string values", () => {
    const result = extractTextFields({ headline: "Hello", count: 3, empty: "  ", flag: true, body: "World" });
    assert.deepEqual(result, { headline: "Hello", body: "World" });
  });
});

describe("tryParseJsonObject", () => {
  it("parses a clean JSON object", () => {
    assert.deepEqual(tryParseJsonObject('{"a":"b"}'), { a: "b" });
  });

  it("extracts JSON embedded in surrounding prose", () => {
    assert.deepEqual(tryParseJsonObject('Here you go:\n{"a":"b"}\nHope that helps!'), { a: "b" });
  });

  it("returns null for non-JSON or a JSON array", () => {
    assert.equal(tryParseJsonObject("not json at all"), null);
    assert.equal(tryParseJsonObject("[1,2,3]"), null);
  });
});

describe("computeClaimsMappingAndRegulatoryDiff", () => {
  it("maps approved same-product claims and flags country-specific rule deltas", async () => {
    const tdb = {
      all: async (query: string, params: unknown[] = []) => {
        if (query.includes("FROM document_claims dc JOIN claims c ON c.id = dc.claim_id")) {
          return [{ id: 10, claim_text: "Works well.", claim_type: "efficacy", molecule_id: 7, brand_id: null }];
        }
        if (query.includes("SELECT DISTINCT c2.id, c2.claim_text")) {
          return [{ id: 55, claim_text: "Works well." }];
        }
        if (query.includes("FROM regulatory_rules")) {
          if (params[0] === "IN") {
            return [{ rule_key: "ind_1", rule_text: "US-specific rule" }];
          }
          if (params[0] === "US") {
            return [
              { rule_key: "ind_1", rule_text: "Updated rule text" },
              { rule_key: "us_only", rule_text: "US only rule" },
            ];
          }
        }
        return [];
      },
    } as any;

    const result = await computeClaimsMappingAndRegulatoryDiff(tdb, 101, {
      id: 101,
      target_country: "IN",
      brand_id: null,
      molecule_id: 7,
      therapy_area_id: null,
      sku_id: null,
      document_type_id: 1,
      content_type: null,
      object_type_id: 1,
      tenant_id: 1,
      title: "Source",
      current_version_id: null,
      version_number: 1,
    }, "US");

    assert.equal(result.claimsMapping[0].mapping_status, "mapped");
    assert.equal(result.claimsMapping[0].target_claim_id, 55);
    assert.equal(result.regulatoryDifferences[0].rule_type, "different");
    assert.equal(result.regulatoryDifferences[1].rule_type, "added");
  });
});

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
let tenantId: number;

describe("localizeDocument — graceful degradation", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('ai-loc-t1','ai-loc-t1') RETURNING id");
    tenantId = t.rows[0].id;
  });

  after(async () => {
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("throws AiUnavailableError instead of crashing when no API key is configured", async () => {
    assert.equal(isAiAvailable(), false);
    const tdb = getTenantDb(db, tenantId);
    await assert.rejects(
      () => localizeDocument(db, tdb, tenantId, {
        documentId: 1, targetLanguageName: "French", targetCountryCode: "IND", actingUserId: 1,
      }),
      AiUnavailableError,
    );
  });
});
