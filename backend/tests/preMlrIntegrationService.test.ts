import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import {
  validatePreMlrDocumentEligibility,
  preparePreMlrReviewPayload,
} from "../src/services/compliance/preMlrIntegrationService.js";

// Helper to construct a typed mock TenantDb for deterministic unit testing
function createMockTenantDb(overrides: {
  get?: (sql: string, params?: unknown[]) => Promise<unknown>;
  all?: (sql: string, params?: unknown[]) => Promise<unknown[]>;
}): TenantDb {
  return {
    get: (overrides.get ?? (async () => undefined)) as TenantDb["get"],
    all: (overrides.all ?? (async () => [])) as TenantDb["all"],
    run: (async () => ({ changes: 0 })) as TenantDb["run"],
    raw: {
      get: (overrides.get ?? (async () => undefined)) as TenantDb["get"],
      all: (overrides.all ?? (async () => [])) as TenantDb["all"],
      run: (async () => ({ changes: 0 })) as TenantDb["run"],
    },
  };
}

describe("Pre-MLR Integration Service Boundary (CMS side)", () => {
  describe("validatePreMlrDocumentEligibility", () => {
    it("returns ineligible if document does not exist", async () => {
      const mockTdb = createMockTenantDb({
        get: async () => undefined,
      });

      const res = await validatePreMlrDocumentEligibility(mockTdb, 9999);
      assert.equal(res.eligible, false);
      assert.ok(res.reasons.some((r) => r.includes("does not exist")));
    });

    it("returns ineligible if document is disabled", async () => {
      const mockTdb = createMockTenantDb({
        get: async () => ({
          id: 10,
          tenant_id: 1,
          brand_id: 2,
          target_country: "USA",
          title: "Disabled Doc",
          is_disabled: 1,
        }),
      });

      const res = await validatePreMlrDocumentEligibility(mockTdb, 10);
      assert.equal(res.eligible, false);
      assert.ok(res.reasons.some((r) => r.includes("disabled")));
    });

    it("reads only columns that exist on documents (no soft-delete column)", async () => {
      let sql = "";
      const mockTdb = createMockTenantDb({ get: async (q) => { sql = q; return undefined; } });
      await validatePreMlrDocumentEligibility(mockTdb, 1);
      assert.ok(!/deleted_at/.test(sql), "documents has no deleted_at column");
    });

    it("returns ineligible if document has no brand assigned", async () => {
      const mockTdb = createMockTenantDb({
        get: async () => ({
          id: 11,
          tenant_id: 1,
          brand_id: null,
          target_country: "USA",
          title: "Brandless Doc",
          deleted_at: null,
        }),
      });

      const res = await validatePreMlrDocumentEligibility(mockTdb, 11);
      assert.equal(res.eligible, false);
      assert.ok(res.reasons.some((r) => r.includes("no brand assigned")));
    });

    it("returns ineligible if target_country is invalid or missing", async () => {
      const mockTdb = createMockTenantDb({
        get: async () => ({
          id: 12,
          tenant_id: 1,
          brand_id: 2,
          target_country: "US", // Invalid 2-letter
          title: "Invalid Country Doc",
          deleted_at: null,
        }),
      });

      const res = await validatePreMlrDocumentEligibility(mockTdb, 12);
      assert.equal(res.eligible, false);
      assert.ok(res.reasons.some((r) => r.includes("not a 3-letter ISO code")));
    });

    it("returns eligible for a fully compliant document", async () => {
      const mockTdb = createMockTenantDb({
        get: async () => ({
          id: 7,
          tenant_id: 1,
          brand_id: 2,
          target_country: "IND",
          title: "ACAROID Detail Aid",
          deleted_at: null,
        }),
      });

      const res = await validatePreMlrDocumentEligibility(mockTdb, 7);
      assert.equal(res.eligible, true);
      assert.equal(res.reasons.length, 0);
      assert.equal(res.document?.brand_id, 2);
      assert.equal(res.document?.target_country, "IND");
    });
  });

  describe("preparePreMlrReviewPayload", () => {
    it("throws an error when document is not eligible", async () => {
      const mockTdb = createMockTenantDb({
        get: async () => undefined,
      });

      await assert.rejects(
        () => preparePreMlrReviewPayload(mockTdb, 9999),
        /not eligible for Pre-MLR review/,
      );
    });

    it("assembles complete Stage 2 context payload cleanly", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [
              { table_name: "pi_documents" },
              { table_name: "pi_sections" },
              { table_name: "claims" },
              { table_name: "document_claims" },
              { table_name: "claim_references" },
              { table_name: "claim_pairings" },
              { table_name: "brand_design_guidelines" },
            ];
          }
          if (sql.includes("FROM pi_sections")) {
            return [
              { id: 1, pi_document_id: 1, section_code: "IND", section_name: "Indication", content: "Indication", ordinal: 1 },
              { id: 2, pi_document_id: 1, section_code: "CON", section_name: "Contraindications", content: "Contraindications", ordinal: 2 },
              { id: 3, pi_document_id: 1, section_code: "DOS", section_name: "Dosage", content: "Dosage", ordinal: 3 },
              { id: 4, pi_document_id: 1, section_code: "WAR", section_name: "Warnings", content: "Warnings", ordinal: 4 },
              { id: 5, pi_document_id: 1, section_code: "ADV", section_name: "Adverse Events", content: "Adverse", ordinal: 5 },
            ];
          }
          if (sql.includes("FROM claims c")) {
            return [{ id: 10, claim_text: "Claim 10", claim_type: "efficacy", approval_status: "approved" }];
          }
          return [];
        },
        get: async (sql) => {
          if (sql.includes("FROM documents")) {
            return {
              id: 7,
              tenant_id: 1,
              brand_id: 2,
              target_country: "DEU",
              title: "ACAROID Detail Aid",
              deleted_at: null,
              type_code: "detail_aid",
            };
          }
          if (sql.includes("FROM pi_documents")) {
            return { id: 1, version: "1.0", status: "active", effective_date: "2026-01-01", brand_id: 2, country_code: "DEU" };
          }
          if (sql.includes("FROM brand_design_guidelines")) {
            return {
              id: 5,
              brand_id: 2,
              primary_color: "#A81324",
              secondary_color: "#E2F0D9",
              approved_colors: ["#A81324"],
              primary_font: "Helvetica",
              approved_fonts: ["Helvetica"],
              heading1_size: 24,
              heading2_size: 18,
              heading3_size: 14,
              body_size: 11,
              caption_size: 9,
              footnote_size: 8,
              logo_position: "top-left",
              header_height_mm: 20,
              footer_height_mm: 15,
              safety_section_min_pct: 20,
              approval_code_position: "bottom-right",
            };
          }
          return undefined;
        },
      });

      const payload = await preparePreMlrReviewPayload(mockTdb, 7);
      assert.equal(payload.document_id, 7);
      assert.equal(payload.tenant_id, 1);
      assert.equal(payload.brand_id, 2);
      assert.equal(payload.target_country, "DEU");
      assert.equal(payload.is_eu_or_eea, true); // Germany is EU
      assert.equal(payload.material_type, "detail_aid");
      assert.ok(payload.cms_context);
      assert.equal(payload.cms_context.provider_statuses.pi_document.status, "configured");
      assert.equal(payload.cms_context.provider_statuses.brand_design_guidelines.status, "configured");
      assert.ok(payload.cms_context.pi);
      assert.ok(payload.cms_context.claims);
      assert.ok(payload.cms_context.brand_design);
    });
  });
});

