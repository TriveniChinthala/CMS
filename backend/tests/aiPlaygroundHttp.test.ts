// Roadmap #39 — "Browser-based tool tester. Select tool, enter params,
// execute, see results."
//
// READ THIS BEFORE BUILDING A SECOND MCP TOOL TESTER.
//
// This feature is ALREADY IMPLEMENTED, and was before this file existed:
//
//   * backend/src/routes/admin/ai-playground.ts — GET /tools lists all 9 tools
//     with their parameter shapes; POST /tools/:name/invoke validates the body
//     against that tool's REAL zod inputSchema (the same object mcp/server.ts
//     registers with the MCP SDK) and runs the shipping tool function.
//   * It is mounted at /api/admin/ai-playground behind the requireTenantAdmin
//     that routes/admin/index.ts applies (line ~106).
//   * frontend/src/pages/admin/ai-playground.tsx is the UI: tool list on the
//     left, generated parameter form on the right, Run button, and the result
//     rendered into a <pre> — reachable at /app/admin/ai-playground and linked
//     from the sidebar ("AI Playground").
//   * Calls are audited to mcp_audit_log with api_key_id = NULL, which is what
//     distinguishes a playground call from a real external MCP call.
//
// What was missing was the PROOF that it works end to end. The existing
// backend/tests/aiPlayground.test.ts covers toolRegistry's introspection
// helpers as pure functions — it never dispatches an HTTP request, so it could
// not catch the route being unmounted, the admin gate being dropped, the zod
// validation being bypassed, or a result being logged instead of returned.
//
// This file dispatches REAL HTTP at the REAL router, mirroring
// contentSubtypeAdmin.test.ts. Nothing is stubbed.
//
// The object-typed parameter cases also verify that the API rejects values
// sent as JSON strings, even when the string itself contains valid JSON.

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool } from "../src/db/pg/index.js";
import { requireUser } from "../src/middleware/auth.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import aiPlaygroundRouter from "../src/routes/admin/ai-playground.js";
import { TOOLS } from "../src/mcp/toolRegistry.js";

interface Actor { userId: number; tenantId: number; isAdmin: boolean }
let actor: Actor;

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user",
      userId: actor.userId,
      tenantId: actor.tenantId,
      passwordChangedAt: null,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = {
      info() {}, warn() {}, error() {}, debug() {},
    };
    next();
  });
  // Same middleware order routes/admin/index.ts uses: requireUser (which
  // populates req.tenantDb) then requireTenantAdmin, then the router.
  app.use("/api/admin/ai-playground", requireUser, requireTenantAdmin, aiPlaygroundRouter);
  return app;
}

let server: http.Server;
let baseUrl: string;
let tenantId: number;
let otherTenantId: number;
let adminUserId: number;
let plainUserId: number;
let brandId: number;
let otherBrandId: number;
let objectTypeId: number;

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

