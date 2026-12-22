import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import moleculesRouter from "../src/routes/admin/reference/molecules.js";
import therapyAreasRouter from "../src/routes/admin/reference/therapy-areas.js";
import divisionsRouter from "../src/routes/admin/reference/divisions.js";
import skusRouter from "../src/routes/admin/reference/skus.js";

// Reference Data: a value set inactive is kept for history but cannot be given to a new record. The record that already
// holds it keeps it, so it can still be edited. (Products are covered in products.test.ts.)
describe("Reference data: inactive parents are not accepted for a new link", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  let activeTa = 0;
  let inactiveTa = 0;
  let activeBrand = 0;
  let inactiveBrand = 0;
  let businessUnit = 0;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    activeTa = Number((await tdb.run("INSERT INTO therapy_areas (name, status) VALUES ('Live TA', 'active')")).lastInsertRowid);
    inactiveTa = Number((await tdb.run("INSERT INTO therapy_areas (name, status) VALUES ('Retired TA', 'inactive')")).lastInsertRowid);
    activeBrand = Number((await tdb.run("INSERT INTO brands (name, status) VALUES ('LIVEBRAND', 'active')")).lastInsertRowid);
    inactiveBrand = Number((await tdb.run("INSERT INTO brands (name, status) VALUES ('RETIREDBRAND', 'inactive')")).lastInsertRowid);
    businessUnit = Number((await tdb.run("INSERT INTO business_units (name, slug, status) VALUES ('Inactive Test BU', 'inactive-test-bu', 'active')")).lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use(async (req, _res, next) => {
      const userId = Number(req.get("x-user"));
      const u = await tdb.get<{ password_changed_at: string | null }>("SELECT password_changed_at FROM users WHERE id = ?", [userId]);
      (req as any).tenantDb = tdb;
      (req as any).tenantId = TENANT_ID;
      (req as any).session = { userId, userType: "user", tenantId: TENANT_ID, passwordChangedAt: u?.password_changed_at ?? null };
      next();
    });
    app.use("/molecules", requireTenantAdmin, moleculesRouter);
    app.use("/therapy-areas", requireTenantAdmin, therapyAreasRouter);
    app.use("/divisions", requireTenantAdmin, divisionsRouter);
    app.use("/skus", requireTenantAdmin, skusRouter);
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await resetDb(pool);
    await pool.end();
  });

  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(`${base}${p}`, {
      method,
      headers: { "x-user": String(fx.users.admin), "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };

  it("a molecule: an active therapy area is accepted, an inactive one is refused, the one it already has is kept", async () => {
    let r = await call("POST", "/molecules", { inn_name: "refused molecule", therapy_area_id: inactiveTa });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "inactive_therapy_area");
    r = await call("POST", "/molecules", { inn_name: "accepted molecule", therapy_area_id: activeTa });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const id = r.json.id as number;

    // The therapy area is deactivated later: the molecule can still be edited, but cannot move to another inactive one.
    await tdb.run("UPDATE therapy_areas SET status = 'inactive' WHERE id = ?", [activeTa]);
    r = await call("PUT", `/molecules/${id}`, { inn_name: "accepted molecule", therapy_area_id: activeTa, atc_code: "A01" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.atc_code, "A01");
    r = await call("PUT", `/molecules/${id}`, { inn_name: "accepted molecule", therapy_area_id: inactiveTa });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "inactive_therapy_area");
    await tdb.run("UPDATE therapy_areas SET status = 'active' WHERE id = ?", [activeTa]);
  });

  it("a therapy area: an inactive parent is refused for a new one, the parent it already has is kept", async () => {
    let r = await call("POST", "/therapy-areas", { name: "Child of retired", parent_id: inactiveTa });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "inactive_parent");
    r = await call("POST", "/therapy-areas", { name: "Child of live", parent_id: activeTa });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const id = r.json.id as number;

    await tdb.run("UPDATE therapy_areas SET status = 'inactive' WHERE id = ?", [activeTa]);
    r = await call("PUT", `/therapy-areas/${id}`, { name: "Child of live (renamed)", parent_id: activeTa });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await call("PUT", `/therapy-areas/${id}`, { name: "Child of live (renamed)", parent_id: inactiveTa });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "inactive_parent");
    await tdb.run("UPDATE therapy_areas SET status = 'active' WHERE id = ?", [activeTa]);
  });

  it("a SKU: an inactive brand is refused for a new SKU, the brand it already has is kept", async () => {
    const body = (brand: number) => ({ brand_id: brand, label: "Pack", strength: "10 mg", dosage_form: "Tablet", pack_size: "30" });
    let r = await call("POST", "/skus", body(inactiveBrand));
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "inactive_brand");
    r = await call("POST", "/skus", body(activeBrand));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const id = r.json.id as number;

    await tdb.run("UPDATE brands SET status = 'inactive' WHERE id = ?", [activeBrand]);
    r = await call("PUT", `/skus/${id}`, { ...body(activeBrand), label: "Pack renamed" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.label, "Pack renamed");
    await tdb.run("UPDATE brands SET status = 'active' WHERE id = ?", [activeBrand]);
  });

  it("a division: an inactive brand is refused when linking, a brand already linked is kept", async () => {
    let r = await call("POST", "/divisions", { name: "Refused division", business_unit_id: businessUnit, brand_ids: [inactiveBrand] });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /inactive/);
    r = await call("POST", "/divisions", { name: "Accepted division", business_unit_id: businessUnit, brand_ids: [activeBrand] });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const id = r.json.id as number;

    // The brand is deactivated later: the division keeps it on a save, and another inactive brand cannot be added.
    await tdb.run("UPDATE brands SET status = 'inactive' WHERE id = ?", [activeBrand]);
    r = await call("PATCH", `/divisions/${id}`, { name: "Accepted division", brand_ids: [activeBrand] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.brand_ids, [activeBrand]);
    r = await call("PATCH", `/divisions/${id}`, { brand_ids: [activeBrand, inactiveBrand] });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /inactive/);
    await tdb.run("UPDATE brands SET status = 'active' WHERE id = ?", [activeBrand]);
  });
});
