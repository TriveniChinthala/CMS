import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import textAssetsRouter from "../src/routes/admin/text-assets.js";
import claimsRouter from "../src/routes/admin/claims.js";
import documentsRouter from "../src/routes/documents.js";

// CMS-276 (dev-server C7 / N2): a brand / molecule / indication id beyond a
// Postgres integer (99999999999) was a 500 carrying the Postgres error text on
// text-asset create; the same shared scope check (assertClaimScope) guards
// claim create/edit and harvest accept. Every such id must be the ordinary
// 400 "Please select a valid ..." and nothing is written.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

interface Fx { med: number; brand: number; molecule: number; piSection: number; doc: number; claim: number }
let fx: Fx;
let server: http.Server;
let baseUrl = "";

const HUGE = 99999999999;
const CASES: Array<[Record<string, unknown>, string]> = [
  [{ brand_id: HUGE }, "Please select a valid Brand."],
  [{ brand_id: String(HUGE) }, "Please select a valid Brand."],
  [{ brand_id: 2147483648 }, "Please select a valid Brand."],
  [{ brand_id: -1 }, "Please select a valid Brand."],
  [{ molecule_id: HUGE }, "Please select a valid Molecule."],
  [{ molecule_id: 1.5 }, "Please select a valid Molecule."],
];

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  // Harvest accept is gated per tenant (migration 195_tenant_harvest_claims_enabled); enable it so
  // the scope-id validation, not the feature gate, answers the harvest case.
  await db.run("INSERT INTO tenants (id, name, slug, status, harvest_claims_enabled) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active', true)", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const role = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const med = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [med, role]);
  const molecule = await id("INSERT INTO molecules (inn_name) VALUES ('verixaban')");
  const brand = await id("INSERT INTO brands (name, molecule_id) VALUES ('Verix', ?)", [molecule]);
  const pi = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand]);
  await id("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'Warnings')", [pi]);
  // A brandless PI section, so the PI-brand check does not answer before the scope check.
  const piAny = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (NULL, '1.0', 'active')");
  const piSection = await id("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'General')", [piAny]);
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const stage = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, role]);
  const doc = await id(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES (?, ?, 'WCK-2026-0001', 'Verix leave piece', ?, ?, 'promotional')`,
    [ot, lc, stage, med],
  );
  const claim = await id(
    "INSERT INTO claims (claim_text, claim_type, brand_id, molecule_id, created_by) VALUES ('Existing', 'safety', ?, ?, ?)",
    [brand, molecule, med],
  );
  return { med, brand, molecule, piSection, doc, claim };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: fx.med, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/text-assets", requireTenant, textAssetsRouter);
  app.use("/api/admin/claims", requireTenant, claimsRouter);
  app.use("/api/documents", requireTenant, documentsRouter);
  return app;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: res.status, body: parsed };
}

const count = async (table: string) => Number((await pool.query(`SELECT COUNT(*) n FROM ${table}`)).rows[0].n);

describe("scope ids beyond a Postgres integer are a 400, not a 500 (CMS-276)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    fx = await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("text asset create and edit", async () => {
    const before = await count("text_assets");
    let n = 0;
    for (const [extra, msg] of CASES) {
      const r = await call("POST", "/api/admin/text-assets", { name: `Snippet ${++n}`, asset_type: "boilerplate", content: "t", ...extra });
      assert.equal(r.status, 400, JSON.stringify(extra));
      assert.equal(r.body.error, msg);
    }
    assert.equal(await count("text_assets"), before);
    const ok = await call("POST", "/api/admin/text-assets", { name: "Fine", asset_type: "boilerplate", content: "t" });
    assert.equal(ok.status, 201);
    for (const [extra, msg] of CASES) {
      const r = await call("PUT", `/api/admin/text-assets/${ok.body.id}`, extra);
      assert.equal(r.status, 400, JSON.stringify(extra));
      assert.equal(r.body.error, msg);
    }
  });

  it("claim create and edit, including a huge indication_id", async () => {
    const all = [...CASES, [{ molecule_id: fx.molecule, indication_id: HUGE }, "Please select a valid Indication."]] as Array<[Record<string, unknown>, string]>;
    const before = await count("claims");
    const base = { claim_text: "Verix may cause headache.", claim_type: "safety", pi_section_links: [{ pi_section_id: fx.piSection }] };
    for (const [extra, msg] of all) {
      const r = await call("POST", "/api/admin/claims", { ...base, ...extra });
      assert.equal(r.status, 400, `create ${JSON.stringify(extra)}`);
      assert.equal(r.body.error, msg);
      const e = await call("PUT", `/api/admin/claims/${fx.claim}`, { ...base, brand_id: fx.brand, molecule_id: fx.molecule, ...extra });
      assert.equal(e.status, 400, `edit ${JSON.stringify(extra)}`);
      assert.equal(e.body.error, msg);
    }
    const pi = await call("POST", "/api/admin/claims", { ...base, pi_section_links: [{ pi_section_id: HUGE }] });
    assert.equal(pi.status, 400);
    assert.equal(pi.body.error, "one or more pi_section_id not found");
    const pair = await call("POST", "/api/admin/claims", { ...base, paired_claim_ids: [HUGE] });
    assert.equal(pair.status, 400);
    assert.equal(pair.body.error, "one or more paired_claim_ids not found");
    assert.equal(await count("claims"), before);
  });

  it("harvest accept", async () => {
    const before = await count("claims");
    const r1 = await call("POST", `/api/documents/${fx.doc}/harvest-claims/accept`, {
      claim_text: "Verix is effective.", claim_type: "safety", brand_id: HUGE,
    });
    assert.equal(r1.status, 400);
    assert.equal(r1.body.error, "Please select a valid Brand.");
    const r2 = await call("POST", `/api/documents/${fx.doc}/harvest-claims/accept`, {
      claim_text: "Verix is effective.", claim_type: "safety", molecule_id: fx.molecule, indication_id: HUGE,
    });
    assert.equal(r2.status, 400);
    assert.equal(r2.body.error, "Please select a valid Indication.");
    assert.equal(await count("claims"), before);
  });
});