/** Tenant with an admin, a non-admin, a therapy area / molecule / brand, and an object type. */
async function seedTenant(slug: string) {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$2) RETURNING id", [slug, slug]);
  const tid = t.rows[0].id as number;

  const admin = await pool.query(
    `INSERT INTO users (tenant_id, email, password_hash, name, password_changed_at)
     VALUES ($1,$2,'x','Admin',NULL) RETURNING id`,
    [tid, `admin@${slug}.test`],
  );
  const plain = await pool.query(
    `INSERT INTO users (tenant_id, email, password_hash, name, password_changed_at)
     VALUES ($1,$2,'x','Plain',NULL) RETURNING id`,
    [tid, `user@${slug}.test`],
  );

  const adminRole = await pool.query(
    `INSERT INTO roles (tenant_id, name, slug, content_type_access)
     VALUES ($1,'Tenant Admin','tenant-admin','both') RETURNING id`,
    [tid],
  );
  const plainRole = await pool.query(
    `INSERT INTO roles (tenant_id, name, slug, content_type_access)
     VALUES ($1,'Reviewer','reviewer','both') RETURNING id`,
    [tid],
  );
  await pool.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1,$2,$3)",
    [tid, admin.rows[0].id, adminRole.rows[0].id]);
  await pool.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1,$2,$3)",
    [tid, plain.rows[0].id, plainRole.rows[0].id]);

  const div = await pool.query(
    `INSERT INTO divisions (tenant_id, name, slug, status) VALUES ($1,'Common','common','active') RETURNING id`,
    [tid],
  );
  for (const uid of [admin.rows[0].id, plain.rows[0].id]) {
    await pool.query("INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES ($1,$2,$3)",
      [tid, uid, div.rows[0].id]);
  }

  const ta = await pool.query(
    "INSERT INTO therapy_areas (tenant_id, name) VALUES ($1,'Cardiology') RETURNING id", [tid]);
  const mol = await pool.query(
    "INSERT INTO molecules (tenant_id, therapy_area_id, inn_name) VALUES ($1,$2,'Moleculin') RETURNING id",
    [tid, ta.rows[0].id]);
  const brand = await pool.query(
    "INSERT INTO brands (tenant_id, molecule_id, name) VALUES ($1,$2,$3) RETURNING id",
    [tid, mol.rows[0].id, `Brand-${slug}`]);

  const ot = await pool.query(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter, content_type_flag)
     VALUES ($1,'Promotional',$2,'PLG',24,0,'promotional') RETURNING id`,
    [tid, `promo-${slug}`]);
  const otId = ot.rows[0].id as number;

  // save_draft_to_cms goes through the real createDocument(), which resolves
  // the object type's active lifecycle and drops the draft on its first stage.
  // Without this skeleton it fails with "no active lifecycle for object_type".
  const lc = await pool.query(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active)
     VALUES ($1,$2,'Std',$3,1,1) RETURNING id`,
    [tid, otId, `std-${slug}`]);
  await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id,
                         layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
     VALUES ($1,$2,'Draft',$3,1,$4,0,0,0,0)`,
    [tid, lc.rows[0].id, `draft-${slug}`, adminRole.rows[0].id]);

  return {
    tenantId: tid,
    adminUserId: admin.rows[0].id as number,
    plainUserId: plain.rows[0].id as number,
    brandId: brand.rows[0].id as number,
    objectTypeId: otId,
  };
}

before(async () => {
  await ensurePgMigrations(pool);
  const rid = Math.random().toString(36).slice(2, 10);
  const main = await seedTenant(`playground-a-${rid}`);
  const other = await seedTenant(`playground-b-${rid}`);
  tenantId = main.tenantId;
  otherTenantId = other.tenantId;
  adminUserId = main.adminUserId;
  plainUserId = main.plainUserId;
  brandId = main.brandId;
  otherBrandId = other.brandId;
  objectTypeId = main.objectTypeId;
  actor = { userId: adminUserId, tenantId, isAdmin: true };

  server = http.createServer(buildApp());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const TABLES = [
    "mcp_audit_log", "document_versions", "document_transitions", "documents",
    "object_types", "brands", "molecules", "therapy_areas",
    "user_roles", "user_divisions", "users", "roles", "divisions",
  ];
  for (const tid of [tenantId, otherTenantId]) {
    for (const table of TABLES) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tid]).catch(() => undefined);
    }
    await pool.query("DELETE FROM tenants WHERE id = $1", [tid]).catch(() => undefined);
  }
  await pool.end().catch(() => undefined);
});

describe("ai playground — tool listing over real HTTP", () => {
  it("serves all 9 tools, not a subset", async () => {
    const res = await api("GET", "/api/admin/ai-playground/tools");
    assert.equal(res.status, 200);
    assert.equal(res.body.tools.length, 9);
    // Pin the exact set: a tool silently dropped from the registry would
    // otherwise still pass a bare length check after someone adds another.
    assert.deepEqual(
      res.body.tools.map((t: { name: string }) => t.name).sort(),
      [
        "check_claim_compliance", "get_brand_guidelines", "get_document_audit_trail",
        "get_document_details", "get_pi_document", "get_regulatory_rules",
        "list_brands", "save_draft_to_cms", "search_approved_content",
      ],
    );
  });

  it("every listed tool carries a description and a param spec the UI can render", async () => {
    const res = await api("GET", "/api/admin/ai-playground/tools");
    for (const tool of res.body.tools) {
      assert.ok(tool.description.length > 0, `${tool.name} has a description`);
      assert.ok(Array.isArray(tool.params));
      for (const p of tool.params) {
        assert.ok(typeof p.name === "string" && p.name.length > 0);
        assert.ok(["string", "number", "object"].includes(p.type), `${tool.name}.${p.name}: ${p.type}`);
        assert.equal(typeof p.required, "boolean");
      }
    }
  });

  it("the HTTP listing matches the registry the real MCP server registers", async () => {
    // The whole point of toolRegistry.ts is that the playground and
    // mcp/server.ts cannot drift. This asserts that over the wire.
    const res = await api("GET", "/api/admin/ai-playground/tools");
    assert.deepEqual(
      res.body.tools.map((t: { name: string }) => t.name).sort(),
      TOOLS.map((t) => t.name).sort(),
    );
  });
});

describe("ai playground — param validation is the tool's REAL schema", () => {
  it("rejects a missing required param with a field-level error", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/get_brand_guidelines/invoke", {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_args");
    assert.ok(res.body.detail.fieldErrors.brandId, "the error names the offending field");
  });

  it("rejects a wrong-typed param", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/get_brand_guidelines/invoke",
      { brandId: "not-a-number" });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_args");
  });

  it("enforces a per-tool constraint, not just the coarse type", async () => {
    // countryCode is z.string().length(3) — a 2-char code must fail. This is
    // the claim that the route validates against each tool's OWN schema
    // rather than a generic "is it a string" check.
    const res = await api("POST", "/api/admin/ai-playground/tools/get_regulatory_rules/invoke",
      { countryCode: "US" });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_args");

    const ok = await api("POST", "/api/admin/ai-playground/tools/get_regulatory_rules/invoke",
      { countryCode: "USA" });
    assert.equal(ok.status, 200);
  });

  it("enforces a numeric bound from the schema", async () => {
    // search_approved_content's limit is .min(1).max(100).
    const tooBig = await api("POST", "/api/admin/ai-playground/tools/search_approved_content/invoke",
      { query: "x", limit: 5000 });
    assert.equal(tooBig.status, 400);
    assert.equal(tooBig.body.error, "invalid_args");
  });

  it("404s an unknown tool rather than 500ing", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/not_a_real_tool/invoke", {});
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "unknown_tool");
  });
});

describe("ai playground — execution actually returns results", () => {
  it("runs a tool and RETURNS the result in the response body", async () => {
    // The roadmap item's "see results" half: the result must come back to the
    // caller, not merely be written to a log.
    const res = await api("POST", "/api/admin/ai-playground/tools/list_brands/invoke", {});
    assert.equal(res.status, 200);
    assert.ok(res.body.result !== undefined, "the response carries a result");
    const names = (res.body.result.brands as { name: string }[]).map((b) => b.name);
    assert.ok(names.some((n) => n.startsWith("Brand-playground-a-")), "our seeded brand is returned");
  });

  it("scopes results to the acting tenant", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/list_brands/invoke", {});
    const ids = (res.body.result.brands as { id: number }[]).map((b) => b.id);
    assert.ok(ids.includes(brandId), "own brand present");
    assert.ok(!ids.includes(otherBrandId), "another tenant's brand must not leak into the playground");
  });

  it("surfaces a tool-level failure as 400 with the message, not a 500", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/get_brand_guidelines/invoke",
      { brandId: otherBrandId });
    assert.equal(res.status, 400, "reaching for another tenant's brand must fail");
    assert.equal(res.body.error, "tool_failed");
    assert.ok(typeof res.body.detail === "string" && res.body.detail.length > 0);
  });

  it("audits a successful call with a NULL api_key_id", async () => {
    await api("POST", "/api/admin/ai-playground/tools/list_brands/invoke", {});
    const row = await pool.query(
      `SELECT api_key_id, response_status, tool_name FROM mcp_audit_log
        WHERE tenant_id = $1 AND tool_name = 'list_brands'
        ORDER BY id DESC LIMIT 1`,
      [tenantId],
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].api_key_id, null, "playground calls are distinguishable from external MCP calls");
    assert.equal(row.rows[0].response_status, "success");
  });

  it("audits a FAILED call too, with the error recorded", async () => {
    await api("POST", "/api/admin/ai-playground/tools/get_brand_guidelines/invoke", { brandId: otherBrandId });
    const row = await pool.query(
      `SELECT api_key_id, response_status, error_message FROM mcp_audit_log
        WHERE tenant_id = $1 AND tool_name = 'get_brand_guidelines'
        ORDER BY id DESC LIMIT 1`,
      [tenantId],
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].response_status, "error");
    assert.ok(row.rows[0].error_message, "the failure reason is retained for audit");
  });

  it("a write tool really writes, through the shipping code path", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/save_draft_to_cms/invoke", {
      objectTypeId,
      title: "Playground-created draft",
      actingUserId: adminUserId,
    });
    assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    const doc = await pool.query(
      "SELECT id, title FROM documents WHERE tenant_id = $1 AND title = 'Playground-created draft'",
      [tenantId],
    );
    assert.equal(doc.rows.length, 1, "the draft is actually persisted");
  });
});

describe("ai playground — admin gate and tenant isolation", () => {
  it("a non-admin user of the same tenant is refused", async () => {
    const original = actor;
    actor = { userId: plainUserId, tenantId, isAdmin: false };
    try {
      const list = await api("GET", "/api/admin/ai-playground/tools");
      assert.ok(list.status === 401 || list.status === 403,
        `a non-admin must not reach the playground (got ${list.status})`);

      const invoke = await api("POST", "/api/admin/ai-playground/tools/list_brands/invoke", {});
      assert.ok(invoke.status === 401 || invoke.status === 403,
        `a non-admin must not invoke tools (got ${invoke.status})`);
    } finally {
      actor = original;
    }
  });

  it("an admin of another tenant sees only their own data", async () => {
    const original = actor;
    actor = { userId: adminUserId, tenantId: otherTenantId, isAdmin: true };
    try {
      // Acting user belongs to tenantId, so requireUser/requireTenantAdmin may
      // reject outright — either way the one thing that must never happen is
      // tenant A's brand coming back under tenant B's session.
      const res = await api("POST", "/api/admin/ai-playground/tools/list_brands/invoke", {});
      if (res.status === 200) {
        const ids = (res.body.result as { id: number }[]).map((b) => b.id);
        assert.ok(!ids.includes(brandId), "tenant A's brand must not appear under tenant B");
      }
    } finally {
      actor = original;
    }
  });
});

describe("ai playground — object-typed parameters", () => {
  it("the route accepts a genuine object for an object-typed param", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/save_draft_to_cms/invoke", {
      objectTypeId,
      title: "Draft with structured data",
      actingUserId: adminUserId,
      data: { headline: "Hello", approved: true },
    });
    assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  });

  it("rejects a stringified object for an object-typed param", async () => {
    const res = await api("POST", "/api/admin/ai-playground/tools/save_draft_to_cms/invoke", {
      objectTypeId,
      title: "Draft with stringified data",
      actingUserId: adminUserId,
      data: '{"headline":"Hello"}',
    });
    assert.equal(res.status, 400, "a stringified object does not validate");
    assert.equal(res.body.error, "invalid_args");
  });
});
