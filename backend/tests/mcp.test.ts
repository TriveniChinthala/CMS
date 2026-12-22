import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { createApiKey, listApiKeys, revokeApiKey, resolveApiKey } from "../src/services/mcpKeys.js";
import { getMcpConfig, updateMcpConfig } from "../src/services/mcpConfig.js";
import {
  listBrands, getRegulatoryRules, checkClaimCompliance, makeMcpToolContext,
  getBrandGuidelines, getDocumentDetails, getPIDocument, saveDraftToCms, getDocumentAuditTrail, searchApprovedContent,
} from "../src/mcp/tools.js";

// ---------------------------------------------------------------------------
// Phase 1 — MCP server: key auth, tenant isolation, and a few of the 9 tools.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;
let user1Id: number;

describe("MCP server — Phase 1", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('mcp-t1','mcp-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('mcp-t2','mcp-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
    const u1 = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'admin@mcp-t1','x') RETURNING id",
      [tenant1Id],
    );
    user1Id = u1.rows[0].id;

    const ta1 = await pool.query(
      "INSERT INTO therapy_areas (tenant_id, name) VALUES ($1,'Cardiology') RETURNING id", [tenant1Id],
    );
    const mol1 = await pool.query(
      "INSERT INTO molecules (tenant_id, therapy_area_id, inn_name) VALUES ($1,$2,'Moleculin') RETURNING id",
      [tenant1Id, ta1.rows[0].id],
    );
    await pool.query(
      "INSERT INTO brands (tenant_id, molecule_id, name) VALUES ($1,$2,'BrandOne')",
      [tenant1Id, mol1.rows[0].id],
    );

    // Migration 035 only seeds regulatory_rules for tenants that already
    // existed at migration time — this tenant is created fresh by the test,
    // so seed its own rule directly (same as how every other fixture here is
    // tenant-scoped rather than relying on migration-time seed data).
    await pool.query(
      `INSERT INTO regulatory_rules (tenant_id, country_code, rule_key, rule_text, severity)
       VALUES ($1, 'IN', 'substantiation_required', 'Every claim must be substantiated.', 'must')`,
      [tenant1Id],
    );

    // Migration 040 only seeds compliance_screening_terms for tenants that
    // already existed at migration time — same fresh-tenant caveat as
    // regulatory_rules above.
    await pool.query(
      "INSERT INTO compliance_screening_terms (tenant_id, term) VALUES ($1, 'safest'), ($1, 'no side effects')",
      [tenant1Id],
    );
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM mcp_audit_log WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM mcp_api_keys WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM mcp_server_config WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM regulatory_rules WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM brand_voice_guidelines WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM brands WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM molecules WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM therapy_areas WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    // pool.end() happens once, in the last describe block below — this file
    // shares one pool across both describes.
  });

  it("creates a key, resolves it by raw value, and rejects a wrong key", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const { row, rawKey } = await createApiKey(tdb1, { name: "Claude Desktop", createdBy: user1Id });
    assert.equal(row.name, "Claude Desktop");
    assert.ok(rawKey.startsWith("mcp_"));

    const resolved = await resolveApiKey(db, rawKey);
    assert.ok(resolved);
    assert.equal(resolved!.tenantId, tenant1Id);
    assert.equal(resolved!.keyId, row.id);

    const badResolved = await resolveApiKey(db, `mcp_${"a".repeat(32)}`);
    assert.equal(badResolved, null);
  });

  it("tenant-scopes key listing (tenant2 cannot see tenant1's keys)", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const tdb2 = getTenantDb(db, tenant2Id);
    await createApiKey(tdb1, { name: "t1-key", createdBy: user1Id });
    const t1Keys = await listApiKeys(tdb1);
    const t2Keys = await listApiKeys(tdb2);
    assert.ok(t1Keys.some((k) => k.name === "t1-key"));
    assert.ok(!t2Keys.some((k) => k.name === "t1-key"));
  });

  it("revoking a key makes it stop resolving", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const { row, rawKey } = await createApiKey(tdb1, { name: "to-revoke", createdBy: user1Id });
    assert.ok(await resolveApiKey(db, rawKey));
    const revoked = await revokeApiKey(tdb1, row.id);
    assert.equal(revoked, true);
    assert.equal(await resolveApiKey(db, rawKey), null);
  });

  it("mcp_server_config defaults to disabled and can be updated", async () => {
    const config = await getMcpConfig(db, tenant1Id);
    assert.equal(config.enabled, false);
    assert.equal(config.rate_limit_per_min, 60);
    const updated = await updateMcpConfig(db, tenant1Id, { enabled: true, rateLimitPerMin: 30 });
    assert.equal(updated.enabled, true);
    assert.equal(updated.rate_limit_per_min, 30);
  });

  it("list_brands tool returns only the calling tenant's brands", async () => {
    const ctx1 = makeMcpToolContext(db, tenant1Id);
    const ctx2 = makeMcpToolContext(db, tenant2Id);
    const { brands: brands1 } = await listBrands(ctx1);
    const { brands: brands2 } = await listBrands(ctx2);
    assert.ok((brands1 as { name: string }[]).some((b) => b.name === "BrandOne"));
    assert.equal((brands2 as unknown[]).length, 0);
  });

  it("get_regulatory_rules returns the seeded India rules", async () => {
    const ctx1 = makeMcpToolContext(db, tenant1Id);
    const { rules } = await getRegulatoryRules(ctx1, { countryCode: "in" });
    assert.ok((rules as { rule_key: string }[]).some((r) => r.rule_key === "substantiation_required"));
  });

  it("check_claim_compliance flags an unqualified superlative", async () => {
    const ctx1 = makeMcpToolContext(db, tenant1Id);
    const result = await checkClaimCompliance(ctx1, {
      claimText: "This is the safest treatment with no side effects.",
      countryCode: "IN",
    });
    assert.equal(result.passed, false);
    assert.ok(result.findings.some((f) => f.rule_key === "no_superlatives_unqualified"));
  });
});

