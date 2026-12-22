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
import adminProductsRouter from "../src/routes/admin/reference/products.js";
import adminObjectTypesRouter from "../src/routes/admin/object-types.js";
import productsRouter from "../src/routes/products.js";
import objectTypesRouter from "../src/routes/object-types.js";
import hubRouter from "../src/routes/admin/master-data-hub.js";
import { isProductsEnabled, isProductsEnabledFor } from "../src/services/productsFeature.js";
import { setProductsEnabled } from "./helpers/productsFixture.js";

// The product master is a per-tenant switch (migration 164): off for every tenant until the platform admin ticks the
// Products menu item. Off hides every product surface and refuses product writes; nothing is deleted.
describe("Products: the per-tenant switch", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  let allergy = 0;
  let allergen = 0;
  let acaroid = 0;
  let productId = 0;
  let productOt = 0;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    allergy = Number((await tdb.run("INSERT INTO therapy_areas (name) VALUES ('Allergy')")).lastInsertRowid);
    allergen = Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('allergen extract', ?, 'active')", [allergy])).lastInsertRowid);
    acaroid = Number((await tdb.run("INSERT INTO brands (name, status, molecule_id) VALUES ('ACAROID', 'active', ?)", [allergen])).lastInsertRowid);
    productId = Number((await tdb.run(
      "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, sku_variant) VALUES (?, ?, ?, 'ACAROID DF', 'VI00374', 'AB')",
      [acaroid, allergy, allergen],
    )).lastInsertRowid);
    productOt = Number((await tdb.run("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo with product', 'promo-product', 'PWP')")).lastInsertRowid);
    const field = async (slug: string, name: string, type: string, order: number) =>
      tdb.run(
        "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, ?, ?, ?, 0, ?, '{}')",
        [productOt, name, slug, type, order],
      );
    await field("brand", "Brand", "brand_picker", 1);
    await field("product", "Product", "product_picker", 2);
    await field("molecule", "Molecule", "molecule_picker", 3);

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
    app.use("/admin/object-types", requireTenantAdmin, adminObjectTypesRouter);
    app.use("/admin/master-data", requireTenantAdmin, hubRouter);
    app.use("/products", productsRouter);
    app.use("/object-types", objectTypesRouter);
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await resetDb(pool);
    await pool.end();
  });

  const call = async (method: string, p: string, body?: unknown, user = fx.users.admin) => {
    const r = await fetch(`${base}${p}`, {
      method,
      headers: { "x-user": String(user), "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const fieldTypes = async () => ((await call("GET", `/object-types/${productOt}/schema`, undefined, fx.users.author)).json.fields as Array<{ field_type: string }>).map((f) => f.field_type);

  it("is off for a tenant until the platform admin ticks the Products menu item", async () => {
    assert.equal(await isProductsEnabled(appDb, TENANT_ID), false);
    assert.equal(await isProductsEnabledFor(tdb), false);
    await setProductsEnabled(appDb, TENANT_ID, true);
    assert.equal(await isProductsEnabled(appDb, TENANT_ID), true);
    assert.equal(await isProductsEnabledFor(tdb), true);
    // Ticking twice keeps one entry; other items are left alone.
    await appDb.run("UPDATE tenants SET enabled_menu_items = enabled_menu_items || '[\"/app/binders\"]'::jsonb WHERE id = ?", [TENANT_ID]);
    await setProductsEnabled(appDb, TENANT_ID, true);
    const items = (await appDb.get<{ enabled_menu_items: string[] }>("SELECT enabled_menu_items FROM tenants WHERE id = ?", [TENANT_ID]))!.enabled_menu_items;
    assert.deepEqual([...items].sort(), ["/app/admin/reference/products", "/app/binders"]);
    await setProductsEnabled(appDb, TENANT_ID, false);
    assert.deepEqual((await appDb.get<{ enabled_menu_items: string[] }>("SELECT enabled_menu_items FROM tenants WHERE id = ?", [TENANT_ID]))!.enabled_menu_items, ["/app/binders"]);
  });

  it("off: the product endpoints answer 404 products_disabled, for admins and for the forms; the rows stay", async () => {
    await setProductsEnabled(appDb, TENANT_ID, false);
    for (const [method, p, body] of [
      ["GET", "/admin/products"], ["GET", `/admin/products/${productId}`], ["POST", "/admin/products", { brand_id: acaroid, name: "X", code: "X1" }],
      ["PUT", `/admin/products/${productId}`, { name: "Y" }], ["POST", `/admin/products/${productId}/deactivate`], ["DELETE", `/admin/products/${productId}`],
      ["GET", `/products?brand_id=${acaroid}`], ["GET", `/products/${productId}`],
      ["GET", "/admin/master-data/products-grid"], ["GET", "/admin/master-data/products-grid/export?format=csv"],
    ] as Array<[string, string, unknown?]>) {
      const r = await call(method, p, body);
      assert.equal(r.status, 404, `${method} ${p}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error, "products_disabled");
    }
    const row = await tdb.get<{ name: string; status: string }>("SELECT name, status FROM products WHERE id = ?", [productId]);
    assert.deepEqual(row, { name: "ACAROID DF", status: "active" }, "nothing was changed or deleted");
    // The other hub endpoints keep working.
    assert.equal((await call("GET", "/admin/master-data/inventory")).status, 200);
  });

  it("on: the same endpoints answer", async () => {
    await setProductsEnabled(appDb, TENANT_ID, true);
    assert.equal((await call("GET", "/admin/products")).status, 200);
    assert.equal((await call("GET", `/products?brand_id=${acaroid}`)).status, 200);
    assert.equal((await call("GET", `/products/${productId}`)).json.code, "VI00374");
    assert.equal((await call("GET", "/admin/master-data/products-grid")).status, 200);
  });

  it("the form schema has the Product field only while the switch is on", async () => {
    await setProductsEnabled(appDb, TENANT_ID, true);
    assert.deepEqual(await fieldTypes(), ["brand_picker", "product_picker", "molecule_picker"]);
    await setProductsEnabled(appDb, TENANT_ID, false);
    assert.deepEqual(await fieldTypes(), ["brand_picker", "molecule_picker"], "hidden, the definition itself stays");
    const defs = (await call("GET", `/admin/object-types/${productOt}/fields`)).json as Array<{ field_type: string }>;
    assert.ok(!defs.some((f) => f.field_type === "product_picker"), "the content type editor hides it too");
    assert.equal(await tdb.get("SELECT id FROM field_definitions WHERE object_type_id = ? AND field_type = 'product_picker'", [productOt]) !== undefined, true, "the definition stays");
    await setProductsEnabled(appDb, TENANT_ID, true);
    assert.ok(((await call("GET", `/admin/object-types/${productOt}/fields`)).json as Array<{ field_type: string }>).some((f) => f.field_type === "product_picker"), "and shows again when on");
  });

  it("the content type editor cannot add a Product field, or turn a field into one, while the switch is off", async () => {
    await setProductsEnabled(appDb, TENANT_ID, false);
    const add = await call("POST", `/admin/object-types/${productOt}/fields`, { name: "Variant", field_type: "product_picker" });
    assert.equal(add.status, 400);
    assert.equal(add.json.error, "products_disabled");
    const fields = (await call("GET", `/admin/object-types/${productOt}/fields`)).json as Array<{ id: number; slug: string; field_type: string; name: string }>;
    const molecule = fields.find((f) => f.slug === "molecule")!;
    const turn = await call("PUT", `/admin/object-types/${productOt}/fields/${molecule.id}`, { name: molecule.name, field_type: "product_picker" });
    assert.equal(turn.status, 400);
    assert.equal(turn.json.error, "products_disabled");
    await setProductsEnabled(appDb, TENANT_ID, true);
    const ok = await call("POST", `/admin/object-types/${productOt}/fields`, { name: "Variant", field_type: "product_picker" });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    await tdb.run("DELETE FROM field_definitions WHERE id = ?", [ok.json.id]);
  });
});
