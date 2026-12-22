import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import {
  fetchPiDocumentContext,
  fetchClaimsContext,
  fetchBrandDesignContext,
  fetchStage2Context,
  REQUIRED_PI_SECTION_CODES,
} from "../src/services/compliance/stage2Providers.js";

// Helper to construct a typed mock TenantDb for deterministic unit testing
function createMockTenantDb(overrides: {
  get?: (sql: string, params?: unknown[]) => Promise<unknown>;
  all?: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  run?: (sql: string, params?: unknown[]) => Promise<{ changes: number }>;
}): TenantDb {
  return {
    get: (overrides.get ?? (async () => undefined)) as TenantDb["get"],
    all: (overrides.all ?? (async () => [])) as TenantDb["all"],
    run: (overrides.run ?? (async () => ({ changes: 0 }))) as TenantDb["run"],
    raw: {
      get: (overrides.get ?? (async () => undefined)) as TenantDb["get"],
      all: (overrides.all ?? (async () => [])) as TenantDb["all"],
      run: (overrides.run ?? (async () => ({ changes: 0 }))) as TenantDb["run"],
    },
  };
}

describe("Stage 2 Providers: PI Document, Claims, and Brand Design Guidelines", () => {
  // -------------------------------------------------------------------------
  // 1. PI Document & Canonical Sections Provider Tests
  // -------------------------------------------------------------------------
  describe("Provider: pi_document", () => {
    it("returns feature_unavailable if pi tables do not exist in information_schema", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return []; // No tables exist
          }
          return [];
        },
      });

      const res = await fetchPiDocumentContext(mockTdb, { documentId: 100 });
      assert.equal(res.status, "feature_unavailable");
      assert.equal(res.data, null);
      assert.ok(res.missing_tables?.includes("pi_documents"));
      assert.ok(res.missing_tables?.includes("pi_sections"));
    });

    it("returns not_configured if no active PI document is found", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "pi_documents" }, { table_name: "pi_sections" }];
          }
          return [];
        },
        get: async () => undefined, // No document or PI found
      });

      const res = await fetchPiDocumentContext(mockTdb, { brandId: 99, targetCountry: "USA" });
      assert.equal(res.status, "not_configured");
      assert.equal(res.data, null);
      assert.ok(res.reason?.includes("No active Prescribing Information document found"));
    });

    it("returns configured when all 5 canonical sections resolve via Tier 1 (section_code)", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "pi_documents" }, { table_name: "pi_sections" }];
          }
          if (sql.includes("FROM pi_sections")) {
            return [
              { id: 1, pi_document_id: 10, section_code: "IND", section_name: "Indications", content: "Indications text", ordinal: 1 },
              { id: 2, pi_document_id: 10, section_code: "CON", section_name: "Contraindications", content: "Contraindications text", ordinal: 2 },
              { id: 3, pi_document_id: 10, section_code: "DOS", section_name: "Dosage", content: "Dosage text", ordinal: 3 },
              { id: 4, pi_document_id: 10, section_code: "WAR", section_name: "Warnings", content: "Warnings text", ordinal: 4 },
              { id: 5, pi_document_id: 10, section_code: "ADV", section_name: "Adverse Events", content: "Adverse text", ordinal: 5 },
            ];
          }
          return [];
        },
        get: async (sql) => {
          if (sql.includes("FROM pi_documents")) {
            return { id: 10, version: "2.1", status: "active", effective_date: "2026-01-01", brand_id: 5, country_code: "DEU" };
          }
          return undefined;
        },
      });

      const res = await fetchPiDocumentContext(mockTdb, { piDocumentId: 10 });
      assert.equal(res.status, "configured");
      assert.ok(res.data);
      assert.equal(res.data.pi_id, 10);
      assert.equal(res.data.pi_version, "2.1");
      for (const code of REQUIRED_PI_SECTION_CODES) {
        assert.equal(res.data.sections[code].matched_by, "section_code");
        assert.ok(res.data.sections[code].content);
      }
    });

    it("resolves sections via Tier 2 regex fallback and handles multi-code matching", async () => {
      // In this test:
      // - IND, CON, DOS match via section_code
      // - Section 4 has code 'WAR' and title 'Warnings and Adverse Reactions'
      // - No section has code 'ADV'
      // Section 4 satisfies WAR via section_code AND satisfies ADV via regex fallback
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "pi_documents" }, { table_name: "pi_sections" }];
          }
          if (sql.includes("FROM pi_sections")) {
            return [
              { id: 1, pi_document_id: 20, section_code: "IND", section_name: "Indications", content: "Indication text", ordinal: 1 },
              { id: 2, pi_document_id: 20, section_code: "CON", section_name: "Contraindications", content: "Contraindication text", ordinal: 2 },
              { id: 3, pi_document_id: 20, section_code: "DOS", section_name: "Dosage", content: "Dosage text", ordinal: 3 },
              { id: 4, pi_document_id: 20, section_code: "WAR", section_name: "Warnings and Adverse Reactions", content: "Combined safety text", ordinal: 4 },
            ];
          }
          return [];
        },
        get: async (sql) => {
          if (sql.includes("FROM pi_documents")) {
            return { id: 20, version: "1.0", status: "active", effective_date: "2026-03-01", brand_id: 7, country_code: "IND" };
          }
          return undefined;
        },
      });

      const res = await fetchPiDocumentContext(mockTdb, { piDocumentId: 20 });
      assert.equal(res.status, "configured");
      assert.ok(res.data);
      assert.equal(res.data.sections.WAR.matched_by, "section_code");
      assert.equal(res.data.sections.WAR.section_id, 4);
      assert.equal(res.data.sections.ADV.matched_by, "section_name_fallback");
      assert.equal(res.data.sections.ADV.section_id, 4);
      assert.equal(res.data.sections.ADV.content, "Combined safety text");
    });

    it("returns partially_configured when some canonical sections are missing", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "pi_documents" }, { table_name: "pi_sections" }];
          }
          if (sql.includes("FROM pi_sections")) {
            return [
              { id: 1, pi_document_id: 30, section_code: "IND", section_name: "Indications", content: "Indication text", ordinal: 1 },
              { id: 2, pi_document_id: 30, section_code: "DOS", section_name: "Dosage", content: "Dosage text", ordinal: 2 },
            ];
          }
          return [];
        },
        get: async () => ({ id: 30, version: "1.0", status: "active", effective_date: null, brand_id: 3, country_code: null }),
      });

      const res = await fetchPiDocumentContext(mockTdb, { piDocumentId: 30 });
      assert.equal(res.status, "partially_configured");
      assert.ok(res.data);
      assert.ok(res.reason?.includes("2/5 sections resolved"));
      assert.ok(res.reason?.includes("CON"));
      assert.ok(res.reason?.includes("WAR"));
      assert.ok(res.reason?.includes("ADV"));
      assert.equal(res.data.sections.IND.content, "Indication text");
      assert.equal(res.data.sections.CON.content, null);
    });

    it("returns not_configured when PI document exists but has 0 populated canonical sections", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "pi_documents" }, { table_name: "pi_sections" }];
          }
          if (sql.includes("FROM pi_sections")) {
            return [
              { id: 1, pi_document_id: 40, section_code: "OTHER", section_name: "Glossary", content: "Definitions", ordinal: 1 },
            ];
          }
          return [];
        },
        get: async () => ({ id: 40, version: "1.0", status: "active", effective_date: null, brand_id: 3, country_code: null }),
      });

      const res = await fetchPiDocumentContext(mockTdb, { piDocumentId: 40 });
      assert.equal(res.status, "not_configured");
      assert.ok(res.reason?.includes("contains 0 populated canonical sections"));
    });
  });

  // -------------------------------------------------------------------------
  // 2. Claims Library & Pairings Provider Tests
  // -------------------------------------------------------------------------
  describe("Provider: claims_library", () => {
    it("returns feature_unavailable if claims tables do not exist", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "claims" }]; // Missing document_claims, claim_references, claim_pairings
          }
          return [];
        },
      });

      const res = await fetchClaimsContext(mockTdb, { documentId: 10 });
      assert.equal(res.status, "feature_unavailable");
      assert.equal(res.data, null);
      assert.ok(res.missing_tables?.includes("document_claims"));
      assert.ok(res.missing_tables?.includes("claim_references"));
      assert.ok(res.missing_tables?.includes("claim_pairings"));
    });

    it("returns not_configured if no claims are linked to document or brand", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [
              { table_name: "claims" },
              { table_name: "document_claims" },
              { table_name: "claim_references" },
              { table_name: "claim_pairings" },
            ];
          }
          return []; // 0 claims
        },
      });

      const res = await fetchClaimsContext(mockTdb, { documentId: 99, brandId: 2 });
      assert.equal(res.status, "not_configured");
      assert.equal(res.data, null);
      assert.ok(res.reason?.includes("No claims linked to document 99 or configured for brand 2"));
    });

    it("returns configured when claims, pairings, and references are all present", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [
              { table_name: "claims" },
              { table_name: "document_claims" },
              { table_name: "claim_references" },
              { table_name: "claim_pairings" },
            ];
          }
          if (sql.includes("FROM claims c") && sql.includes("JOIN document_claims")) {
            return [
              { id: 101, claim_text: "Drug reduces risk by 40%", claim_type: "efficacy", approval_status: "approved" },
              { id: 102, claim_text: "Most common side effect is nausea", claim_type: "safety", approval_status: "approved" },
            ];
          }
          if (sql.includes("FROM claim_references")) {
            return [
              { claim_id: 101, ref_type: "pi_section", ref_document_id: null, ref_pi_section_id: 5, version_label: "v1.0", sort_order: 1 },
            ];
          }
          if (sql.includes("FROM claim_pairings")) {
            return [
              { efficacy_claim_id: 101, safety_claim_id: 102, pairing_reason: "Fair Balance", safety_claim_text: "Most common side effect is nausea" },
            ];
          }
          return [];
        },
      });

      const res = await fetchClaimsContext(mockTdb, { documentId: 50 });
      assert.equal(res.status, "configured");
      assert.ok(res.data);
      assert.equal(res.data.items.length, 2);
      assert.equal(res.data.fair_balance_pairings.length, 1);
      assert.equal(res.data.items[0].references.length, 1);
      assert.equal(res.data.items[0].pairings.length, 1);
      assert.ok(res.reason?.includes("Loaded 2 claims with 1 references and 1 Fair Balance pairings"));
    });

    it("returns partially_configured when claims and pairings exist but references are empty", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [
              { table_name: "claims" },
              { table_name: "document_claims" },
              { table_name: "claim_references" },
              { table_name: "claim_pairings" },
            ];
          }
          if (sql.includes("FROM claims c") && sql.includes("JOIN document_claims")) {
            return [
              { id: 201, claim_text: "Efficacy Claim", claim_type: "efficacy", approval_status: "approved" },
              { id: 202, claim_text: "Safety Claim", claim_type: "safety", approval_status: "approved" },
            ];
          }
          if (sql.includes("FROM claim_references")) {
            return []; // No references
          }
          if (sql.includes("FROM claim_pairings")) {
            return [
              { efficacy_claim_id: 201, safety_claim_id: 202, pairing_reason: "Fair Balance", safety_claim_text: "Safety Claim" },
            ];
          }
          return [];
        },
      });

      const res = await fetchClaimsContext(mockTdb, { documentId: 60 });
      assert.equal(res.status, "partially_configured");
      assert.ok(res.data);
      assert.ok(res.reason?.includes("references unconfigured (count=0)"));
    });

    it("falls back to brand approved claims if document has no claims attached", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [
              { table_name: "claims" },
              { table_name: "document_claims" },
              { table_name: "claim_references" },
              { table_name: "claim_pairings" },
            ];
          }
          if (sql.includes("JOIN document_claims")) {
            return []; // 0 document-linked claims
          }
          if (sql.includes("WHERE c.brand_id = ? AND c.approval_status = 'approved'")) {
            return [
              { id: 301, claim_text: "Brand general claim", claim_type: "mechanism_of_action", approval_status: "approved" },
            ];
          }
          return [];
        },
      });

      const res = await fetchClaimsContext(mockTdb, { documentId: 70, brandId: 5 });
      assert.ok(res.data);
      assert.equal(res.data.items.length, 1);
      assert.equal(res.data.items[0].id, 301);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Brand Design Guidelines Provider Tests
  // -------------------------------------------------------------------------
  describe("Provider: brand_design_guidelines", () => {
    it("returns feature_unavailable if brand_design_guidelines table is missing", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return []; // Missing table
          }
          return [];
        },
      });

      const res = await fetchBrandDesignContext(mockTdb, { brandId: 1 });
      assert.equal(res.status, "feature_unavailable");
      assert.equal(res.data, null);
      assert.ok(res.missing_tables?.includes("brand_design_guidelines"));
    });

    it("returns not_configured if no guidelines row exists for brand or tenant default", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "brand_design_guidelines" }];
          }
          return [];
        },
        get: async () => undefined,
      });

      const res = await fetchBrandDesignContext(mockTdb, { brandId: 999 });
      assert.equal(res.status, "not_configured");
      assert.equal(res.data, null);
      assert.ok(res.reason?.includes("No brand design guidelines found"));
    });

    it("returns partially_configured when falling back to tenant default (brand_id IS NULL)", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "brand_design_guidelines" }];
          }
          return [];
        },
        // Like the real table: the brand has no row of its own, only the tenant default does.
        get: async (sql) => (!/brand_id IS NULL/.test(sql) ? undefined : {
          id: 1,
          tenant_id: 1,
          brand_id: null, // Tenant default!
          primary_color: "#0B2545",
          secondary_color: "#13A89E",
          accent_color: null,
          approved_colors: ["#0B2545", "#13A89E"],
          primary_font: "Arial",
          secondary_font: null,
          approved_fonts: ["Arial", "Calibri"],
          heading1_size: 24,
          heading2_size: 18,
          heading3_size: 14,
          body_size: 11,
          caption_size: 9,
          footnote_size: 8,
          logo_position: "top-left",
          header_height_mm: 20,
          footer_height_mm: 15,
          safety_section_min_pct: 15,
          approval_code_position: "bottom-right",
          disclaimer_text: "Prescription only",
          copyright_text: "Copyright 2026",
        }) as never,
      });

      const res = await fetchBrandDesignContext(mockTdb, { brandId: 2 });
      assert.equal(res.status, "partially_configured");
      assert.ok(res.data);
      assert.equal(res.data.brand_id, null);
      assert.equal(res.data.primary_color, "#0B2545");
      assert.equal(res.data.safety_section_min_pct, 15);
      assert.ok(res.reason?.includes("fell back to tenant-wide default"));
    });

    it("returns configured when a brand-specific row exists", async () => {
      const mockTdb = createMockTenantDb({
        all: async (sql) => {
          if (sql.includes("information_schema.tables")) {
            return [{ table_name: "brand_design_guidelines" }];
          }
          return [];
        },
        get: async () => ({
          id: 5,
          tenant_id: 1,
          brand_id: 2, // Brand-specific!
          primary_color: "#A81324",
          secondary_color: "#E2F0D9",
          accent_color: "#FFC000",
          approved_colors: ["#A81324", "#E2F0D9", "#FFC000"],
          primary_font: "Helvetica",
          secondary_font: "Times",
          approved_fonts: ["Helvetica"],
          background_color: "#FFFFFF",
          text_color: "#000000",
          logo_width_mm: 30,
          heading1_size: 26,
          heading2_size: 20,
          heading3_size: 16,
          body_size: 12,
          caption_size: 10,
          footnote_size: 8,
          logo_position: "top-right",
          header_height_mm: 25,
          footer_height_mm: 18,
          safety_section_min_pct: 20,
          approval_code_position: "bottom-left",
          disclaimer_text: "Specialist use only",
          copyright_text: "ACAROID 2026",
        }),
      });

      const res = await fetchBrandDesignContext(mockTdb, { brandId: 2 });
      assert.equal(res.status, "configured");
      assert.ok(res.data);
      assert.equal(res.data.brand_id, 2);
      assert.equal(res.data.primary_color, "#A81324");
      assert.equal(res.data.primary_font, "Helvetica");
      assert.equal(res.data.background_color, "#FFFFFF");
      assert.equal(res.data.text_color, "#000000");
      assert.equal(res.data.logo_width_mm, 30);
      assert.equal(res.data.safety_section_min_pct, 20);
      assert.ok(res.reason?.includes("loaded for brand 2"));
    });
  });

  // -------------------------------------------------------------------------
  // 4. Composite fetchStage2Context Runner Tests
  // -------------------------------------------------------------------------
  describe("Composite Runner: fetchStage2Context", () => {
    it("throws an error if the requested document does not exist", async () => {
      const mockTdb = createMockTenantDb({
        get: async () => undefined,
      });

      await assert.rejects(
        () => fetchStage2Context(mockTdb, 9999),
        /Document #9999 not found/,
      );
    });

    it("aggregates all 3 providers cleanly in composite response", async () => {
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
              { id: 1, pi_document_id: 1, section_code: "IND", section_name: "Indications", content: "IND text", ordinal: 1 },
              { id: 2, pi_document_id: 1, section_code: "CON", section_name: "Contraindications", content: "CON text", ordinal: 2 },
              { id: 3, pi_document_id: 1, section_code: "DOS", section_name: "Dosage", content: "DOS text", ordinal: 3 },
              { id: 4, pi_document_id: 1, section_code: "WAR", section_name: "Warnings", content: "WAR text", ordinal: 4 },
              { id: 5, pi_document_id: 1, section_code: "ADV", section_name: "Adverse Events", content: "ADV text", ordinal: 5 },
            ];
          }
          if (sql.includes("FROM claims c")) {
            return [
              { id: 1, claim_text: "Claim 1", claim_type: "efficacy", approval_status: "approved" },
            ];
          }
          return [];
        },
        get: async (sql) => {
          if (sql.includes("FROM documents")) {
            return { id: 7, tenant_id: 1, brand_id: 2, target_country: "IND", pi_document_id: 1 };
          }
          if (sql.includes("FROM pi_documents")) {
            return { id: 1, version: "1.0", status: "active", effective_date: null, brand_id: 2, country_code: "IND" };
          }
          if (sql.includes("FROM brand_design_guidelines")) {
            return {
              id: 1,
              brand_id: null,
              primary_color: "#000",
              secondary_color: "#fff",
              accent_color: null,
              approved_colors: [],
              primary_font: "Arial",
              secondary_font: null,
              approved_fonts: [],
              heading1_size: 20,
              heading2_size: 16,
              heading3_size: 14,
              body_size: 12,
              caption_size: 10,
              footnote_size: 8,
              logo_position: "top-left",
              header_height_mm: 20,
              footer_height_mm: 15,
              safety_section_min_pct: 10,
              approval_code_position: "bottom-left",
              disclaimer_text: null,
              copyright_text: null,
            };
          }
          return undefined;
        },
      });

      const res = await fetchStage2Context(mockTdb, 7);
      assert.equal(res.documentId, 7);
      assert.equal(res.provider_statuses.pi_document.status, "configured");
      assert.equal(res.provider_statuses.claims_library.status, "partially_configured");
      assert.equal(res.provider_statuses.brand_design_guidelines.status, "partially_configured");
      assert.ok(res.pi);
      assert.ok(res.claims);
      assert.ok(res.brand_design);
    });
  });
});