// ---------------------------------------------------------------------------
// The remaining 6 tools never had direct test coverage — found the hard way
// when get_pi_document was manually exercised for the first time (months
// after Phase 1 shipped) and threw `column "updated_at" does not exist`
// (pi_documents has no such column; it does have version/effective_date).
// These tests exist so that class of bug can't ship silently again.
// ---------------------------------------------------------------------------
describe("MCP server — the other 6 tools", () => {
  let tenantId: number;
  let userId: number;
  let brandId: number;
  let objectTypeId: number;
  let documentId: number;

  before(async () => {
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('mcp-tools-t1','mcp-tools-t1') RETURNING id");
    tenantId = t.rows[0].id;
    const u = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash, status) VALUES ($1,'admin@mcp-tools-t1','x','active') RETURNING id",
      [tenantId],
    );
    userId = u.rows[0].id;
    const b = await pool.query("INSERT INTO brands (tenant_id, name) VALUES ($1,'ToolsBrand') RETURNING id", [tenantId]);
    brandId = b.rows[0].id;
    await pool.query(
      "INSERT INTO brand_voice_guidelines (tenant_id, brand_id, tone, sample_text) VALUES ($1,$2,'confident','Sample approved copy.')",
      [tenantId, brandId],
    );
    const piDoc = await pool.query(
      "INSERT INTO pi_documents (tenant_id, brand_id, country_code, version, status) VALUES ($1,$2,'VN','1.0','active') RETURNING id",
      [tenantId, brandId],
    );
    await pool.query(
      "INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, content, ordinal) VALUES ($1,$2,'Indications','...',1)",
      [tenantId, piDoc.rows[0].id],
    );

    const ot = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ($1,'Promo','promo-mcp-tools','MCT',24,0) RETURNING id",
      [tenantId],
    );
    objectTypeId = ot.rows[0].id;
    const lc = await pool.query(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active) VALUES ($1,$2,'Std','std-mcp-tools',1,1) RETURNING id",
      [tenantId, ot.rows[0].id],
    );
    const stage = await pool.query(
      `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
       VALUES ($1,$2,'Draft','draft-mcp-tools',1,0,0,0,0) RETURNING id`,
      [tenantId, lc.rows[0].id],
    );
    const doc = await pool.query(
      `INSERT INTO documents
         (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
          brand_id, target_country, content_type, approved_at, created_at, updated_at, needs_re_review, expiry_notified_days, is_expired, version_number)
       VALUES ($1,$2,$3,'MCT-1','Approved Test Doc',$4,$5,$6,'VN','promotional',now(),'2026-01-01','2026-01-01',0,0,0,1)
       RETURNING id`,
      [tenantId, ot.rows[0].id, lc.rows[0].id, stage.rows[0].id, userId, brandId],
    );
    documentId = doc.rows[0].id;

    await pool.query(
      `INSERT INTO system_audit_log (tenant_id, actor_id, actor_type, action, target_type, target_id, occurred_at, actor_display_name, result)
       VALUES ($1,$2,'user','document.create','document',$3,now(),'Admin User','success')`,
      [tenantId, userId, documentId],
    );
  });

  after(async () => {
    // system_audit_log is append-only (deletes rejected) — disable the
    // guard for this one cleanup, same convention as adoptionSnapshot.test.ts.
    await pool.query("UPDATE audit_guard SET enabled = 0 WHERE id = 1");
    await pool.query("DELETE FROM system_audit_log WHERE tenant_id = $1", [tenantId]);
    await pool.query("UPDATE audit_guard SET enabled = 1 WHERE id = 1");
    await pool.query("DELETE FROM documents WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM stages WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM lifecycles WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM object_types WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM pi_sections WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM pi_documents WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM brand_voice_guidelines WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM brands WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("get_brand_guidelines returns the real tone/sample text", async () => {
    const ctx = makeMcpToolContext(db, tenantId);
    const result = await getBrandGuidelines(ctx, { brandId });
    assert.equal(result.brand.name, "ToolsBrand");
    assert.equal((result.guideline as { tone: string }).tone, "confident");
  });

  it("get_pi_document returns real columns (regression: no updated_at on pi_documents)", async () => {
    const ctx = makeMcpToolContext(db, tenantId);
    const result = await getPIDocument(ctx, { brandId, countryCode: "VN" });
    assert.equal((result.piDocument as { version: string }).version, "1.0");
    assert.equal((result.piDocument as { status: string }).status, "active");
  });

  it("get_document_details returns the document with its stage name and version data", async () => {
    const ctx = makeMcpToolContext(db, tenantId);
    const result = await getDocumentDetails(ctx, { documentId });
    assert.equal((result.document as { title: string }).title, "Approved Test Doc");
    assert.equal((result.document as { stage_name: string }).stage_name, "Draft");
  });

  it("search_approved_content finds an approved document by title", async () => {
    const ctx = makeMcpToolContext(db, tenantId);
    const result = await searchApprovedContent(ctx, { query: "Approved Test" });
    assert.ok((result.results as { id: number }[]).some((r) => r.id === documentId));
  });

  it("get_document_audit_trail returns real events for the document, tenant-scoped", async () => {
    const ctx = makeMcpToolContext(db, tenantId);
    const result = await getDocumentAuditTrail(ctx, { documentId });
    assert.ok((result.events as { action: string }[]).some((e) => e.action === "document.create"));
  });

  it("save_draft_to_cms creates a real document attributed to the given active user", async () => {
    const ctx = makeMcpToolContext(db, tenantId);
    const result = await saveDraftToCms(ctx, {
      objectTypeId, title: "MCP-created draft", brandId, actingUserId: userId,
    });
    assert.ok((result.document as { documentId: number }).documentId > 0);
  });

  it("save_draft_to_cms rejects an inactive/nonexistent acting user", async () => {
    const ctx = makeMcpToolContext(db, tenantId);
    await assert.rejects(
      () => saveDraftToCms(ctx, { objectTypeId, title: "x", actingUserId: 999999999 }),
      /not an active user/,
    );
  });
});
