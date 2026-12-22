import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import * as XLSX from "xlsx";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { enableProducts, setProductsEnabled } from "./helpers/productsFixture.js";
import masterDataRouter from "../src/routes/admin/master-data.js";
import { writeAudit } from "../src/services/audit.js";
import { MASTER_DATA_TYPES, PRODUCT_GRID_COLUMNS, qualityChecks, qualityRecords } from "../src/services/masterDataHub.js";
import { validateCatalog } from "../src/services/masterDataCatalog.js";

// The Master Data hub reads the reference data the existing screens manage: inventory, data quality, a lazy hierarchy,
// the Products sheet layout (with an export that can be uploaded again) and the recent changes from the audit log.
describe("Master Data hub", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  const OTHER = 2;
  let otherAdmin = 0;
  let otherTa = 0;
  const id: Record<string, number> = {};

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    await enableProducts(appDb, TENANT_ID);
    const ta = async (name: string, status = "active", parent: number | null = null) =>
      Number((await tdb.run("INSERT INTO therapy_areas (name, status, parent_id) VALUES (?, ?, ?)", [name, status, parent])).lastInsertRowid);
    const molecule = async (name: string, taId: number, status = "active") =>
      Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES (?, ?, ?)", [name, taId, status])).lastInsertRowid);
    const brand = async (name: string, status = "active") =>
      Number((await tdb.run("INSERT INTO brands (name, status) VALUES (?, ?)", [name, status])).lastInsertRowid);
    const product = async (key: string, brandId: number, taId: number, molId: number, name: string, code: string, variant: string | null, status = "active", extra: Record<string, unknown> = {}) => {
      id[key] = Number((await tdb.run(
        `INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, sku_variant, status, product_type, start_date, end_date, launch_date, max_sample_qty, min_sample_qty, description)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [brandId, taId, molId, name, code, variant, status, extra.product_type ?? null, extra.start_date ?? null, extra.end_date ?? null, extra.launch_date ?? null, extra.max ?? null, extra.min ?? null, extra.description ?? null],
      )).lastInsertRowid);
    };
    const sku = async (key: string, brandId: number, code: string, productId: number | null, active = 1) => {
      id[key] = Number((await tdb.run("INSERT INTO skus (brand_id, code, label, product_id, is_active) VALUES (?, ?, ?, ?, ?)", [brandId, code, code, productId, active])).lastInsertRowid);
    };

    id.allergy = await ta("Allergy");
    id.allergySub = await ta("Allergy Sub", "active", id.allergy);
    id.dormantTa = await ta("Dormant TA", "inactive");
    id.orphanSub = await ta("Orphan Sub", "active", id.dormantTa); // active under an inactive parent
    id.allergen = await molecule("allergen extract", id.allergy);
    id.mite = await molecule("mite extract", id.allergy);
    id.staleMol = await molecule("stale mol", id.dormantTa); // active under an inactive therapy area

    id.acaroid = await brand("ACAROID");
    id.lonely = await brand("LONELY"); // active, no products
    id.ghost = await brand("GHOST", "inactive"); // inactive, no products: not counted
    id.under = await brand("UNDER", "inactive");
    await product("df_ab", id.acaroid, id.allergy, id.allergen, "ACAROID DF", "VI00374", "AB", "active", {
      product_type: "DF 100%", start_date: "2024-01-15", end_date: "2030-12-31", launch_date: "2024-03-01", max: 10, min: 1, description: "Allergen immunotherapy",
    });
    await product("df_abb", id.acaroid, id.allergy, id.allergen, "ACAROID DF", "VI00375", "ABB");
    await product("p_mite", id.acaroid, id.allergy, id.mite, "ACAROID MITE", "VI00500", null);
    await product("under_x", id.under, id.allergy, id.allergen, "UNDER X", "UX1", null); // active under an inactive brand
    await product("old", id.acaroid, id.allergy, id.allergen, "OLD ONE", "OLD1", null, "inactive");
    await sku("sku_ok", id.acaroid, "ACA-OK", id.df_ab);
    await sku("sku_nop1", fx.brands.alpha, "ALP-1", null);
    await sku("sku_nop2", fx.brands.alpha, "ALP-2", null, 0);
    await sku("sku_under_product", id.acaroid, "ACA-OLD", id.old); // active under an inactive product
    await sku("sku_under_brand", id.under, "UND-1", null); // active under an inactive brand (and no product)

    // A second tenant with data of its own.
    await appDb.run("INSERT INTO tenants (id, name, slug) OVERRIDING SYSTEM VALUE VALUES (?, 'Other Pharma', 'other-hub')", [OTHER]);
    await enableProducts(appDb, OTHER);
    const other = getTenantDb(appDb, OTHER);
    otherTa = Number((await other.run("INSERT INTO therapy_areas (name) VALUES ('Other TA')")).lastInsertRowid);
    const omol = Number((await other.run("INSERT INTO molecules (inn_name, therapy_area_id) VALUES ('othermab', ?)", [otherTa])).lastInsertRowid);
    const ob = Number((await other.run("INSERT INTO brands (name, status) VALUES ('Gamma', 'active')")).lastInsertRowid);
    await other.run("INSERT INTO brands (name, status) VALUES ('Dead', 'inactive')");
    const op = Number((await other.run("INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code) VALUES (?, ?, ?, 'GAMMA X', 'GX1')", [ob, otherTa, omol])).lastInsertRowid);
    await other.run("INSERT INTO skus (brand_id, code, label, product_id, is_active) VALUES (?, 'GAM-1', 'g1', ?, 1)", [ob, op]);
    await other.run("INSERT INTO skus (brand_id, code, label, product_id, is_active) VALUES (?, 'GAM-2', 'g2', ?, 1)", [ob, op]);
    await other.run("INSERT INTO skus (brand_id, code, label, product_id, is_active) VALUES (?, 'GAM-3', 'g3', ?, 0)", [ob, op]);
    await other.run("INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES ('IN', 'India', 1)");
    const role = Number((await other.run("INSERT INTO roles (name, slug, description, is_system) VALUES ('Tenant Admin', 'tenant-admin', '', 0)")).lastInsertRowid);
    otherAdmin = Number((await other.run("INSERT INTO users (email, password_hash, name, status) VALUES ('admin@other.example', 'x', 'Other Admin', 'active')")).lastInsertRowid);
    await other.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [otherAdmin, role]);

    const app = express();
    app.use(express.json());
    app.use(async (req, _res, next) => {
      const userId = Number(req.get("x-user"));
      const tenantId = Number(req.get("x-tenant") ?? TENANT_ID);
      const scoped = getTenantDb(appDb, tenantId);
      const u = userId ? await scoped.get<{ password_changed_at: string | null }>("SELECT password_changed_at FROM users WHERE id = ?", [userId]) : undefined;
      (req as any).tenantDb = scoped;
      (req as any).tenantId = tenantId;
      (req as any).session = userId ? { userId, userType: "user", tenantId, passwordChangedAt: u?.password_changed_at ?? null } : {};
      next();
    });
    app.use("/master-data", masterDataRouter);
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await resetDb(pool);
    await pool.end();
  });

  /** A tenant of its own (the audit log is append-only and survives resets, so a fresh tenant has a clean history) and its admin. */
  const tenantWithAdmin = async (tenantId: number): Promise<{ tenantId: number; admin: number; db: TenantDb }> => {
    await appDb.run("INSERT INTO tenants (id, name, slug) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?)", [tenantId, `Audit Pharma ${tenantId}`, `audit-${tenantId}`]);
    const db = getTenantDb(appDb, tenantId);
    const role = Number((await db.run("INSERT INTO roles (name, slug, description, is_system) VALUES ('Tenant Admin', 'tenant-admin', '', 0)")).lastInsertRowid);
    const admin = Number((await db.run("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', 'Audit Admin', 'active')", [`admin@audit-${tenantId}.example`])).lastInsertRowid);
    await db.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin, role]);
    return { tenantId, admin, db };
  };

  const get = async (p: string, user = fx.users.admin, tenant = TENANT_ID) => {
    const r = await fetch(`${base}${p}`, { headers: { ...(user ? { "x-user": String(user) } : {}), "x-tenant": String(tenant) } });
    const text = await r.text();
    let json: any = {};
    try { json = JSON.parse(text); } catch { /* a file */ }
    return { status: r.status, json, text, headers: r.headers, buf: Buffer.from(text, "utf8") };
  };
  const bytes = async (p: string) => {
    const r = await fetch(`${base}${p}`, { headers: { "x-user": String(fx.users.admin), "x-tenant": String(TENANT_ID) } });
    return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), headers: r.headers };
  };

  // ------------------------------------------------------------------------------------------------ access
  it("is for tenant admins only: signed-out 401, other roles 403", async () => {
    for (const p of ["/inventory", "/quality", "/quality/skus_without_product", "/tree", "/products-grid", "/products-grid/export?format=csv", "/changes"]) {
      assert.equal((await get(`/master-data${p}`, 0)).status, 401, `${p} signed out`);
      assert.equal((await get(`/master-data${p}`, fx.users.author)).status, 403, `${p} author`);
      assert.equal((await get(`/master-data${p}`, fx.users.viewer ?? fx.users.outsider)).status, 403, `${p} outsider`);
      assert.equal((await get(`/master-data${p}`, fx.users.admin)).status, 200, `${p} admin`);
    }
  });

  // ------------------------------------------------------------------------------------------------ inventory
  it("the inventory has one row per type, and its counts are the tenant's own", async () => {
    const r = await get("/master-data/inventory");
    const types = r.json.types as Array<{ key: string; label: string; total: number; active: number; inactive: number; has_status: boolean; last_changed: string | null; list_path: string }>;
    assert.deepEqual(types.map((t) => t.label), [
      "Therapy Areas", "Molecules", "Brands", "Products", "SKUs", "Countries", "Divisions", "Business Units", "Languages",
      "Methods of Delivery", "Regulatory Authorities", "Document Categories",
    ]);
    const by = Object.fromEntries(types.map((t) => [t.key, t]));
    // Independent counts straight from the tables.
    for (const t of MASTER_DATA_TYPES) {
      const total = (await appDb.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t.table} WHERE tenant_id = ?`, [TENANT_ID]))!.n;
      const active = t.hasStatus ? (await appDb.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t.table} WHERE tenant_id = ? AND ${t.activeSql}`, [TENANT_ID]))!.n : total;
      assert.deepEqual([by[t.key]!.total, by[t.key]!.active, by[t.key]!.inactive], [Number(total), Number(active), Number(total) - Number(active)], t.key);
      assert.equal(by[t.key]!.list_path, t.listPath);
      assert.equal(by[t.key]!.has_status, t.hasStatus);
    }
    assert.deepEqual([by.products!.total, by.products!.active, by.products!.inactive], [5, 4, 1]);
    assert.deepEqual([by.skus!.total, by.skus!.active, by.skus!.inactive], [5, 4, 1]);
    assert.deepEqual([by.brands!.total, by.brands!.active, by.brands!.inactive], [6, 4, 2], "Alpha, Beta, ACAROID, LONELY active; GHOST, UNDER inactive");
    assert.ok(by.therapy_areas!.last_changed && by.products!.last_changed);
    assert.equal(by.divisions!.total === 0 ? by.divisions!.last_changed : "n/a", by.divisions!.total === 0 ? null : "n/a", "an empty type has no last change");
  });

  it("is tenant-isolated: another tenant sees only its own counts and none of this tenant's", async () => {
    const r = await get("/master-data/inventory", otherAdmin, OTHER);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const by = Object.fromEntries((r.json.types as Array<any>).map((t) => [t.key, t]));
    assert.deepEqual([by.therapy_areas.total, by.molecules.total, by.products.total], [1, 1, 1]);
    assert.deepEqual([by.brands.total, by.brands.active, by.brands.inactive], [2, 1, 1]);
    assert.deepEqual([by.skus.total, by.skus.active, by.skus.inactive], [3, 2, 1]);
    assert.deepEqual([by.countries.total, by.countries.active, by.countries.inactive, by.countries.has_status], [1, 1, 0, false]);
    assert.equal(by.divisions.total, 0);
    // A tenant admin of tenant 1 does not get tenant 2's, whatever the header says about the user.
    const mine = Object.fromEntries(((await get("/master-data/inventory")).json.types as Array<any>).map((t) => [t.key, t]));
    assert.equal(mine.products.total, 5);
    assert.equal(mine.skus.total, 5);
  });

  // ------------------------------------------------------------------------------------------------ data quality
  it("counts what needs a look, with the records behind each count", async () => {
    const checks = Object.fromEntries(((await get("/master-data/quality")).json.checks as Array<any>).map((c) => [c.key, c]));
    assert.equal(checks.brands_without_products.count, 3, "Alpha, Beta and LONELY: active, no product (GHOST is inactive)");
    assert.ok(checks.brands_without_molecule.count >= 1, "the brands made here have no molecule");
    assert.equal(checks.products_without_classification.count, 0);
    assert.equal(checks.skus_without_product.count, 3, "ALP-1, ALP-2 and UND-1");
    assert.equal(checks.duplicate_product_codes.count, 0);
    assert.equal(checks.active_under_inactive.count, 5, "stale mol, Orphan Sub, UNDER X, ACA-OLD, UND-1");
    assert.ok(Object.values(checks).every((c: any) => c.label && c.description));

    const names = async (key: string) => {
      const r = (await get(`/master-data/quality/${key}`)).json as { total: number; records: Array<{ type: string; id: number; name: string; detail: string; status: string }> };
      return r;
    };
    const brands = await names("brands_without_products");
    assert.deepEqual(brands.records.map((x) => x.name).sort(), ["Alpha", "Beta", "LONELY"]);
    assert.ok(brands.records.every((x) => x.type === "brands" && x.status === "active"));
    const skus = await names("skus_without_product");
    assert.deepEqual(skus.records.map((x) => x.name).sort(), ["ALP-1", "ALP-2", "UND-1"]);
    assert.ok(skus.records.every((x) => x.type === "skus"));
    const inactive = await names("active_under_inactive");
    assert.equal(inactive.total, 5);
    assert.deepEqual(
      inactive.records.map((x) => `${x.type}:${x.name}`).sort(),
      ["molecules:stale mol", "products:UNDER X", "skus:ACA-OLD", "skus:UND-1", "therapy_areas:Orphan Sub"],
    );
    assert.match(inactive.records.find((x) => x.name === "UNDER X")!.detail, /brand UNDER is inactive/);
    assert.equal((await get("/master-data/quality/nope")).status, 404);
  });

  it("finds the cases the schema normally prevents: a product with no molecule, and a repeated code in a brand", async () => {
    await withRollback(pool, async (client, db) => {
      const t = getTenantDb(db, TENANT_ID);
      await client.query("ALTER TABLE products ALTER COLUMN molecule_id DROP NOT NULL");
      const constraints = await client.query(
        "SELECT conname FROM pg_constraint WHERE conrelid = 'products'::regclass AND contype IN ('u', 'c') AND pg_get_constraintdef(oid) ILIKE '%code%'",
      );
      for (const c of constraints.rows) await client.query(`ALTER TABLE products DROP CONSTRAINT "${c.conname}"`);
      await t.run("INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code) VALUES (?, ?, NULL, 'NO MOLECULE', 'NM1')", [id.acaroid, id.allergy]);
      await t.run("INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code) VALUES (?, ?, ?, 'DUP A', 'dup-1')", [id.lonely, id.allergy, id.allergen]);
      await t.run("INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code) VALUES (?, ?, ?, 'DUP B', ' DUP-1')", [id.lonely, id.allergy, id.allergen]);
      const checks = Object.fromEntries((await qualityChecks(t)).map((c) => [c.key, c.count]));
      assert.equal(checks.products_without_classification, 1);
      assert.equal(checks.duplicate_product_codes, 1, "one code repeats (ignoring case and spaces)");
      const none = await qualityRecords(t, "products_without_classification");
      assert.deepEqual(none.records.map((r) => [r.name, r.detail]), [["NO MOLECULE", "No molecule"]]);
      const dups = await qualityRecords(t, "duplicate_product_codes");
      assert.deepEqual(dups.records.map((r) => r.name).sort(), ["DUP A", "DUP B"]);
      assert.equal(dups.total, 1);
    });
  });

  // ------------------------------------------------------------------------------------------------ tree
  const tree = async (q = "", user = fx.users.admin, tenant = TENANT_ID) => (await get(`/master-data/tree${q}`, user, tenant)).json.nodes as Array<any>;

  it("loads the tree one level at a time, by parent", async () => {
    const roots = await tree();
    assert.deepEqual(roots.map((n) => n.name), ["Allergy", "Cardiology", "Dormant TA", "Oncology"], "top-level therapy areas only, by name");
    assert.ok(roots.every((n) => n.type === "therapy_area"));
    assert.deepEqual(roots.map((n) => [n.name, n.has_children, n.active]), [["Allergy", true, true], ["Cardiology", true, true], ["Dormant TA", true, false], ["Oncology", true, true]]);

    // A therapy area: its sub-areas, then its molecules.
    const allergy = await tree(`?parent_type=therapy_area&parent_id=${id.allergy}`);
    assert.deepEqual(allergy.map((n) => [n.type, n.name, n.detail]), [["therapy_area", "Allergy Sub", "Sub-area"], ["molecule", "allergen extract", null], ["molecule", "mite extract", null]]);
    assert.equal(allergy[0].has_children, false);
    assert.deepEqual(allergy[1].context, { therapy_area_id: id.allergy });
    const dormant = await tree(`?parent_type=therapy_area&parent_id=${id.dormantTa}`);
    assert.deepEqual(dormant.map((n) => [n.name, n.active]), [["Orphan Sub", true], ["stale mol", true]]);

    // A molecule: the brands that reach it through a product (or its own molecule).
    const allergen = await tree(`?parent_type=molecule&parent_id=${id.allergen}`);
    assert.deepEqual(allergen.map((n) => [n.type, n.name, n.active, n.has_children]), [["brand", "ACAROID", true, true], ["brand", "UNDER", false, true]]);
    assert.deepEqual(allergen[0].context, { molecule_id: id.allergen, therapy_area_id: id.allergy });
    const mite = await tree(`?parent_type=molecule&parent_id=${id.mite}`);
    assert.deepEqual(mite.map((n) => n.name), ["ACAROID"]);
    assert.notEqual(allergen[0].key, mite[0].key, "the same brand under two molecules is two nodes");
    // An older brand with a molecule of its own is under it even without a product.
    const own = await tree(`?parent_type=molecule&parent_id=${fx.molecules.alpha}`);
    assert.deepEqual(own.map((n) => [n.name, n.has_children]), [["Alpha", false]]);

    // A brand opened under a molecule: only its products of that molecule.
    const underAllergen = await tree(`?parent_type=brand&parent_id=${id.acaroid}&molecule_id=${id.allergen}`);
    assert.deepEqual(underAllergen.map((n) => [n.name, n.code, n.detail, n.active]), [
      ["ACAROID DF", "VI00374", "AB", true], ["ACAROID DF", "VI00375", "ABB", true], ["OLD ONE", "OLD1", null, false],
    ]);
    assert.deepEqual(underAllergen[0].context, { brand_id: id.acaroid, therapy_area_id: id.allergy, molecule_id: id.allergen, product_id: id.df_ab });
    assert.deepEqual((await tree(`?parent_type=brand&parent_id=${id.acaroid}&molecule_id=${id.mite}`)).map((n) => n.code), ["VI00500"]);
    assert.equal(underAllergen[0].has_children, true, "its SKU");
    assert.equal(underAllergen[1].has_children, false);

    // A product: its SKUs.
    const skus = await tree(`?parent_type=product&parent_id=${id.df_ab}`);
    assert.deepEqual(skus.map((n) => [n.type, n.code, n.detail, n.has_children]), [["sku", "ACA-OK", "System", false]]);
    assert.deepEqual(skus[0].context, { brand_id: id.acaroid, product_id: id.df_ab });
    const greyed = await tree(`?parent_type=product&parent_id=${id.old}`);
    assert.deepEqual(greyed.map((n) => [n.code, n.active]), [["ACA-OLD", true]]);
  });

  it("the tree is tenant-scoped and refuses a bad parent", async () => {
    assert.deepEqual((await tree("", otherAdmin, OTHER)).map((n) => n.name), ["Other TA"]);
    // Another tenant's admin asking for this tenant's nodes gets nothing.
    assert.deepEqual(await tree(`?parent_type=therapy_area&parent_id=${id.allergy}`, otherAdmin, OTHER), []);
    assert.deepEqual(await tree(`?parent_type=product&parent_id=${id.df_ab}`, otherAdmin, OTHER), []);
    assert.deepEqual(await tree(`?parent_type=molecule&parent_id=${id.allergen}`, otherAdmin, OTHER), []);
    assert.equal((await get("/master-data/tree?parent_type=sku&parent_id=1")).status, 400);
    assert.equal((await get("/master-data/tree?parent_type=product")).status, 400);
    assert.equal((await get("/master-data/tree?parent_type=product&parent_id=abc")).status, 400);
  });

  // ------------------------------------------------------------------------------------------------ products grid
  const HEADERS = [
    "Name", "Product Code", "Product Type", "SKU", "Active", "Parent Brand", "Parent Molecule", "Parent Therapy",
    "Start Date", "End Date", "Launch Date", "Max Sample Order Qty", "Min Sample Order Qty", "Description",
  ];

  it("the grid has the columns of the Products sheet, with search, column filters, sorting and paging", async () => {
    assert.deepEqual(PRODUCT_GRID_COLUMNS.map((c) => c.header), HEADERS, "the Products sheet's headers, in its order");
    const all = (await get("/master-data/products-grid")).json;
    assert.deepEqual(all.columns.map((c: any) => c.header), HEADERS);
    assert.equal(all.total, 5);
    assert.deepEqual(all.rows.map((r: any) => r.code), ["VI00374", "VI00375", "VI00500", "OLD1", "UX1"].sort((a, b) => {
      const name = (c: string) => ({ VI00374: "acaroid df", VI00375: "acaroid df", VI00500: "acaroid mite", OLD1: "old one", UX1: "under x" } as Record<string, string>)[c]!;
      return name(a).localeCompare(name(b)) || a.localeCompare(b);
    }), "by name, variant, code");
    const first = all.rows[0];
    assert.deepEqual([first.brand_name, first.molecule_name, first.therapy_area_name, first.sku_variant, first.start_date, first.max_sample_qty], ["ACAROID", "allergen extract", "Allergy", "AB", "2024-01-15", 10]);

    const codes = async (q: string) => ((await get(`/master-data/products-grid?${q}`)).json.rows as Array<any>).map((r) => r.code);
    assert.deepEqual(await codes("search=mite"), ["VI00500"], "search looks in every column (the molecule here)");
    assert.deepEqual(await codes("search=immunotherapy"), ["VI00374"], "and in the description");
    assert.deepEqual(await codes("f_brand=under"), ["UX1"]);
    assert.deepEqual(await codes("f_active=no"), ["OLD1"]);
    assert.deepEqual((await codes("f_active=yes")).sort(), ["UX1", "VI00374", "VI00375", "VI00500"]);
    assert.deepEqual(await codes("f_name=acaroid&f_molecule=mite"), ["VI00500"], "filters combine");
    assert.deepEqual(await codes("f_start_date=1/15/2024"), ["VI00374"], "a date filter reads the sheet's m/d/yyyy");
    assert.deepEqual(await codes("f_max_sample_qty=10"), ["VI00374"]);
    assert.deepEqual(await codes("f_therapy=allergy&sort=code&dir=desc"), ["VI00500", "VI00375", "VI00374", "UX1", "OLD1"]);
    assert.deepEqual(await codes("sort=brand&dir=asc&f_active=yes"), ["VI00374", "VI00375", "VI00500", "UX1"], "ACAROID rows, then UNDER");
    assert.deepEqual(await codes("search=%25"), ["VI00374"], "a % in a search is text (only 'DF 100%' has one), not a wildcard");
    assert.deepEqual(await codes("search=_"), [], "and so is an underscore");
    const page2 = (await get("/master-data/products-grid?page_size=2&page=2&sort=code&dir=asc")).json;
    assert.deepEqual([page2.total, page2.page, page2.page_size, page2.rows.map((r: any) => r.code)], [5, 2, 2, ["VI00374", "VI00375"]]);
    assert.equal((await get("/master-data/products-grid?sort=drop_table;--")).status, 200, "an unknown sort is ignored");
    // Tenant-scoped.
    assert.deepEqual((await get("/master-data/products-grid", otherAdmin, OTHER)).json.rows.map((r: any) => r.code), ["GX1"]);
  });

  it("exports CSV and XLSX with exactly the sheet's headers, and the export uploads again", async () => {
    const csv = (await get("/master-data/products-grid/export?format=csv")).text;
    const lines = csv.trim().split(/\r?\n/);
    assert.equal(lines[0], HEADERS.join(","));
    assert.equal(lines.length, 6, "the header and 5 products");
    assert.ok(lines.some((l) => l.startsWith("ACAROID DF,VI00374,DF 100%,AB,Yes,ACAROID,allergen extract,Allergy,1/15/2024,12/31/2030,3/1/2024,10,1,Allergen immunotherapy")));
    assert.ok(lines.some((l) => l.startsWith("OLD ONE,OLD1,,,No,ACAROID,")), "Active is Yes or No");

    const xlsxRes = await bytes("/master-data/products-grid/export?format=xlsx");
    assert.equal(xlsxRes.status, 200);
    assert.match(xlsxRes.headers.get("content-disposition") ?? "", /products\.xlsx/);
    const wb = XLSX.read(xlsxRes.buf, { type: "buffer" });
    assert.deepEqual(wb.SheetNames, ["Products"]);
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets["Products"]!, { header: 1, raw: false, defval: "" }) as string[][];
    assert.deepEqual(aoa[0], HEADERS);
    assert.equal(aoa.length, 6);

    // The filter that is on screen is the filter of the export.
    const filtered = (await get("/master-data/products-grid/export?format=csv&f_active=no")).text.trim().split(/\r?\n/);
    assert.equal(filtered.length, 2);
    assert.equal((await get("/master-data/products-grid/export?format=pdf")).status, 400);

    // Uploaded again through the existing master data upload: every row is found and nothing is wrong.
    for (const file of [Buffer.from(csv, "utf8"), xlsxRes.buf]) {
      const report = await validateCatalog(TENANT_ID, "products", ["products"], file);
      assert.equal(report.errorRows, 0, JSON.stringify(report.rows.filter((r) => r.errors.length)));
      assert.equal(report.updates, 5);
      assert.equal(report.inserts, 0);
    }
  });

  // ------------------------------------------------------------------------------------------------ recent changes
  it("lists the last 20 changes to master data from the audit log, by type, and the last import", async () => {
    const R = 880000 + Math.floor(Math.random() * 90000); // a tenant of its own: the audit log is append-only and survives resets
    const { admin: rAdmin } = await tenantWithAdmin(R);
    const at = (e: Parameters<typeof writeAudit>[1]) => writeAudit(appDb, { actorType: "user", tenantId: R, actorDisplayName: "Dr Admin", ...e });
    await at({ action: "reference.update", httpMethod: "PUT", httpPath: "/api/admin/reference/brands/12", entityId: "12", after: { name: "ACAROID", status: "active" }, result: "success" });
    await at({ action: "product.created", targetType: "product", targetId: 7, module: "reference_data", after: { name: "ACAROID DF", productCode: "VI00374" } });
    await at({ action: "reference.create", httpMethod: "POST", httpPath: "/api/admin/reference/skus", after: { label: "ACA-1" }, result: "success" });
    await at({ action: "content_types.update", httpMethod: "PUT", httpPath: "/api/admin/reference/content-types/3", entityId: "3", result: "success" }); // not master data
    await at({ action: "reference.update", httpMethod: "PUT", httpPath: "/api/admin/reference/molecules/3", entityId: "3", after: { inn_name: "x" }, result: "failed" }); // did not happen
    await at({ action: "master_data.create", httpMethod: "POST", httpPath: "/api/admin/master-data/product_catalog/import", result: "success" });
    await at({ action: "reference.delete", httpMethod: "DELETE", httpPath: "/api/admin/reference/countries/4", entityId: "4", result: "success" });
    await at({ action: "product.deactivated", targetType: "product", targetId: 7, module: "reference_data", before: { name: "ACAROID DF" }, after: { name: "ACAROID DF" } });
    await at({ action: "master_data.create", httpMethod: "POST", httpPath: "/api/admin/master-data/products/import", httpStatus: 422, result: "failed" });

    const r = (await get("/master-data/changes", rAdmin, R)).json as { rows: Array<any>; last_import: any; types: Array<any> };
    assert.deepEqual(r.rows.map((x) => [x.type, x.action]), [
      ["products", "Deactivated"], ["countries", "Deleted"], ["import", "Imported"], ["skus", "Created"], ["products", "Created"], ["brands", "Updated"],
    ], "newest first; another module's change and a failed one are left out");
    const by = (type: string) => r.rows.find((x) => x.type === type)!;
    assert.deepEqual([by("brands").label, by("brands").record_id, by("brands").actor, by("brands").type_label], ["ACAROID", 12, "Dr Admin", "Brands"]);
    assert.deepEqual([r.rows[0].label, r.rows[0].record_id], ["ACAROID DF", 7], "a delete or deactivation names the record from its before image");
    assert.equal(r.rows.find((x) => x.type === "products" && x.action === "Created")!.label, "ACAROID DF");
    assert.equal(by("countries").record_id, 4);
    assert.ok(r.rows.every((x) => x.at), "each has a time");
    // The last upload: its report is not stored, but when, who and how it ended is.
    assert.deepEqual([r.last_import.entity, r.last_import.succeeded, r.last_import.actor], ["products", false, "Dr Admin"], "the failed one is the latest");
    assert.deepEqual(r.types.map((t) => t.key).slice(-2), ["document_categories", "import"]);

    const products = (await get("/master-data/changes?type=products", rAdmin, R)).json.rows as Array<any>;
    assert.deepEqual(products.map((x) => x.action), ["Deactivated", "Created"]);
    assert.deepEqual(((await get("/master-data/changes?type=import", rAdmin, R)).json.rows as Array<any>).map((x) => x.action), ["Imported"]);
    assert.equal((await get("/master-data/changes?type=users", rAdmin, R)).status, 400);

    // Only the tenant's own changes: this tenant, which wrote none, sees none of R's.
    assert.deepEqual((await get("/master-data/changes?type=brands")).json.rows.filter((x: any) => x.label === "ACAROID" && x.record_id === 12), []);

    // At most 20.
    for (let i = 0; i < 22; i++) await at({ action: "reference.update", httpMethod: "PUT", httpPath: `/api/admin/reference/languages/${i + 1}`, entityId: String(i + 1), after: { name: `L${i}` }, result: "success" });
    const capped = (await get("/master-data/changes", rAdmin, R)).json.rows as Array<any>;
    assert.equal(capped.length, 20);
    assert.equal(capped[0].label, "L21", "newest first");
  });

  it("the inventory's last change follows an audited edit, not only the newest record", async () => {
    const T = 870000 + Math.floor(Math.random() * 90000);
    const { admin, db } = await tenantWithAdmin(T);
    await db.run("INSERT INTO brands (name, status, created_at) VALUES ('Old brand', 'active', '2020-01-01 00:00:00')");
    const brands = async () => ((await get("/master-data/inventory", admin, T)).json.types as Array<any>).find((t) => t.key === "brands").last_changed as string | null;
    assert.equal(await brands(), "2020-01-01 00:00:00", "no brand was edited: the newest record");
    await writeAudit(appDb, { actorType: "user", tenantId: T, action: "reference.update", httpMethod: "PUT", httpPath: "/api/admin/reference/brands/1", entityId: "1", after: { name: "Old brand" }, result: "success" });
    const after = await brands();
    assert.ok(after && after > "2024-01-01", `an edit moves it forward: ${after}`);
    // A failed attempt is not a change.
    const before = after;
    await writeAudit(appDb, { actorType: "user", tenantId: T, action: "reference.update", httpMethod: "PUT", httpPath: "/api/admin/reference/molecules/1", entityId: "1", result: "failed" });
    assert.equal(((await get("/master-data/inventory", admin, T)).json.types as Array<any>).find((t) => t.key === "molecules").last_changed, null);
    assert.equal(await brands(), before);
  });

  // ------------------------------------------------------------------------------------------------ product master off
  it("product master off: no Products type, no product checks, the tree goes Molecule > Brand > SKU, the catalog has no Products sheet", async () => {
    await setProductsEnabled(appDb, TENANT_ID, false);
    try {
      const inventory = (await get("/master-data/inventory")).json.types as Array<{ key: string }>;
      assert.ok(!inventory.some((t) => t.key === "products"), "no Products row");
      assert.ok(inventory.some((t) => t.key === "brands") && inventory.some((t) => t.key === "skus"));

      const checks = (await get("/master-data/quality")).json.checks as Array<{ key: string; count: number }>;
      assert.deepEqual(checks.map((c) => c.key), ["brands_without_molecule", "active_under_inactive"]);
      const noMolecule = checks.find((c) => c.key === "brands_without_molecule")!;
      assert.ok(noMolecule.count > 0, "the fixture's brands have no molecule");
      const records = (await get("/master-data/quality/brands_without_molecule")).json;
      assert.equal(records.total, noMolecule.count);
      assert.ok(records.records.every((r: any) => r.type === "brands" && r.detail === "No molecule"));
      assert.deepEqual((await get("/master-data/quality/skus_without_product")).json, { total: 0, records: [] }, "a product check shows nothing");

      // The tree: a brand under its own molecule, its SKUs under the brand.
      const brandWithSkus = await tdb.get<{ brand_id: number }>("SELECT brand_id FROM skus WHERE brand_id IS NOT NULL LIMIT 1");
      await tdb.run("UPDATE brands SET molecule_id = ? WHERE id = ?", [id.allergen, brandWithSkus!.brand_id]);
      const brands = (await get(`/master-data/tree?parent_type=molecule&parent_id=${id.allergen}`)).json.nodes as any[];
      assert.ok(brands.every((n) => n.type === "brand"));
      const brandNode = brands.find((n) => n.id === Number(brandWithSkus!.brand_id))!;
      assert.equal(brandNode.has_children, true);
      const children = (await get(`/master-data/tree?parent_type=brand&parent_id=${brandNode.id}`)).json.nodes as any[];
      assert.ok(children.length > 0 && children.every((n) => n.type === "sku" && n.context.brand_id === brandNode.id), "SKUs, not products");
      await tdb.run("UPDATE brands SET molecule_id = NULL WHERE id = ?", [brandWithSkus!.brand_id]);

      // The master data upload: the bundle has no Products sheet, and the Products entity is gone.
      const entities = (await get("/master-data/entities")).json.entities as Array<{ slug: string; note: string | null }>;
      assert.ok(!entities.some((e) => e.slug === "products"));
      assert.match(entities.find((e) => e.slug === "product_catalog")!.note ?? "", /5 sheets/);
      const wb = await bytes("/master-data/product_catalog/template?format=xlsx");
      assert.equal(wb.status, 200);
      const sheetNames = XLSX.read(wb.buf, { type: "buffer" }).SheetNames;
      assert.ok(!sheetNames.includes("Products"), sheetNames.join(","));
      assert.ok(sheetNames.includes("Brands") && sheetNames.includes("SKUs"));
      const products = await get("/master-data/products/template?format=xlsx");
      assert.equal(products.status, 404);
      assert.equal(products.json.error, "products_disabled");
    } finally {
      await setProductsEnabled(appDb, TENANT_ID, true);
    }
  });
});
