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
import { enableProducts } from "./helpers/productsFixture.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import adminProductsRouter from "../src/routes/admin/reference/products.js";
import productsRouter from "../src/routes/products.js";

// Reference Data > Products: one row per product code. Relations, the "same brand and name keeps one therapy area and
// molecule" rule, unique codes, delete, tenant isolation and admin-only writes.
describe("Products (Reference Data)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  const OTHER_TENANT = 2;
  let acaroid = 0;
  let respiratory = 0;
  let allergen = 0;
  let mite = 0;
  let otherBrand = 0;
  let otherTa = 0;
  let otherMolecule = 0;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    await enableProducts(appDb, TENANT_ID);
    respiratory = Number((await tdb.run("INSERT INTO therapy_areas (name) VALUES ('Allergy')")).lastInsertRowid);
    allergen = Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('allergen extract', ?, 'active')", [respiratory])).lastInsertRowid);
    mite = Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('house dust mite extract', ?, 'active')", [respiratory])).lastInsertRowid);
    acaroid = Number((await tdb.run("INSERT INTO brands (name, status, molecule_id) VALUES ('ACAROID', 'active', ?)", [allergen])).lastInsertRowid);

    await appDb.run("INSERT INTO tenants (id, name, slug) OVERRIDING SYSTEM VALUE VALUES (?, 'Other Pharma', 'other-pharma')", [OTHER_TENANT]);
    const other = getTenantDb(appDb, OTHER_TENANT);
    otherTa = Number((await other.run("INSERT INTO therapy_areas (name) VALUES ('Other TA')")).lastInsertRowid);
    otherMolecule = Number((await other.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('othermab', ?, 'active')", [otherTa])).lastInsertRowid);
    otherBrand = Number((await other.run("INSERT INTO brands (name, status, molecule_id) VALUES ('Gamma', 'active', ?)", [otherMolecule])).lastInsertRowid);
    await other.run(
      "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, status) VALUES (?, ?, ?, 'GAMMA X', 'VI00374', 'active')",
      [otherBrand, otherTa, otherMolecule],
    );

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
    app.use("/admin/products", requireTenantAdmin, adminProductsRouter);
    app.use("/products", productsRouter);
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await resetDb(pool);
    await pool.end();
  });

  const call = async (method: string, p: string, user: number, body?: unknown) => {
    const r = await fetch(`${base}${p}`, {
      method,
      headers: { "x-user": String(user), "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const admin = () => fx.users.admin;
  const row = (extra: Record<string, unknown> = {}) => ({
    brand_id: acaroid, therapy_area_id: respiratory, molecule_id: allergen,
    name: "ACAROID DF", code: "VI00374", product_type: "DF 100%", sku_variant: "AB", ...extra,
  });
  const create = async (extra: Record<string, unknown> = {}) => {
    const r = await call("POST", "/admin/products", admin(), row(extra));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as any;
  };

  it("creates a product: code trimmed and upper-cased, empty optional fields stored as NULL", async () => {
    const p = await create({ code: "  vi00374 ", description: "  ", start_date: "", max_sample_qty: "", launch_date: "2024-03-01" });
    assert.equal(p.code, "VI00374");
    assert.equal(p.brand_name, "ACAROID");
    assert.equal(p.therapy_area_name, "Allergy");
    assert.equal(p.molecule_name, "allergen extract");
    assert.equal(p.description, null);
    assert.equal(p.start_date, null);
    assert.equal(p.max_sample_qty, null);
    assert.equal(p.launch_date, "2024-03-01");
    assert.equal(p.status, "active");
  });

  it("checks the relations: brand, therapy area and molecule exist and the molecule belongs to the therapy area", async () => {
    let r = await call("POST", "/admin/products", admin(), row({ code: "X1", molecule_id: fx.molecules.alpha }));
    assert.equal(r.status, 400);
    assert.match(r.json.details.fields.molecule_id, /does not belong to therapy area Allergy/);
    r = await call("POST", "/admin/products", admin(), row({ code: "X1", brand_id: 999999 }));
    assert.equal(r.status, 400);
    assert.ok(r.json.details.fields.brand_id);
    // A brand, therapy area or molecule of another tenant is "does not exist" here.
    r = await call("POST", "/admin/products", admin(), row({ code: "X1", brand_id: otherBrand, therapy_area_id: otherTa, molecule_id: otherMolecule }));
    assert.equal(r.status, 400);
    assert.ok(r.json.details.fields.brand_id && r.json.details.fields.therapy_area_id && r.json.details.fields.molecule_id);
    r = await call("POST", "/admin/products", admin(), row({ code: "X1", therapy_area_id: "", molecule_id: null }));
    assert.equal(r.status, 400);
    assert.ok(r.json.details.fields.therapy_area_id && r.json.details.fields.molecule_id);
  });

  it("does not accept an inactive brand, therapy area or molecule for a product; a product keeps a parent deactivated later", async () => {
    const asleep = Number((await tdb.run("INSERT INTO therapy_areas (name, status) VALUES ('Dormant TA', 'inactive')")).lastInsertRowid);
    const asleepMolecule = Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('dormant molecule', ?, 'inactive')", [respiratory])).lastInsertRowid);
    const asleepBrand = Number((await tdb.run("INSERT INTO brands (name, status) VALUES ('DORMANT BRAND', 'inactive')")).lastInsertRowid);

    // A new product cannot use any of them.
    let r = await call("POST", "/admin/products", admin(), row({ code: "IN1", brand_id: asleepBrand }));
    assert.equal(r.status, 400);
    assert.match(r.json.details.fields.brand_id, /inactive/);
    r = await call("POST", "/admin/products", admin(), row({ code: "IN2", molecule_id: asleepMolecule }));
    assert.equal(r.status, 400);
    assert.match(r.json.details.fields.molecule_id, /inactive/);
    r = await call("POST", "/admin/products", admin(), row({ code: "IN3", therapy_area_id: asleep, molecule_id: asleepMolecule }));
    assert.equal(r.status, 400);
    assert.match(r.json.details.fields.therapy_area_id, /inactive/);

    // A product made while its molecule was active keeps it after the molecule is deactivated: it can still be edited,
    // but another product cannot be moved onto the inactive molecule.
    const kept = await create({ code: "KEEP1", name: "KEEP ME", molecule_id: mite });
    await tdb.run("UPDATE molecules SET status = 'inactive' WHERE id = ?", [mite]);
    r = await call("PUT", `/admin/products/${kept.id}`, admin(), row({ code: "KEEP1", name: "KEEP ME", molecule_id: mite, description: "still editable" }));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.description, "still editable");
    const other = await create({ code: "KEEP2", name: "ANOTHER ONE" });
    r = await call("PUT", `/admin/products/${other.id}`, admin(), row({ code: "KEEP2", name: "ANOTHER ONE", molecule_id: mite }));
    assert.equal(r.status, 400);
    assert.match(r.json.details.fields.molecule_id, /inactive/);
    await tdb.run("UPDATE molecules SET status = 'active' WHERE id = ?", [mite]);
  });

  it("validates the values: name, code characters, variant length, dates and quantities", async () => {
    const bad = async (extra: Record<string, unknown>, field: string) => {
      const r = await call("POST", "/admin/products", admin(), row({ code: "X2", sku_variant: null, ...extra }));
      assert.equal(r.status, 400, `${field}: ${JSON.stringify(r.json)}`);
      assert.ok(r.json.details.fields[field], `${field}: ${JSON.stringify(r.json)}`);
    };
    await bad({ name: "" }, "name");
    await bad({ name: "N".repeat(121) }, "name");
    await bad({ code: "" }, "code");
    await bad({ code: "VI 003" }, "code");
    await bad({ code: "VI/003" }, "code");
    await bad({ code: "V".repeat(41) }, "code");
    await bad({ sku_variant: "V".repeat(21) }, "sku_variant");
    await bad({ start_date: "2024-02-30" }, "start_date");
    await bad({ start_date: "2024-05-01", end_date: "2024-04-01" }, "end_date");
    await bad({ max_sample_qty: -1 }, "max_sample_qty");
    await bad({ min_sample_qty: 1.5 }, "min_sample_qty");
    await bad({ max_sample_qty: 2, min_sample_qty: 3 }, "min_sample_qty");
    await bad({ status: "retired" }, "status");
    // Codes may use - _ . ; 40 characters is fine.
    const ok = await create({ code: "ab-1_2.3", sku_variant: null, name: "Code shape check" });
    assert.equal(ok.code, "AB-1_2.3");
    await create({ code: "C".repeat(40), sku_variant: null, name: "Code shape check 2", max_sample_qty: 0, min_sample_qty: 0 });
  });

  it("keeps one therapy area and molecule per brand and name, and moves the variants together on an edit", async () => {
    await create({ code: "VI00375", sku_variant: "ABB" });
    // Another row of ACAROID DF with a different molecule is refused.
    let r = await call("POST", "/admin/products", admin(), row({ code: "VI00376", sku_variant: "B", molecule_id: mite }));
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match(r.json.details.fields.molecule_id, /same therapy area and molecule/);
    // Different case, same product name.
    r = await call("POST", "/admin/products", admin(), row({ name: "acaroid df", code: "VI00376", sku_variant: "B", molecule_id: mite }));
    assert.equal(r.status, 400);

    const b = await create({ code: "VI00376", sku_variant: "B" });
    await create({ code: "VI00377", sku_variant: "BB" });
    // Changing the molecule of one row changes it for all rows of the name.
    r = await call("PUT", `/admin/products/${b.id}`, admin(), row({ code: "VI00376", sku_variant: "B", molecule_id: mite }));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.variants_updated, 3);
    const rows = (await call("GET", `/products?brand_id=${acaroid}&name=ACAROID%20DF`, fx.users.author)).json as any[];
    assert.deepEqual(rows.map((x) => x.sku_variant), ["AB", "ABB", "B", "BB"]);
    assert.ok(rows.every((x) => x.molecule_id === mite));
    // Renaming a row into another name must match that name's molecule.
    await create({ name: "ACAROID TAB", code: "VI00400", sku_variant: null });
    r = await call("PUT", `/admin/products/${b.id}`, admin(), row({ name: "ACAROID TAB", code: "VI00376", sku_variant: "B", molecule_id: mite }));
    assert.equal(r.status, 400);
    // Put the group back for the other tests.
    r = await call("PUT", `/admin/products/${b.id}`, admin(), row({ code: "VI00376", sku_variant: "B" }));
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });

  it("refuses a duplicate code in the brand and a duplicate variant of a name; the same code under another brand is another product", async () => {
    let r = await call("POST", "/admin/products", admin(), row({ code: "vi00374", sku_variant: "X" }));
    assert.equal(r.status, 409);
    assert.equal(r.json.error, "product_code_exists");
    r = await call("POST", "/admin/products", admin(), row({ code: "VI00399", sku_variant: "ab" }));
    assert.equal(r.status, 400);
    assert.ok(r.json.details.fields.sku_variant);
    const beta = await create({ brand_id: fx.brands.beta, therapy_area_id: fx.therapyAreas.onco, molecule_id: fx.molecules.beta, name: "BETA ONE", code: "VI00374", sku_variant: "AB" });
    assert.equal(beta.code, "VI00374");
  });

  it("lists with filters and search; the form read is ordered by name then variant, active only by default", async () => {
    const all = (await call("GET", `/admin/products?brand_id=${acaroid}`, admin())).json as any[];
    assert.ok(all.length >= 4);
    assert.ok(all.every((p) => p.brand_id === acaroid && p.usage.total === 0));
    const search = (await call("GET", "/admin/products?search=vi0037", admin())).json as any[];
    assert.deepEqual(search.filter((p) => p.brand_id === acaroid).map((p) => p.code).sort(), ["VI00374", "VI00375", "VI00376", "VI00377"]);
    const byMolecule = (await call("GET", `/admin/products?molecule_id=${fx.molecules.beta}`, admin())).json as any[];
    assert.deepEqual(byMolecule.map((p) => p.code), ["VI00374"]);
    assert.equal(byMolecule[0].brand_id, fx.brands.beta);

    const target = all.find((p) => p.code === "VI00377");
    let r = await call("POST", `/admin/products/${target.id}/deactivate`, admin());
    assert.equal(r.json.status, "inactive");
    const active = (await call("GET", `/products?brand_id=${acaroid}&name=acaroid%20df`, fx.users.author)).json as any[];
    assert.deepEqual(active.map((p) => p.code), ["VI00374", "VI00375", "VI00376"]);
    const everything = (await call("GET", `/products?brand_id=${acaroid}&name=acaroid%20df&status=all`, fx.users.author)).json as any[];
    assert.equal(everything.length, 4);
    assert.deepEqual((await call("GET", "/products", fx.users.author)).json, []);
    assert.equal((await call("GET", "/products?brand_id=abc", fx.users.author)).status, 400);
    const inactive = (await call("GET", `/admin/products?status=inactive`, admin())).json as any[];
    assert.deepEqual(inactive.map((p) => p.code), ["VI00377"]);
    r = await call("POST", `/admin/products/${target.id}/activate`, admin());
    assert.equal(r.json.status, "active");
  });

  it("deletes an unused product", async () => {
    const p = await create({ name: "Throwaway", code: "TMP-1", sku_variant: null });
    assert.equal((await call("DELETE", `/admin/products/${p.id}`, admin())).status, 200);
    assert.equal((await call("GET", `/admin/products/${p.id}`, admin())).status, 404);
  });

  it("is tenant-isolated: another tenant's product is not listed, read, changed or deleted", async () => {
    const otherId = (await appDb.get<{ id: number }>("SELECT id FROM products WHERE tenant_id = ?", [OTHER_TENANT]))!.id;
    const list = (await call("GET", "/admin/products", admin())).json as any[];
    assert.ok(!list.some((p) => p.id === otherId));
    assert.equal((await call("GET", `/admin/products/${otherId}`, admin())).status, 404);
    assert.equal((await call("GET", `/products/${otherId}`, fx.users.author)).status, 404);
    assert.deepEqual((await call("GET", `/products?brand_id=${otherBrand}`, fx.users.author)).json, []);
    assert.equal((await call("PUT", `/admin/products/${otherId}`, admin(), row({ code: "NEW" }))).status, 404);
    assert.equal((await call("POST", `/admin/products/${otherId}/deactivate`, admin())).status, 404);
    assert.equal((await call("DELETE", `/admin/products/${otherId}`, admin())).status, 404);
    const still = await appDb.get<{ status: string; code: string }>("SELECT status, code FROM products WHERE id = ?", [otherId]);
    assert.deepEqual(still, { status: "active", code: "VI00374" });
  });

  it("lets only a tenant admin write; any signed-in user reads the form list", async () => {
    const author = fx.users.author;
    assert.equal((await call("POST", "/admin/products", author, row({ code: "NOPE" }))).status, 403);
    assert.equal((await call("GET", "/admin/products", author)).status, 403);
    const someId = ((await call("GET", "/admin/products", admin())).json as any[])[0].id;
    assert.equal((await call("PUT", `/admin/products/${someId}`, author, row({ code: "NOPE" }))).status, 403);
    assert.equal((await call("DELETE", `/admin/products/${someId}`, author)).status, 403);
    assert.equal((await call("POST", `/admin/products/${someId}/deactivate`, author)).status, 403);
    assert.equal((await call("GET", `/products?brand_id=${acaroid}`, author)).status, 200);
  });
});
