// ---------------------------------------------------------------------------
// The 9 MCP tools. Each takes a McpToolContext (tenant-scoped db handle, the
// raw db handle, and the tenant id) plus its own args, and returns a plain
// JSON-serializable result — callable directly from tests without going
// through the MCP transport. server.ts wraps each one with a zod input
// schema for registration.
//
// Schema substitutions from the original spec (documented once, here):
//  - No `products` table exists in this schema — the real product hierarchy
//    is therapy_areas -> molecules -> brands -> skus. Every "product_id" in
//    the original spec is `brand_id` here (brands is the closest real
//    concept to a promotable "product").
//  - No `document_translations` / `document_relationships` tables exist —
//    both map to the existing `document_references` table
//    (source_document_id / target_document_id / reference_type).
//  - No full-text search (`tsvector`) column exists anywhere in the schema —
//    searchApprovedContent uses ILIKE, same as every other free-text search
//    in this codebase (see services/search.ts).
// ---------------------------------------------------------------------------
import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { createDocument } from "../services/document.js";
import { screenClaimText } from "../services/complianceScreen.js";
import { listScreeningTermStrings } from "../services/complianceScreeningTerms.js";

export class McpToolError extends Error {}

export interface McpToolContext {
  db: Db;
  tdb: TenantDb;
  tenantId: number;
}

export function makeMcpToolContext(db: Db, tenantId: number): McpToolContext {
  return { db, tdb: getTenantDb(db, tenantId), tenantId };
}

// ---- 1. searchApprovedContent ---------------------------------------------
export interface SearchApprovedContentArgs {
  query: string;
  brandId?: number;
  limit?: number;
}

export async function searchApprovedContent(ctx: McpToolContext, args: SearchApprovedContentArgs) {
  const limit = Math.min(args.limit ?? 20, 100);
  const like = `%${args.query}%`;
  const rows = await ctx.tdb.all<{
    id: number; document_number: string; title: string; brand_id: number | null;
    target_country: string | null; approved_at: string | null;
  }>(
    `SELECT d.id, d.document_number, d.title, d.brand_id, d.target_country, d.approved_at
       FROM documents d
       LEFT JOIN document_versions v ON v.id = d.current_version_id
      WHERE d.approved_at IS NOT NULL
        AND d.is_expired = 0
        AND (${args.brandId != null ? "d.brand_id = ? AND " : ""}(d.title ILIKE ? OR v.data_json ILIKE ?))
      ORDER BY d.approved_at DESC
      LIMIT ?`,
    args.brandId != null ? [args.brandId, like, like, limit] : [like, like, limit],
  );
  return { results: rows };
}

// ---- 2. getBrandGuidelines --------------------------------------------------
export async function getBrandGuidelines(ctx: McpToolContext, args: { brandId: number }) {
  const brand = await ctx.tdb.get<{ id: number; name: string }>(
    "SELECT id, name FROM brands WHERE id = ?",
    [args.brandId],
  );
  if (!brand) throw new McpToolError(`brand ${args.brandId} not found`);
  const guideline = await ctx.tdb.get(
    `SELECT tone, preferred_terms, prohibited_terms, sample_text, updated_at
       FROM brand_voice_guidelines WHERE brand_id = ?`,
    [args.brandId],
  );
  return { brand, guideline: guideline ?? null };
}

// ---- 3. getRegulatoryRules --------------------------------------------------
export async function getRegulatoryRules(ctx: McpToolContext, args: { countryCode: string }) {
  const rules = await ctx.tdb.all(
    "SELECT country_code, rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ? ORDER BY severity, rule_key",
    [args.countryCode.toUpperCase()],
  );
  return { countryCode: args.countryCode.toUpperCase(), rules };
}

// ---- 4. checkClaimCompliance ------------------------------------------------
// Screening logic lives in services/complianceScreen.ts, shared with the AI
// content generator (Phase 2) and compliance scoring page (Phase 3) so all
// three surfaces flag the same patterns.
export async function checkClaimCompliance(ctx: McpToolContext, args: { claimText: string; countryCode: string }) {
  const rules = await ctx.tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
    "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?",
    [args.countryCode.toUpperCase()],
  );
  const flaggedTerms = await listScreeningTermStrings(ctx.tdb);
  const result = screenClaimText(args.claimText, rules, flaggedTerms);
  return { claimText: args.claimText, countryCode: args.countryCode.toUpperCase(), ...result };
}

