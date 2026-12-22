import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { enableProducts, setProductsEnabled } from "./helpers/productsFixture.js";
import { createDocument, getUserRoleIds, updateDocumentData } from "../src/services/document.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import { listDocumentPage } from "../src/services/documentSearch.js";
import { resolveMetadataCells } from "../src/services/documentBulkUpload.js";
import { resolvePickerOptions } from "../src/services/fieldPickerOptions.js";
import { deleteProduct, ProductError } from "../src/services/products.js";
import { RelationalReferenceValidationError } from "../src/services/relationalReferenceData.js";
import { RequiredFieldsMissingError } from "../src/services/requiredFields.js";

// Document creation with and without the "Product Picker" field. A content type without the field behaves exactly as
// before (Brand, Therapy, Molecule, SKU; the brand's molecule rule); its product is derived from the primary SKU. With the
// field the product row is chosen and is the source of the molecule and therapy area.
describe("Documents: the Product field", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let plainOt = 0; // no Product field
  let productOt = 0; // with a Product field
  let allergy = 0;
  let allergen = 0;
  let mite = 0;
  let acaroid = 0;
  const p: Record<string, number> = {}; // product code -> id
  const s: Record<string, number> = {}; // sku key -> id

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
    acaroid = Number((await tdb.run("INSERT INTO brands (name, status, molecule_id) VALUES ('ACAROID', 'active', ?)", [allergen])).lastInsertRowid);
    const product = async (name: string, code: string, variant: string | null, molecule: number) =>
      (p[code] = Number((await tdb.run(
        "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, sku_variant) VALUES (?, ?, ?, ?, ?, ?)",
        [acaroid, allergy, molecule, name, code, variant],
      )).lastInsertRowid));
    await product("ACAROID DF", "VI00374", "AB", allergen);
    await product("ACAROID DF", "VI00375", "ABB", allergen);
    await product("ACAROID MITE", "VI00500", null, mite);
    const tpl = Number((await tdb.run("INSERT INTO sku_code_templates (name, template_string) VALUES ('T', '{PRODUCT_CODE}-{SKU}')")).lastInsertRowid);
    const sku = async (key: string, code: string, brandId: number, productId: number | null, custom = false) =>
      (s[key] = Number((await tdb.run(
        custom
          ? "INSERT INTO skus (brand_id, code, label, product_id, code_mode, sku_template_id, template_snapshot) VALUES (?, ?, ?, ?, 'custom', ?, '{PRODUCT_CODE}-{SKU}')"
          : "INSERT INTO skus (brand_id, code, label, product_id) VALUES (?, ?, ?, ?)",
        custom ? [brandId, code, code, productId, tpl] : [brandId, code, code, productId],
      )).lastInsertRowid));
    await sku("ab", "VI00374-AB", acaroid, p.VI00374!, true);
    await sku("abb", "ACA-1-10T", acaroid, p.VI00375!);
    await sku("old", "ACA-2-10T", acaroid, null);
    await sku("mite", "ACA-3-10T", acaroid, p.VI00500!);
    await sku("alpha", "ALP-1-10T", fx.brands.alpha, null);

    // The fixture's content type: Brand, Therapy, Molecule, SKU — no Product field.
    const field = async (ot: number, slug: string, name: string, type: string, order: number) =>
      tdb.run(
        "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, ?, ?, ?, 0, ?, '{}')",
        [ot, name, slug, type, order],
      );
    await field(plainOt, "brand", "Brand", "brand_picker", 1);
    await field(plainOt, "therapy-area", "Therapy Area", "therapy_area_picker", 2);
    await field(plainOt, "molecule", "Molecule", "molecule_picker", 3);
    await field(plainOt, "sku", "SKU", "sku_picker", 4);

    // A second content type with the Product field an administrator added.
    productOt = Number((await tdb.run("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo with product', 'promo-product', 'PWP')")).lastInsertRowid);
    const lc = Number((await tdb.run("INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'L', 'l-product', 1, 1)", [productOt])).lastInsertRowid);
    await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft-product', 0)", [lc]);
    await field(productOt, "brand", "Brand", "brand_picker", 1);
    await field(productOt, "product", "Product", "product_picker", 2);
    await field(productOt, "therapy-area", "Therapy Area", "therapy_area_picker", 3);
    await field(productOt, "molecule", "Molecule", "molecule_picker", 4);
    await field(productOt, "sku", "SKU", "sku_picker", 5);
    base = { brand: acaroid, "therapy-area": allergy, molecule: allergen };
  });
  after(async () => {
    await resetDb(pool);
    await pool.end();
  });

  const create = (ot: number, data: Record<string, unknown>, title = "Doc") =>
    createDocument(appDb, TENANT_ID, fx.users.author, { objectTypeId: ot, title, document_type_id: null, data });
  const productOf = async (docId: number) =>
    (await tdb.get<{ product_id: number | null }>("SELECT product_id FROM documents WHERE id = ?", [docId]))!.product_id;
  const rejects = async (fn: () => Promise<unknown>, re: RegExp) =>
    assert.rejects(fn, (err: unknown) => err instanceof RelationalReferenceValidationError && re.test(err.message));
  // Read after before() has filled the ids.
  let base: Record<string, unknown> = {};

  it("without the Product field: creates and validates exactly as before, and derives the product from the primary SKU", async () => {
    const withLinkedSku = await create(plainOt, { ...base, sku: [s.ab, s.old] });
    assert.equal(await productOf(withLinkedSku.documentId), p.VI00374);
    const data = await tdb.get<{ data_json: string }>("SELECT data_json FROM document_versions WHERE id = ?", [withLinkedSku.versionId]);
    assert.deepEqual(Object.keys(JSON.parse(data!.data_json)).sort(), ["brand", "molecule", "sku", "therapy-area"], "nothing is added to the data");
    const withOldSku = await create(plainOt, { ...base, sku: [s.old] });
    assert.equal(await productOf(withOldSku.documentId), null);
    const noSku = await create(plainOt, { ...base });
    assert.equal(await productOf(noSku.documentId), null);

    // The brand's molecule rule still applies.
    await rejects(() => create(plainOt, { ...base, molecule: mite }), /does not belong to the selected Molecule/);
    // A SKU of another brand is still refused, whatever its product.
    await rejects(() => create(plainOt, { ...base, sku: [s.alpha] }), /does not belong to the selected Brand/);
    // A SKU of another product name is fine here: there is no product to compare with.
    const mixed = await create(plainOt, { ...base, sku: [s.mite] });
    assert.equal(await productOf(mixed.documentId), p.VI00500);

    // Editing follows the SKU.
    await updateDocumentData(appDb, TENANT_ID, fx.users.author, withOldSku.documentId, { ...base, sku: [s.abb] }, "SKU changed");
    assert.equal(await productOf(withOldSku.documentId), p.VI00375);
    await updateDocumentData(appDb, TENANT_ID, fx.users.author, withOldSku.documentId, { ...base, sku: [] }, "SKU removed");
    assert.equal(await productOf(withOldSku.documentId), null);
    await rejects(
      () => updateDocumentData(appDb, TENANT_ID, fx.users.author, withOldSku.documentId, { ...base, molecule: mite }, "x"),
      /does not belong to the selected Molecule/,
    );
  });

  it("with the Product field: the product row is stored, and its molecule replaces the brand's molecule rule", async () => {
    const doc = await create(productOt, { brand: acaroid, product: p.VI00500, "therapy-area": allergy, molecule: mite, sku: [s.mite, s.old] });
    assert.equal(await productOf(doc.documentId), p.VI00500, "ACAROID has products of another molecule than the brand's");
    const df = await create(productOt, { brand: acaroid, product: p.VI00375, "therapy-area": allergy, molecule: allergen, sku: [s.ab, s.abb] });
    assert.equal(await productOf(df.documentId), p.VI00375);
    // No product chosen (the field is optional): the brand's rule applies as before.
    const none = await create(productOt, { ...base, sku: [s.old] });
    assert.equal(await productOf(none.documentId), null, "a chosen-nothing product field is not filled from the SKU");
    await rejects(() => create(productOt, { ...base, molecule: mite }), /does not belong to the selected Molecule/);
  });

  it("with the Product field: refuses a product of another brand, an inactive one, and a molecule or therapy area that is not the product's", async () => {
    await rejects(
      () => create(productOt, { brand: fx.brands.alpha, product: p.VI00374, "therapy-area": allergy, molecule: allergen }),
      /does not belong to the selected Brand/,
    );
    await rejects(() => create(productOt, { product: p.VI00374, "therapy-area": allergy, molecule: allergen }), /Select the Brand/);
    await rejects(() => create(productOt, { ...base, product: p.VI00500 }), /not the molecule of product ACAROID MITE/);
    await rejects(
      () => create(productOt, { ...base, product: p.VI00374, "therapy-area": fx.therapyAreas.cardio, molecule: allergen }),
      /does not belong to the selected Therapy Area|not the therapy area/,
    );
    await rejects(() => create(productOt, { ...base, product: 999999 }), /valid Product/);
    // A product of another tenant does not exist here.
    await appDb.run("INSERT INTO tenants (id, name, slug) OVERRIDING SYSTEM VALUE VALUES (2, 'Other', 'other-docs') ON CONFLICT DO NOTHING");
    const other = getTenantDb(appDb, 2);
    const ota = Number((await other.run("INSERT INTO therapy_areas (name) VALUES ('T')")).lastInsertRowid);
    const omol = Number((await other.run("INSERT INTO molecules (inn_name, therapy_area_id) VALUES ('m', ?)", [ota])).lastInsertRowid);
    const ob = Number((await other.run("INSERT INTO brands (name, molecule_id) VALUES ('G', ?)", [omol])).lastInsertRowid);
    const foreign = Number((await other.run("INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code) VALUES (?, ?, ?, 'G', 'G1')", [ob, ota, omol])).lastInsertRowid);
    await rejects(() => create(productOt, { ...base, product: foreign }), /valid Product/);

    // Inactive: refused for a new document, kept on a document that already holds it.
    const held = await create(productOt, { ...base, product: p.VI00374 });
    await tdb.run("UPDATE products SET status = 'inactive' WHERE id = ?", [p.VI00374]);
    try {
      await rejects(() => create(productOt, { ...base, product: p.VI00374 }), /inactive/);
      await updateDocumentData(appDb, TENANT_ID, fx.users.author, held.documentId, { ...base, product: p.VI00374 }, "kept");
      assert.equal(await productOf(held.documentId), p.VI00374);
    } finally {
      await tdb.run("UPDATE products SET status = 'active' WHERE id = ?", [p.VI00374]);
    }
  });

  it("with the Product field: SKUs belong to the product name (any variant) or to no product", async () => {
    await rejects(() => create(productOt, { ...base, product: p.VI00374, sku: [s.mite] }), /SKU ACA-3-10T does not belong to product ACAROID DF/);
    await rejects(() => create(productOt, { ...base, product: p.VI00374, sku: [s.alpha] }), /does not belong to the selected Brand/);
    const ok = await create(productOt, { ...base, product: p.VI00374, sku: [s.abb, s.ab, s.old] });
    assert.equal(await productOf(ok.documentId), p.VI00374, "the chosen row, not the primary SKU's");
  });

  it("an older document without a product gets one by editing", async () => {
    const old = await create(productOt, { ...base });
    assert.equal(await productOf(old.documentId), null);
    await updateDocumentData(appDb, TENANT_ID, fx.users.author, old.documentId, { ...base, product: p.VI00375 }, "product set");
    assert.equal(await productOf(old.documentId), p.VI00375);
  });

  it("a product a document holds cannot be deleted", async () => {
    await assert.rejects(() => deleteProduct(tdb, p.VI00500!), (e: unknown) => e instanceof ProductError && e.status === 409 && /document/.test(e.message));
  });

  it("bulk upload: an optional Product column is a product code within the row's brand", async () => {
    const ok = await resolveMetadataCells(tdb, productOt, "Promo with product", { brand: "ACAROID", product: "vi00375" });
    assert.deepEqual(ok, { ok: true, data: { brand: acaroid, product: p.VI00375 } });
    const unknown = await resolveMetadataCells(tdb, productOt, "Promo with product", { brand: "ACAROID", product: "NOPE" });
    assert.equal(unknown.ok, false);
    assert.match((unknown as { reason: string }).reason, /"NOPE" is not the code of an active Product of this brand — valid values: "VI00374"/);
    const noBrand = await resolveMetadataCells(tdb, productOt, "Promo with product", { product: "VI00375" });
    assert.match((noBrand as { reason: string }).reason, /fill the brand column too/);
    const wrongBrand = await resolveMetadataCells(tdb, productOt, "Promo with product", { brand: "Alpha", product: "VI00375" });
    assert.equal(wrongBrand.ok, false);
    const plain = await resolveMetadataCells(tdb, plainOt, "Promo Material", { product: "VI00375" });
    assert.match((plain as { reason: string }).reason, /has no product field/);
  });

  it("the picker options carry what the form needs", async () => {
    const products = (await resolvePickerOptions(tdb, "product_picker", {}))!;
    const row = products.find((o) => o.value === p.VI00374)!;
    assert.equal(row.label, "ACAROID DF - AB (VI00374)");
    assert.deepEqual(
      [row.extra?.brand_id, row.extra?.name, row.extra?.code, row.extra?.sku_variant, row.extra?.molecule_id, row.extra?.therapy_area_id],
      [acaroid, "ACAROID DF", "VI00374", "AB", allergen, allergy],
    );
    const skus = (await resolvePickerOptions(tdb, "sku_picker", {}))!;
    const custom = skus.find((o) => o.value === s.ab)!;
    assert.deepEqual([custom.extra?.code_mode, custom.extra?.product_name, custom.extra?.product_code], ["custom", "ACAROID DF", "VI00374"]);
    assert.equal(skus.find((o) => o.value === s.old)!.extra?.product_id, null);
  });

  it("the document list filters, searches and sorts by product", async () => {
    const vis = await resolveVisibility(tdb, fx.users.admin, await getUserRoleIds(tdb, fx.users.admin));
    const titled = await create(productOt, { ...base, product: p.VI00374 }, "Filter target");
    const ids = async (f: Record<string, unknown>) => (await listDocumentPage(appDb, TENANT_ID, vis, { pageSize: 200, ...f })).rows.map((r) => r.id);
    const byName = await ids({ productNames: ["ACAROID DF"] });
    assert.ok(byName.includes(titled.documentId));
    const holding = await tdb.all<{ id: number }>(
      "SELECT id FROM documents WHERE product_id IN (?, ?)",
      [p.VI00374, p.VI00375],
    );
    assert.deepEqual([...byName].sort((a, b) => a - b), holding.map((h) => Number(h.id)).sort((a, b) => a - b), "every variant of the name");
    assert.ok(!(await ids({ productNames: ["ACAROID MITE"] })).includes(titled.documentId));
    assert.ok((await ids({ q: "VI00374" })).includes(titled.documentId), "search by product code");
    const sorted = await listDocumentPage(appDb, TENANT_ID, vis, { pageSize: 200, sort: "product_name", dir: "asc" });
    assert.ok(sorted.rows.length > 0);
  });

  // ------------------------------------------------------------------------------------------------ product master off
  it("product master off: the Product field is ignored, nothing is derived from the SKU, the brand's molecule rule is back", async () => {
    await setProductsEnabled(appDb, TENANT_ID, false);
    try {
      // A product in the data is not stored, and a SKU linked to a product gives no product.
      const d = await create(productOt, { ...base, product: p.VI00374, sku: [s.ab] });
      assert.equal(await productOf(d.documentId), null);
      const plain = await create(plainOt, { ...base, sku: [s.ab] });
      assert.equal(await productOf(plain.documentId), null);
      // Without a product the brand's own molecule decides again (with products on, VI00500's molecule would win).
      await rejects(() => create(productOt, { ...base, product: p.VI00500, molecule: mite }), /does not belong to the selected Molecule/);
      // No product rows for the form, and a Product column of a bulk upload names no field.
      assert.deepEqual(await resolvePickerOptions(tdb, "product_picker", {}), []);
      const cells = await resolveMetadataCells(tdb, productOt, "Promo with product", { brand: "ACAROID", product: "VI00375" });
      assert.equal(cells.ok, false);
      assert.match((cells as { reason: string }).reason, /has no product field/);
    } finally {
      await setProductsEnabled(appDb, TENANT_ID, true);
    }
  });

  it("product master off: a REQUIRED Product field is not enforced (the form cannot show it); on, it is", async () => {
    await tdb.run("UPDATE field_definitions SET required = 1 WHERE object_type_id = ? AND field_type = 'product_picker'", [productOt]);
    try {
      await assert.rejects(
        () => createDocument(appDb, TENANT_ID, fx.users.author, { objectTypeId: productOt, title: "Needs product", document_type_id: null, data: { ...base }, enforceRequiredFields: true }),
        (e: unknown) => e instanceof RequiredFieldsMissingError && /Product/.test(e.message),
      );
      await setProductsEnabled(appDb, TENANT_ID, false);
      try {
        const d = await createDocument(appDb, TENANT_ID, fx.users.author, { objectTypeId: productOt, title: "No product needed", document_type_id: null, data: { ...base }, enforceRequiredFields: true });
        assert.equal(await productOf(d.documentId), null);
        // An edit that leaves the (hidden) product empty is fine too.
        await updateDocumentData(appDb, TENANT_ID, fx.users.author, d.documentId, { ...base, sku: [s.old] }, "edited while off");
      } finally {
        await setProductsEnabled(appDb, TENANT_ID, true);
      }
    } finally {
      await tdb.run("UPDATE field_definitions SET required = 0 WHERE object_type_id = ? AND field_type = 'product_picker'", [productOt]);
    }
  });

  it("product master off: a document keeps the product it holds when edited (hidden, not removed), and shows it again when on", async () => {
    const held = await create(productOt, { ...base, product: p.VI00374 });
    assert.equal(await productOf(held.documentId), p.VI00374);
    await setProductsEnabled(appDb, TENANT_ID, false);
    try {
      await updateDocumentData(appDb, TENANT_ID, fx.users.author, held.documentId, { ...base, product: p.VI00375, sku: [s.old] }, "edited while off");
      assert.equal(await productOf(held.documentId), p.VI00374, "neither cleared nor changed");
    } finally {
      await setProductsEnabled(appDb, TENANT_ID, true);
    }
    await updateDocumentData(appDb, TENANT_ID, fx.users.author, held.documentId, { ...base, product: p.VI00375 }, "edited while on");
    assert.equal(await productOf(held.documentId), p.VI00375);
  });
});
