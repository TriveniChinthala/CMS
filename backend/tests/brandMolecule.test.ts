import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import * as XLSX from "xlsx";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { enableProducts } from "./helpers/productsFixture.js";
import type { Db } from "../src/db/pg/index.js";
import brandsRouter from "../src/routes/admin/reference/brands.js";
import referenceDataRouter from "../src/routes/reference-data.js";
import { createDocument } from "../src/services/document.js";
import { getBrandHierarchy, listBrandsForMolecule, RelationalReferenceValidationError } from "../src/services/relationalReferenceData.js";
import { assertClaimScope } from "../src/services/claimLibrary.js";
import { listBrands, makeMcpToolContext } from "../src/mcp/tools.js";
import { buildCatalogWorkbook, importCatalog, validateCatalog, type CatalogTxRunner } from "../src/services/masterDataCatalog.js";

// A brand is the main record of the hierarchy: its molecule (and through it the therapy area) is required on the API and
// the form. A brand stored without a molecule (older data, or made while the form did not ask for one) is tolerated by
// every reader and is given a molecule the next time it is saved.
describe("Brands: the molecule is required; a stored brand without one is tolerated", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  const OTHER_TENANT = 2;
  let otherMolecule = 0;
  let allergy = 0;
  let allergen = 0;
  let mite = 0;
  let plainOt = 0; // Brand, Therapy, Molecule, SKU (no Product field)
  let productOt = 0; // with a Product field
  let nb = 0; // a brand made now: no molecule
  let ncv = 0; // ... another one
  const p: Record<string, number> = {};

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    await enableProducts(appDb, TENANT_ID);
    plainOt = fx.objectTypeId;
    allergy = Number((await tdb.run("INSERT INTO therapy_areas (name, status) VALUES ('Allergy', 'active')")).lastInsertRowid);
    allergen = Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('allergen extract', ?, 'active')", [allergy])).lastInsertRowid);
    mite = Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('mite extract', ?, 'active')", [allergy])).lastInsertRowid);
    nb = Number((await tdb.run("INSERT INTO brands (name, status) VALUES ('NOVA', 'active')")).lastInsertRowid);
    ncv = Number((await tdb.run("INSERT INTO brands (name, status) VALUES ('NOVA TWO', 'active')")).lastInsertRowid);

    await appDb.run("INSERT INTO tenants (id, name, slug) OVERRIDING SYSTEM VALUE VALUES (?, 'Other Pharma', 'other-brands')", [OTHER_TENANT]);
    const other = getTenantDb(appDb, OTHER_TENANT);
    const ota = Number((await other.run("INSERT INTO therapy_areas (name) VALUES ('T')")).lastInsertRowid);
    otherMolecule = Number((await other.run("INSERT INTO molecules (inn_name, therapy_area_id) VALUES ('othermab', ?)", [ota])).lastInsertRowid);

    const product = async (brandId: number, name: string, code: string, molecule: number, status = "active") =>
      (p[code] = Number((await tdb.run(
        "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, status) VALUES (?, ?, ?, ?, ?, ?)",
        [brandId, allergy, molecule, name, code, status],
      )).lastInsertRowid));
    await product(nb, "NOVA DF", "NV001", allergen);
    await product(nb, "NOVA TAB", "NV002", mite);
    await product(ncv, "NOVA TWO DF", "NV101", allergen, "inactive");
    // An older brand (own molecule alphacillin) that also has a product of that molecule: listed once.
    await product(fx.brands.alpha, "ALPHA DF", "AL001", fx.molecules.alpha);
    // The older brand's own product of another molecule.
    await product(fx.brands.alpha, "ALPHA MITE", "AL002", mite);
    // An inactive brand with an active product of the molecule: never listed.
    const dormant = Number((await tdb.run("INSERT INTO brands (name, status) VALUES ('DORMANT', 'inactive')")).lastInsertRowid);
    await product(dormant, "DORMANT DF", "DM001", allergen);

    const field = async (ot: number, slug: string, name: string, type: string, order: number) =>
      tdb.run(
        "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, ?, ?, ?, 0, ?, '{}')",
        [ot, name, slug, type, order],
      );
    await field(plainOt, "brand", "Brand", "brand_picker", 1);
    await field(plainOt, "therapy-area", "Therapy Area", "therapy_area_picker", 2);
    await field(plainOt, "molecule", "Molecule", "molecule_picker", 3);
    productOt = Number((await tdb.run("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo with product', 'promo-product', 'PWP')")).lastInsertRowid);
    const lc = Number((await tdb.run("INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'L', 'l-product', 1, 1)", [productOt])).lastInsertRowid);
    await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft-product', 0)", [lc]);
    await field(productOt, "brand", "Brand", "brand_picker", 1);
    await field(productOt, "product", "Product", "product_picker", 2);
    await field(productOt, "therapy-area", "Therapy Area", "therapy_area_picker", 3);
    await field(productOt, "molecule", "Molecule", "molecule_picker", 4);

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
    app.use("/brands", brandsRouter);
    app.use("/reference-data", referenceDataRouter);
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await resetDb(pool);
    await pool.end();
  });

  const call = async (method: string, p2: string, user: number, body?: unknown) => {
    const r = await fetch(`${base}${p2}`, {
      method,
      headers: { "x-user": String(user), "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const admin = () => fx.users.admin;
  const moleculeOf = async (id: number) => (await appDb.get<{ molecule_id: number | null }>("SELECT molecule_id FROM brands WHERE id = ?", [id]))!.molecule_id;

  // ------------------------------------------------------------------------------------------------ Brand API
  it("creates a brand only with a valid molecule of this tenant, and stores it with its name", async () => {
    const r = await call("POST", "/brands", admin(), { name: "Fresh", molecule_id: fx.molecules.beta, status: "active", launch_year: 2026, registered_countries: ["IND"] });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual([r.json.name, r.json.status, r.json.launch_year, r.json.registered_countries], ["Fresh", "active", 2026, ["IND"]]);
    assert.deepEqual([r.json.molecule_id, r.json.molecule_name], [fx.molecules.beta, "betazolam"]);
    assert.equal(await moleculeOf(r.json.id), fx.molecules.beta);
    assert.equal((await call("POST", "/brands", admin(), { status: "active", molecule_id: fx.molecules.beta })).status, 400, "the name is required");
    for (const bad of [undefined, null, "", 999999, "abc", otherMolecule] as const) {
      const bad1 = await call("POST", "/brands", admin(), { name: "No molecule", ...(bad === undefined ? {} : { molecule_id: bad }) });
      assert.equal(bad1.status, 400, `${String(bad)} is refused (another tenant's molecule is unknown here)`);
      assert.match(bad1.json.error, /molecule_id is required/);
    }
    const list = (await call("GET", "/brands", fx.users.author)).json as any[];
    assert.ok(!list.some((b) => b.name === "No molecule"), "nothing was stored");
  });

  it("updates a brand only with a valid molecule; a valid one replaces the stored one", async () => {
    const alpha = fx.brands.alpha;
    const before = await moleculeOf(alpha);
    assert.equal(before, fx.molecules.alpha);
    for (const bad of [undefined, null, "", 999999, "abc", otherMolecule] as const) {
      const r = await call("PUT", `/brands/${alpha}`, admin(), { name: "Alpha", status: "active", launch_year: 2020, ...(bad === undefined ? {} : { molecule_id: bad }) });
      assert.equal(r.status, 400, `${String(bad)} is refused`);
      assert.equal(await moleculeOf(alpha), before, "and nothing changed");
    }
    const swapped = await call("PUT", `/brands/${alpha}`, admin(), { name: "Alpha", status: "active", launch_year: 2020, molecule_id: fx.molecules.beta });
    assert.equal(swapped.status, 200, JSON.stringify(swapped.json));
    assert.deepEqual([swapped.json.launch_year, swapped.json.molecule_id, swapped.json.molecule_name], [2020, fx.molecules.beta, "betazolam"]);
    await call("PUT", `/brands/${alpha}`, admin(), { name: "Alpha", status: "active", molecule_id: before });
    assert.equal(await moleculeOf(alpha), before, "restored");
  });

  it("a brand stored without a molecule is listed as it is, and is given one when it is saved", async () => {
    const list = (await call("GET", "/brands", fx.users.author)).json as any[];
    assert.deepEqual([list.find((b) => b.id === nb).molecule_id, list.find((b) => b.id === nb).molecule_name], [null, null]);
    assert.equal(list.find((b) => b.id === fx.brands.alpha).molecule_id, fx.molecules.alpha);
    assert.equal((await call("PUT", `/brands/${nb}`, admin(), { name: "NOVA", status: "active", launch_year: 2024 })).status, 400, "saving it needs a molecule");
    assert.equal(await moleculeOf(nb), null);
    const given = await call("PUT", `/brands/${ncv}`, admin(), { name: "NOVA TWO", status: "active", molecule_id: mite });
    assert.equal(given.status, 200);
    assert.equal(given.json.molecule_id, mite);
    await appDb.run("UPDATE brands SET molecule_id = NULL WHERE id = ?", [ncv]);
  });

  it("only a tenant admin writes a brand; the list stays open to signed-in users", async () => {
    assert.equal((await call("POST", "/brands", fx.users.author, { name: "Nope", molecule_id: mite })).status, 403);
    assert.equal((await call("PUT", `/brands/${nb}`, fx.users.author, { name: "Nope", molecule_id: mite })).status, 403);
    assert.equal((await call("GET", "/brands", fx.users.author)).status, 200);
  });

  it("the Brand screen asks for Therapy Area and Molecule (required) and lists the molecule", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // The dialog is shared by the screen and the Master Data hub; the screen holds the list.
    const dialog = fs.readFileSync(path.resolve(here, "../../frontend/src/components/master-data/brand-dialog.tsx"), "utf8");
    const screen = fs.readFileSync(path.resolve(here, "../../frontend/src/pages/admin/reference/brands.tsx"), "utf8");
    for (const name of ["name", "therapy_area_id", "molecule_id", "status", "launch_year", "registered_countries"]) {
      assert.match(dialog, new RegExp(`name="${name}"`), `${name} field`);
    }
    assert.match(dialog, /therapy_area_id: z\.string\(\)\.min\(1, "Therapy Area is required"\)/);
    assert.match(dialog, /molecule_id: z\.string\(\)\.min\(1, "Molecule is required"\)/);
    assert.match(dialog, /molecule_id: Number\(data\.molecule_id\)/, "the molecule is sent");
    assert.match(dialog, /select-brand-therapy-area/);
    assert.match(dialog, /select-brand-molecule/);
    assert.match(screen, /columnKey="molecule_name"/, "the Molecule column");
  });

  // ------------------------------------------------------------------------------------------------ hierarchy
  it("the brand hierarchy of a brand without a molecule is empty and not an error; an older brand still fills", async () => {
    const none = await getBrandHierarchy(tdb, nb);
    assert.deepEqual(none, {
      brand_id: nb, brand_name: "NOVA", has_molecule: false, molecule_id: null, molecule_name: null, therapy_area_id: null, therapy_area_name: null,
    });
    const old = await getBrandHierarchy(tdb, fx.brands.alpha);
    assert.deepEqual([old!.has_molecule, old!.molecule_id, old!.therapy_area_id], [true, fx.molecules.alpha, fx.therapyAreas.cardio]);
    // An older brand whose stored molecule was deactivated: it still HAS one, which is no longer active.
    await tdb.run("UPDATE molecules SET status = 'inactive' WHERE id = ?", [fx.molecules.beta]);
    try {
      const stale = await getBrandHierarchy(tdb, fx.brands.beta);
      assert.deepEqual([stale!.has_molecule, stale!.molecule_id, stale!.therapy_area_id], [true, null, null]);
    } finally {
      await tdb.run("UPDATE molecules SET status = 'active' WHERE id = ?", [fx.molecules.beta]);
    }
    const route = await call("GET", `/reference-data/brands/${nb}/hierarchy`, fx.users.author);
    assert.equal(route.status, 200);
    assert.deepEqual([route.json.has_molecule, route.json.molecule_id], [false, null]);
  });

  // ------------------------------------------------------------------------------------------------ documents
  const create = (ot: number, data: Record<string, unknown>) =>
    createDocument(appDb, TENANT_ID, fx.users.author, { objectTypeId: ot, title: "Doc", document_type_id: null, data });
  const rejects = (fn: () => Promise<unknown>, re: RegExp) =>
    assert.rejects(fn, (err: unknown) => err instanceof RelationalReferenceValidationError && re.test(err.message));
  const brandOf = async (docId: number) => (await appDb.get<Record<string, number | null>>("SELECT brand_id, molecule_id, therapy_area_id, product_id FROM documents WHERE id = ?", [docId]))!;

  it("a document of a brand without a molecule, without a product: therapy area and molecule are the user's, the brand's rule does not fire", async () => {
    const d = await create(plainOt, { brand: nb, "therapy-area": allergy, molecule: allergen });
    assert.deepEqual(await brandOf(d.documentId), { brand_id: nb, molecule_id: allergen, therapy_area_id: allergy, product_id: null });
    // Any molecule of the chosen therapy area; another molecule than the first is fine too.
    await create(plainOt, { brand: nb, "therapy-area": allergy, molecule: mite });
    // Nothing chosen at all is fine (the fields are optional here).
    await create(plainOt, { brand: nb });
    await create(plainOt, { brand: nb, molecule: allergen });
    // The molecule must still belong to the chosen therapy area.
    await rejects(() => create(plainOt, { brand: nb, "therapy-area": fx.therapyAreas.cardio, molecule: allergen }), /Molecule does not belong to the selected Therapy Area/);
    // An older brand is held to its own molecule, as before.
    await rejects(() => create(plainOt, { brand: fx.brands.alpha, "therapy-area": allergy, molecule: allergen }), /Brand does not belong to the selected Molecule/);
    const ok = await create(plainOt, { brand: fx.brands.alpha, "therapy-area": fx.therapyAreas.cardio, molecule: fx.molecules.alpha });
    assert.equal((await brandOf(ok.documentId)).molecule_id, fx.molecules.alpha);
  });

  it("a document of a brand without a molecule, with a product: checked against the product, not the brand", async () => {
    const ok = await create(productOt, { brand: nb, product: p.NV001, "therapy-area": allergy, molecule: allergen });
    assert.deepEqual(await brandOf(ok.documentId), { brand_id: nb, molecule_id: allergen, therapy_area_id: allergy, product_id: p.NV001 });
    const other = await create(productOt, { brand: nb, product: p.NV002, "therapy-area": allergy, molecule: mite });
    assert.equal((await brandOf(other.documentId)).product_id, p.NV002, "one brand, products of different molecules");
    await rejects(() => create(productOt, { brand: nb, product: p.NV001, "therapy-area": allergy, molecule: mite }), /not the molecule of product NOVA DF/);
    // No product chosen on a content type that has the field: still no brand check for a brand without a molecule.
    const noProduct = await create(productOt, { brand: nb, "therapy-area": allergy, molecule: mite });
    assert.equal((await brandOf(noProduct.documentId)).product_id, null);
    // An older brand with a product of another molecule: the product rules (unchanged).
    const old = await create(productOt, { brand: fx.brands.alpha, product: p.AL002, "therapy-area": allergy, molecule: mite });
    assert.equal((await brandOf(old.documentId)).product_id, p.AL002);
    await rejects(() => create(productOt, { brand: fx.brands.alpha, "therapy-area": allergy, molecule: mite }), /Brand does not belong to the selected Molecule/);
  });

  // ------------------------------------------------------------------------------------------------ brands of a molecule
  it("listBrandsForMolecule: the brands whose own molecule it is plus brands with an active product of it, once each", async () => {
    const names = async (m: number) => (await listBrandsForMolecule(tdb, m)).map((b) => b.name);
    // allergen: NOVA (active NV001); NOVA TWO has only an inactive product; DORMANT is an inactive brand.
    assert.deepEqual(await names(allergen), ["NOVA"]);
    assert.deepEqual(await names(mite), ["Alpha", "NOVA"], "an older brand through its product of another molecule, and a brand without a molecule");
    // The older brand matches both ways (own molecule and product AL001): one row.
    const own = await listBrandsForMolecule(tdb, fx.molecules.alpha);
    assert.deepEqual(own.map((b) => b.name), ["Alpha"]);
    assert.equal(own.length, 1);
    // Beta and the brand an earlier test made with Beta's molecule: unchanged for a molecule no product uses.
    assert.deepEqual(await names(fx.molecules.beta), ["Beta", "Fresh"]);
    const route = await call("GET", `/reference-data/molecules/${mite}/brands`, fx.users.author);
    assert.deepEqual((route.json as Array<{ name: string }>).map((b) => b.name), ["Alpha", "NOVA"]);
    // Another tenant's data never shows: its molecule has no brand here.
    assert.deepEqual(await listBrandsForMolecule(tdb, otherMolecule), []);
  });

  it("the MCP brand list tolerates a brand without a molecule and finds it by therapy area through its products", async () => {
    const ctx = makeMcpToolContext(appDb, TENANT_ID);
    const all = (await listBrands(ctx)).brands as Array<{ name: string; molecule_name: string | null; therapy_area_name: string | null }>;
    const nova = all.find((b) => b.name === "NOVA")!;
    assert.deepEqual([nova.molecule_name, nova.therapy_area_name], [null, null]);
    assert.equal(all.find((b) => b.name === "Alpha")!.molecule_name, "alphacillin");
    const allergyBrands = ((await listBrands(ctx, { therapyAreaId: allergy })).brands as Array<{ name: string }>).map((b) => b.name);
    assert.ok(allergyBrands.includes("NOVA"), "through its active products");
    assert.ok(allergyBrands.includes("Alpha"), "an older brand through its product of that therapy area");
    assert.ok(!allergyBrands.includes("NOVA TWO"), "only an inactive product");
    const cardio = ((await listBrands(ctx, { therapyAreaId: fx.therapyAreas.cardio })).brands as Array<{ name: string }>).map((b) => b.name);
    assert.ok(cardio.includes("Alpha"), "through its own molecule, as before");
    assert.ok(!cardio.includes("NOVA"));
  });

  // ------------------------------------------------------------------------------------------------ claims
  it("a claim's molecule is not held to a brand that has none; an older brand is still held to its molecule", async () => {
    await assertClaimScope(tdb, { brandId: nb, moleculeId: allergen, indicationId: null });
    await assertClaimScope(tdb, { brandId: nb, moleculeId: mite, indicationId: null });
    await assertClaimScope(tdb, { brandId: nb, moleculeId: null, indicationId: null });
    await assertClaimScope(tdb, { brandId: fx.brands.alpha, moleculeId: fx.molecules.alpha, indicationId: null });
    await assert.rejects(
      () => assertClaimScope(tdb, { brandId: fx.brands.alpha, moleculeId: allergen, indicationId: null }),
      /does not belong to the selected Molecule/,
    );
  });
});

// ---------------------------------------------------------------------------------------------------- master data
describe("Brands sheet: Molecule is required for a new brand", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end().catch(() => undefined); });

  const bindDb = (db: Db): CatalogTxRunner => async (fn) => fn(db);
  const dryRun = (db: Db): CatalogTxRunner => async (fn) => {
    await db.exec("SAVEPOINT brand_test");
    try { return await fn(db); } finally { await db.exec("ROLLBACK TO SAVEPOINT brand_test"); }
  };
  const HEADERS = ["Brand Name", "Therapy Area", "Molecule", "Registered Countries", "Launch Year", "Status"];
  const workbook = (rows: Array<Array<string | number>>): Buffer => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ...rows]), "Brands");
    return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  };
  async function seed(db: Db) {
    const id = async (sql: string, params: unknown[]) => Number((await db.get<{ id: number }>(`${sql} RETURNING id`, params))!.id);
    const rid = Math.random().toString(36).slice(2, 8);
    const tenantId = await id("INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')", [`Brands ${rid}`, `brands-${rid}`]);
    const ta = await id("INSERT INTO therapy_areas (tenant_id, name) VALUES (?, 'Allergy')", [tenantId]);
    const other = await id("INSERT INTO therapy_areas (tenant_id, name) VALUES (?, 'Cardiology')", [tenantId]);
    const mol = await id("INSERT INTO molecules (tenant_id, inn_name, therapy_area_id, status) VALUES (?, 'allergen extract', ?, 'active')", [tenantId, ta]);
    const old = await id("INSERT INTO brands (tenant_id, name, status, molecule_id) VALUES (?, 'OLDBRAND', 'active', ?)", [tenantId, mol]);
    return { tenantId, ta, other, mol, old };
  }
  const brands = (db: Db, tenantId: number) =>
    db.all<{ name: string; molecule_id: number | null; status: string }>("SELECT name, molecule_id, status FROM brands WHERE tenant_id = ? ORDER BY name", [tenantId]);

  it("refuses a new brand without a Molecule (a Therapy Area alone is not enough), and creates one with it", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      const bad = await validateCatalog(s.tenantId, "brands", ["brands"], workbook([["NEWBRAND", "", "", "", "", ""], ["WITHTA", "Allergy", "", "", 2026, "active"]]), dryRun(db));
      assert.equal(bad.errorRows, 2, JSON.stringify(bad.rows));
      for (const row of bad.rows) assert.match(row.errors.join(" "), /"Molecule" is required to create a brand/);
      const buf = workbook([["NEWBRAND", "", "allergen extract", "", "", ""], ["WITHTA", "Allergy", "allergen extract", "", 2026, "active"]]);
      const report = await validateCatalog(s.tenantId, "brands", ["brands"], buf, dryRun(db));
      assert.equal(report.errorRows, 0, JSON.stringify(report.rows));
      assert.equal(report.inserts, 2);
      const result = await importCatalog(s.tenantId, "brands", ["brands"], buf, bindDb(db));
      assert.ok(!("report" in result), JSON.stringify(result));
      const rows = await brands(db, s.tenantId);
      assert.deepEqual(rows.filter((r) => r.name !== "OLDBRAND").map((r) => [r.name, r.molecule_id, r.status]), [["NEWBRAND", s.mol, "active"], ["WITHTA", s.mol, "active"]]);
    });
  });

  it("an older brand keeps its molecule on a blank cell, and a download re-uploads unchanged", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      await importCatalog(s.tenantId, "brands", ["brands"], workbook([["NEWBRAND", "", "allergen extract", "", "", ""]]), bindDb(db));
      const blank = await importCatalog(s.tenantId, "brands", ["brands"], workbook([["OLDBRAND", "", "", "", 2019, "active"]]), bindDb(db));
      assert.ok(!("report" in blank), JSON.stringify(blank));
      assert.equal((await brands(db, s.tenantId)).find((r) => r.name === "OLDBRAND")!.molecule_id, s.mol);

      const exported = await buildCatalogWorkbook(db, s.tenantId, ["brands"], { includeData: true });
      const report = await validateCatalog(s.tenantId, "brands", ["brands"], exported, dryRun(db));
      assert.equal(report.errorRows, 0, JSON.stringify(report.rows));
      assert.equal(report.updates, 2);
      assert.equal(report.inserts, 0);
      // A stated Therapy Area still has to agree with a molecule the brand has.
      const bad = await validateCatalog(s.tenantId, "brands", ["brands"], workbook([["OLDBRAND", "Cardiology", "", "", "", ""]]), dryRun(db));
      assert.equal(bad.errorRows, 1);
      assert.match(bad.rows[0]!.errors.join(" "), /belongs to "Allergy", not "Cardiology"/);
    });
  });
});
