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

// CMS-276
// D276-2: DELETE /api/admin/text-assets/:id removes only a DRAFT snippet that
//         was never used; under review, approved and withdrawn ones get 409.
// D276-3: localisations compare country codes through the IN/IND (alpha-2 /
//         alpha-3) equivalence the claims library uses: lookup by country and
//         the duplicate check on create.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

let med = 0;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<void> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const role = Number((await tdb.run("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)")).lastInsertRowid);
  med = Number((await tdb.run("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')")).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [med, role]);
}

async function asset(status: string): Promise<number> {
  const tdb = getTenantDb(makeDb(pool), TENANT_ID);
  return Number((await tdb.run(
    `INSERT INTO text_assets (name, asset_type, content, approval_status, created_by)
     VALUES (?, 'boilerplate', 'safety text', ?, ?)`,
    [`Snippet ${status} ${Math.random()}`, status, med],
  )).lastInsertRowid);
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: med, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/text-assets", requireTenant, textAssetsRouter);
  return app;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/admin/text-assets${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const exists = async (id: number) => (await pool.query("SELECT 1 FROM text_assets WHERE id = $1", [id])).rowCount === 1;
const localise = (id: number, country: string) => call("POST", `/${id}/localizations`, {
  target_language_code: "hi", target_language_label: "Hindi", target_country_code: country,
  localized_name: "Hindi snippet", localized_content: "Hindi text",
});

describe("text asset delete and country equivalence (CMS-276)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("refuses to delete an under-review, approved or withdrawn snippet even when unused", async () => {
    for (const status of ["under_review", "approved", "withdrawn"]) {
      const id = await asset(status);
      const r = await call("DELETE", `/${id}`);
      assert.equal(r.status, 409, status);
      assert.match(r.body.error, /cannot be deleted/);
      assert.equal(await exists(id), true, status);
    }
  });

  it("deletes an unused draft snippet", async () => {
    const id = await asset("draft");
    const r = await call("DELETE", `/${id}`);
    assert.equal(r.status, 200);
    assert.equal(await exists(id), false);
  });

  it("treats IN and IND as the same market for the duplicate check", async () => {
    const id = await asset("approved");
    assert.equal((await localise(id, "IN")).status, 201);
    const dup = await localise(id, "IND");
    assert.equal(dup.status, 400);
    assert.match(dup.body.error, /already has a hi localization/);
    const n = (await pool.query("SELECT COUNT(*) n FROM text_asset_localizations WHERE source_asset_id = $1", [id])).rows[0].n;
    assert.equal(Number(n), 1);
  });

  it("finds an approved IN localisation when asked for IND, and the reverse", async () => {
    const id = await asset("approved");
    const loc = await localise(id, "IN");
    await pool.query("UPDATE text_asset_localizations SET approval_status = 'approved' WHERE id = $1", [loc.body.id]);
    for (const country of ["IND", "IN", "ind"]) {
      const r = await call("GET", `/localizations/by-country?country=${country}`);
      assert.equal(r.status, 200);
      assert.ok(r.body.localizations.some((l: { id: number }) => l.id === loc.body.id), country);
    }
  });
});