// ---- 5. getDocumentDetails ---------------------------------------------------
// No per-user canRead check here: MCP calls authenticate as a tenant-scoped
// API key, not as a specific user (see mcp/auth.ts) — access is gated at the
// tenant boundary (tenantDb) plus the tool/rate-limit allowlist in
// mcp_server_config, same trust boundary as any other tenant-wide API
// integration in this codebase (e.g. the CRM distribution export).
export async function getDocumentDetails(ctx: McpToolContext, args: { documentId: number }) {
  const doc = await ctx.tdb.get(
    `SELECT d.id, d.document_number, d.title, d.brand_id, d.target_country, d.content_type,
            d.approved_at, d.expires_at, d.is_expired, s.name AS stage_name, v.data_json
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
       LEFT JOIN document_versions v ON v.id = d.current_version_id
      WHERE d.id = ?`,
    [args.documentId],
  );
  if (!doc) throw new McpToolError(`document ${args.documentId} not found`);
  return { document: doc };
}

// ---- 6. listBrands (spec's "listProducts") ----------------------------------
export async function listBrands(ctx: McpToolContext, args: { therapyAreaId?: number } = {}) {
  // With a therapy area: a brand has one through its own molecule (an older brand) or through an active product (a brand
  // made now has no molecule of its own).
  const rows = args.therapyAreaId != null
    ? await ctx.tdb.all(
        `SELECT b.id, b.name, m.inn_name AS molecule_name, ta.name AS therapy_area_name
           FROM brands b
           LEFT JOIN molecules m ON m.id = b.molecule_id
           LEFT JOIN therapy_areas ta ON ta.id = m.therapy_area_id
          WHERE ta.id = ?
             OR EXISTS (SELECT 1 FROM products p
                         WHERE p.brand_id = b.id AND p.therapy_area_id = ? AND p.status = 'active')
          ORDER BY b.name`,
        [args.therapyAreaId, args.therapyAreaId],
      )
    : await ctx.tdb.all(
        `SELECT b.id, b.name, m.inn_name AS molecule_name, ta.name AS therapy_area_name
           FROM brands b
           LEFT JOIN molecules m ON m.id = b.molecule_id
           LEFT JOIN therapy_areas ta ON ta.id = m.therapy_area_id
          ORDER BY b.name`,
      );
  return { brands: rows };
}

// ---- 7. getPIDocument --------------------------------------------------------
export async function getPIDocument(ctx: McpToolContext, args: { brandId: number; countryCode: string }) {
  const pi = await ctx.tdb.get(
    `SELECT id, brand_id, country_code, status, version, effective_date, created_at
       FROM pi_documents WHERE brand_id = ? AND country_code = ?
      ORDER BY id DESC LIMIT 1`,
    [args.brandId, args.countryCode.toUpperCase()],
  );
  if (!pi) throw new McpToolError(`no PI document for brand ${args.brandId} / ${args.countryCode}`);
  return { piDocument: pi };
}

// ---- 8. saveDraftToCms -------------------------------------------------------
// createDocument requires an acting user id (created_by, audit trail) — MCP
// calls carry no user session, so the caller must pass a real, active user id
// of this tenant to attribute the draft to. Callers typically pass the id of
// a dedicated "AI Assistant" service-account user provisioned per tenant.
export async function saveDraftToCms(
  ctx: McpToolContext,
  args: { objectTypeId: number; title: string; brandId?: number; data?: Record<string, unknown>; actingUserId: number },
) {
  const user = await ctx.tdb.get<{ id: number; status: string }>(
    "SELECT id, status FROM users WHERE id = ?",
    [args.actingUserId],
  );
  if (!user || user.status !== "active") {
    throw new McpToolError(`actingUserId ${args.actingUserId} is not an active user of this tenant`);
  }
  const data = args.brandId != null ? { ...args.data, brand_id: args.brandId } : args.data;
  const result = await createDocument(ctx.db, ctx.tenantId, args.actingUserId, {
    document_type_id: null,
    objectTypeId: args.objectTypeId,
    title: args.title,
    data,
  });
  return { document: result };
}

// ---- 9. getDocumentAuditTrail ------------------------------------------------
// system_audit_log is a platform-wide table (super-admins can see across
// tenants) and is deliberately NOT in TENANT_SCOPED_TABLES, so tenantDb would
// not auto-inject a tenant filter here — tenant_id is added explicitly below,
// matching the existing GET /documents/:id/audit route (routes/documents.ts).
export async function getDocumentAuditTrail(ctx: McpToolContext, args: { documentId: number; limit?: number }) {
  const limit = Math.min(args.limit ?? 50, 200);
  const rows = await ctx.tdb.all(
    `SELECT action, actor_display_name, occurred_at, result
       FROM system_audit_log
      WHERE tenant_id = ? AND target_type = 'document' AND target_id = ?
      ORDER BY occurred_at DESC
      LIMIT ?`,
    [ctx.tenantId, args.documentId, limit],
  );
  return { documentId: args.documentId, events: rows };
}
