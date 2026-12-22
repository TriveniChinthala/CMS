import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, makeDocument, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import skusRouter from "../src/routes/admin/reference/skus.js";
import skuTemplatesRouter from "../src/routes/admin/reference/sku-templates.js";
import adminProductsRouter from "../src/routes/admin/reference/products.js";
import wizardSkusRouter from "../src/routes/skus.js";
import { renderSkuCode, skuTemplateProblems } from "../src/services/skuCodeTemplates.js";
import { setProductsEnabled } from "./helpers/productsFixture.js";

// Custom SKUs: the code is generated once from a SKU code template and the brand ({BRAND:3}-{SEQ:4} ...). System SKUs
// keep working as before. A product link exists only while the tenant's product master is on, and never takes part in
// the code. A used SKU (documents.sku_id, a version's data_json "sku" array, an Approved Email template) is locked.
describe("SKUs: custom codes from templates, system codes, the product link behind the switch", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  const OTHER_TENANT = 2;
  let acaroid = 0;
  let allergy = 0;
  let allergen = 0;
  const rows: Record<string, number> = {}; // product code -> product id
  let otherTemplate = 0;
  let otherProduct = 0;
  let n = 0;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    allergy = Number((await tdb.run("INSERT INTO therapy_areas (name) VALUES ('Allergy')")).lastInsertRowid);
    allergen = Number((await tdb.run("INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('allergen extract', ?, 'active')", [allergy])).lastInsertRowid);
    acaroid = Number((await tdb.run("INSERT INTO brands (name, status, molecule_id) VALUES ('ACAROID', 'active', ?)", [allergen])).lastInsertRowid);
    const product = async (name: string, code: string, variant: string | null, brandId = acaroid) =>
      (rows[code] = Number((await tdb.run(
        "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, sku_variant) VALUES (?, ?, ?, ?, ?, ?)",
        [brandId, allergy, allergen, name, code, variant],
      )).lastInsertRowid));
    await product("ACAROID DF", "VI00374", "AB");
    await product("ACAROID DF", "VI00375", "ABB");

    await appDb.run("INSERT INTO tenants (id, name, slug) OVERRIDING SYSTEM VALUE VALUES (?, 'Other Pharma', 'other-pharma')", [OTHER_TENANT]);
    const other = getTenantDb(appDb, OTHER_TENANT);
    const ota = Number((await other.run("INSERT INTO therapy_areas (name) VALUES ('T')")).lastInsertRowid);
    const omol = Number((await other.run("INSERT INTO molecules (inn_name, therapy_area_id) VALUES ('m', ?)", [ota])).lastInsertRowid);
    const obrand = Number((await other.run("INSERT INTO brands (name, molecule_id) VALUES ('Gamma', ?)", [omol])).lastInsertRowid);
    otherProduct = Number((await other.run("INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, sku_variant) VALUES (?, ?, ?, 'G', 'G1', 'AB')", [obrand, ota, omol])).lastInsertRowid);
    otherTemplate = Number((await other.run("INSERT INTO sku_code_templates (name, template_string) VALUES ('Default', '{BRAND}-{SEQ}')")).lastInsertRowid);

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
    app.use("/skus", requireTenantAdmin, skusRouter);
    app.use("/sku-templates", requireTenantAdmin, skuTemplatesRouter);
    app.use("/products", requireTenantAdmin, adminProductsRouter);
    app.use("/wizard-skus", wizardSkusRouter);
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
  const template = async (name: string, template_string: string) => {
    const r = await call("POST", "/sku-templates", { name, template_string });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as { id: number; example: string | null; is_active: boolean; used_by: number; problems: string[] };
  };
  const custom = (templateId: number, extra: Record<string, unknown> = {}, brandId = acaroid) =>
    call("POST", "/skus", { code_mode: "custom", brand_id: brandId, template_id: templateId, ...extra });
  const makeCustom = async (templateId: number, extra: Record<string, unknown> = {}, brandId = acaroid) => {
    const r = await custom(templateId, extra, brandId);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as any;
  };
  const makeSystem = async (extra: Record<string, unknown> = {}) => {
    n += 1;
    const r = await call("POST", "/skus", { brand_id: acaroid, label: `Pack ${n}`, strength: `${200 + n} mg`, dosage_form: "Tablet", pack_size: "10", ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as any;
  };
  const get = async (id: number) => (await call("GET", `/skus/${id}`)).json as any;

  it("validates templates: brand, variant, number and year placeholders, {SKU} or {SEQ} required, allowed characters, 40-character codes", () => {
    assert.deepEqual(skuTemplateProblems("{BRAND:3}-{SEQ:4}"), []);
    assert.deepEqual(skuTemplateProblems("{BRAND:3}-{SKU}"), []);
    assert.deepEqual(skuTemplateProblems("{BRAND}/{YY}/{SEQ:3}"), []);
    assert.deepEqual(skuTemplateProblems("SKU-{YYYY}-{SEQ}"), []);
    assert.match(skuTemplateProblems("{BRAND}-{FOO}-{SEQ}").join(" "), /Unknown placeholder \{FOO\}/);
    assert.match(skuTemplateProblems("{BRAND}-{YY}").join(" "), /must contain \{SKU\} or \{SEQ\}/);
    assert.match(skuTemplateProblems("{BRAND} {SEQ}").join(" "), /a space/);
    assert.match(skuTemplateProblems("{BRAND}#{SEQ}").join(" "), /"#"/);
    assert.match(skuTemplateProblems("{SEQ:12}").join(" "), /length must be 1 to 9/);
    assert.match(skuTemplateProblems("{YY:2}-{SEQ}").join(" "), /does not take a length/);
    assert.match(skuTemplateProblems("{BRAND}-{BRAND}-{BRAND}-{BRAND}-{BRAND}-{SEQ}").join(" "), /at most 40/);
    // The product placeholders of the earlier design are named as gone; {SKU} is the variant typed on the SKU form.
    for (const t of ["{BRAND:3}-{PRODUCT_CODE}-{SKU}", "{PRODUCT:4}-{SEQ}"]) {
      assert.match(skuTemplateProblems(t).join(" "), /is no longer a placeholder: a Custom SKU code is made from the brand, the SKU variant, a number and the year/);
    }
    assert.equal(
      renderSkuCode("{BRAND:3}-{BRAND}-{SKU}-{SEQ:3}-{YY}-{YYYY}", { brand: "Acaroid df", variant: "ab", sequence: 7, now: new Date("2026-05-01") }),
      "ACA-ACAROID-DF-AB-007-26-2026",
    );
    assert.throws(() => renderSkuCode("{BRAND}-{SKU}", { brand: "Acaroid" }), (e: any) => e.code === "sku_variant_missing" && Boolean(e.fields.sku_variant));
  });

  it("manages templates: example line, unique names per tenant, a used template can only be deactivated", async () => {
    const t = await template("Brand and number", "{brand:3}-{SEQ:4}");
    assert.equal(t.example, "ACA-0001");
    assert.deepEqual(t.problems, []);
    const listed = await call("GET", "/sku-templates");
    assert.ok(listed.json.rows.some((r: any) => r.id === t.id && r.template_string === "{BRAND:3}-{SEQ:4}"));
    assert.ok(!listed.json.rows.some((r: any) => r.id === otherTemplate), "another tenant's template is not listed");
    assert.deepEqual(listed.json.placeholders.map((p: any) => p.token), ["{BRAND}", "{BRAND:3}", "{SKU}", "{SEQ:4}", "{YY}", "{YYYY}"]);
    assert.deepEqual(listed.json.sample, { brand: "ACAROID", sku_variant: "AB" });
    assert.equal((await call("POST", "/sku-templates", { name: "brand AND number", template_string: "{SEQ}" })).status, 409);
    const bad = await call("POST", "/sku-templates", { name: "Bad", template_string: "{BRAND}" });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.details.fields.template_string);
    const product = await call("POST", "/sku-templates", { name: "Old style", template_string: "{BRAND:3}-{PRODUCT_CODE}-{SKU}" });
    assert.equal(product.status, 400, "a product placeholder cannot be saved");
    const ex = await call("POST", "/sku-templates/example", { template_string: "{BRAND}/{SEQ:2}" });
    assert.deepEqual([ex.json.ok, ex.json.example], [true, "ACAROID/01"]);

    await makeCustom(t.id);
    assert.equal((await call("DELETE", `/sku-templates/${t.id}`)).status, 409);
    assert.equal((await call("POST", `/sku-templates/${t.id}/deactivate`)).json.is_active, false);
    const r = await custom(t.id);
    assert.equal(r.status, 400, "an inactive template makes no SKU");
    assert.ok(r.json.details.fields.template_id);
    await call("POST", `/sku-templates/${t.id}/activate`);
    const unused = await template("Unused", "U-{SEQ}");
    assert.equal((await call("DELETE", `/sku-templates/${unused.id}`)).status, 200);
  });

  it("the SKU variant is typed on the SKU form: {SKU} puts it into the code, a system SKU carries it as a label", async () => {
    const t = await template("Brand variant", "{BRAND:3}-{SKU}");
    assert.equal(t.example, "ACA-AB");
    const missing = await call("POST", "/skus/preview-code", { brand_id: acaroid, template_id: t.id });
    assert.equal(missing.json.ok, false);
    assert.match(missing.json.fields.sku_variant, /needs one \(\{SKU\}\)/);
    assert.equal((await custom(t.id)).status, 400, "the variant is required when the template uses {SKU}");
    const preview = await call("POST", "/skus/preview-code", { brand_id: acaroid, template_id: t.id, sku_variant: " abb " });
    assert.deepEqual([preview.json.ok, preview.json.code, preview.json.label], [true, "ACA-ABB", "ACAROID - abb"]);
    const sku = await makeCustom(t.id, { sku_variant: " abb " });
    assert.deepEqual([sku.code, sku.sku_variant, sku.label, sku.product_id], ["ACA-ABB", "abb", "ACAROID - abb", null]);
    assert.equal((await custom(t.id, { sku_variant: "ABB" })).status, 409, "the same variant gives the same code");
    assert.equal((await custom(t.id, { sku_variant: "x".repeat(21) })).status, 400);
    // The variant of a custom SKU never changes (it is part of the code); the wizard list carries it.
    assert.equal((await call("PUT", `/skus/${sku.id}`, { label: "L", sku_variant: "B" })).json.label, "L");
    assert.equal((await get(sku.id)).sku_variant, "abb");
    const wizard = (await call("GET", `/wizard-skus?brand_id=${acaroid}`, undefined, fx.users.author)).json as any[];
    assert.equal(wizard.find((r) => r.id === sku.id).sku_variant, "abb");
    // A template without {SKU} takes the variant as a label only.
    const seq = await template("Seq only", "V-{BRAND:3}-{SEQ:2}");
    const labelled = await makeCustom(seq.id, { sku_variant: "BB" });
    assert.deepEqual([labelled.code, labelled.sku_variant, labelled.label], ["V-ACA-01", "BB", "ACAROID - BB"]);
    // A system SKU: optional, editable at any time, never in the code.
    const system = await makeSystem({ sku_variant: "AB" });
    assert.equal(system.sku_variant, "AB");
    assert.match(system.code, /^ACA-/);
    const body = { brand_id: acaroid, label: system.label, strength: system.strength, pack_size: system.pack_size, dosage_form: system.dosage_form };
    assert.equal((await call("PUT", `/skus/${system.id}`, { ...body, sku_variant: "ABB" })).json.sku_variant, "ABB");
    assert.equal((await call("PUT", `/skus/${system.id}`, body)).json.sku_variant, "ABB", "absent keeps it");
    assert.equal((await call("PUT", `/skus/${system.id}`, { ...body, sku_variant: null })).json.sku_variant, null);
    const bad = await call("POST", "/skus", { ...body, strength: "77 mg", sku_variant: "x".repeat(21) });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.details.fields.sku_variant);
  });

  it("a template from the earlier design (naming a product) is listed with its problems and makes no SKU until edited", async () => {
    const legacy = Number((await tdb.run("INSERT INTO sku_code_templates (name, template_string) VALUES ('Legacy', '{BRAND:3}-{PRODUCT_CODE}-{SKU}')")).lastInsertRowid);
    const listed = (await call("GET", "/sku-templates")).json.rows.find((r: any) => r.id === legacy);
    assert.equal(listed.example, null);
    assert.match(listed.problems.join(" "), /\{PRODUCT_CODE\} is no longer a placeholder/);
    const preview = await call("POST", "/skus/preview-code", { brand_id: acaroid, template_id: legacy });
    assert.equal(preview.json.ok, false);
    assert.match(preview.json.fields.template_id, /cannot be used until it is edited/);
    assert.equal((await custom(legacy)).status, 400);
    assert.equal((await call("PUT", `/sku-templates/${legacy}`, { name: "Legacy", template_string: "LG-{BRAND:3}-{SEQ:4}" })).status, 200);
    assert.equal((await makeCustom(legacy)).code, "LG-ACA-0001");
    // A SKU made under the earlier design keeps its code and its product link.
    const oldRow = Number((await tdb.run(
      "INSERT INTO skus (brand_id, code, label, product_id, code_mode, sku_template_id, template_snapshot, sku_seq, sku_variant) VALUES (?, 'VI00374-AB', 'old', ?, 'custom', ?, '{PRODUCT_CODE}-{SKU}', NULL, 'AB')",
      [acaroid, rows.VI00374, legacy],
    )).lastInsertRowid);
    const old = await get(oldRow);
    assert.deepEqual([old.code, old.product_id, old.sku_variant], ["VI00374-AB", rows.VI00374, "AB"]);
  });

  it("previews and creates a custom SKU: server-made code, default label, snapshot, client code and product ignored while the product master is off", async () => {
    const t = await template("Brand code", "{BRAND:3}-{YY}-{SEQ:3}");
    const yy = String(new Date().getUTCFullYear() % 100).padStart(2, "0");
    const preview = await call("POST", "/skus/preview-code", { brand_id: acaroid, template_id: t.id });
    assert.deepEqual([preview.json.ok, preview.json.code, preview.json.exists, preview.json.label], [true, `ACA-${yy}-001`, false, `ACAROID ACA-${yy}-001`]);
    const sku = await makeCustom(t.id, { code: "HACKED", strength: "5 mg", product_id: rows.VI00374 });
    assert.equal(sku.code, `ACA-${yy}-001`);
    assert.equal(sku.code_mode, "custom");
    assert.equal(sku.label, `ACAROID ACA-${yy}-001`);
    assert.equal(sku.product_id, null, "a product in the request is ignored while the product master is off");
    assert.equal(sku.template_snapshot, "{BRAND:3}-{YY}-{SEQ:3}");
    assert.equal(sku.strength, null);
    const labelled = await makeCustom(t.id, { label: "Own label" });
    assert.equal(labelled.label, "Own label");
    assert.equal(labelled.code, `ACA-${yy}-002`);

    // The preview reports problems instead of failing.
    const noBrand = await call("POST", "/skus/preview-code", { template_id: t.id });
    assert.equal(noBrand.json.ok, false);
    assert.match(noBrand.json.fields.brand_id, /Select a brand/);
    const inactiveBrand = Number((await tdb.run("INSERT INTO brands (name, status, molecule_id) VALUES ('ASLEEP', 'inactive', ?)", [allergen])).lastInsertRowid);
    assert.match((await call("POST", "/skus/preview-code", { brand_id: inactiveBrand, template_id: t.id })).json.fields.brand_id, /inactive/);
  });

  it("counts {SEQ} per template and brand, and refuses a duplicate code of either kind", async () => {
    const t = await template("Numbered", "{BRAND}-{SEQ:3}");
    assert.equal((await makeCustom(t.id)).code, "ACAROID-001");
    assert.equal((await makeCustom(t.id)).code, "ACAROID-002");
    assert.equal((await makeCustom(t.id, {}, fx.brands.alpha)).code, "ALPHA-001", "another brand starts at 1");
    assert.equal((await call("GET", "/sku-templates")).json.rows.find((r: any) => r.id === t.id).counter, 2);

    // The same code as a system SKU (ACAROID 100 mg, 10 tablets = ACA-100-10T) is refused.
    const system = await makeSystem({ strength: "100 mg", pack_size: "10", dosage_form: "Tablet" });
    assert.equal(system.code, "ACA-100-10T");
    const seq = await template("Seq clash", "{BRAND:3}-{SEQ:1}");
    await tdb.run("INSERT INTO skus (brand_id, code, label) VALUES (?, 'ACA-1', 'taken')", [acaroid]);
    assert.equal((await makeCustom(seq.id)).code, "ACA-2", "a taken number is skipped");
  });

  it("never regenerates a code after a template edit; a custom SKU's brand and template never change", async () => {
    const t = await template("Editable", "{BRAND:4}-{SEQ:2}");
    const sku = await makeCustom(t.id);
    assert.equal(sku.code, "ACAR-01");
    assert.equal((await call("PUT", `/sku-templates/${t.id}`, { name: "Editable", template_string: "{BRAND:2}-{SEQ:2}-X" })).status, 200);
    const after = await get(sku.id);
    assert.equal(after.code, "ACAR-01");
    assert.equal(after.template_snapshot, "{BRAND:4}-{SEQ:2}");
    // Only later SKUs follow the edited template (the number continues per template and brand).
    assert.equal((await makeCustom(t.id)).code, "AC-02-X");
    // A custom SKU's label and active flag change; its brand and template do not.
    assert.equal((await call("PUT", `/skus/${sku.id}`, { label: "Renamed", is_active: false })).json.label, "Renamed");
    assert.equal((await call("PUT", `/skus/${sku.id}`, { brand_id: fx.brands.alpha })).status, 409);
    assert.equal((await call("PUT", `/skus/${sku.id}`, { template_id: 999 })).status, 409);
    assert.equal((await call("PUT", `/skus/${sku.id}`, { code_mode: "system" })).status, 409);
    assert.equal((await get(sku.id)).code, "ACAR-01");
  });

  it("creates system SKUs exactly as before; a product in the request is ignored while the product master is off", async () => {
    const plain = await makeSystem({ strength: "50 mg", pack_size: "30", dosage_form: "Capsule" });
    assert.equal(plain.code, "ACA-50-30C");
    assert.equal(plain.code_mode, "system");
    assert.equal(plain.product_id, null);
    const linked = await makeSystem({ product_id: rows.VI00374 });
    assert.equal(linked.product_id, null, "ignored while off");
    // An unused system SKU whose identity did not change keeps its stored code, even one the rule would not make today.
    await tdb.run("UPDATE skus SET code = 'LEGACY-1' WHERE id = ?", [plain.id]);
    const kept = await call("PUT", `/skus/${plain.id}`, { brand_id: acaroid, label: "New label", strength: "50 mg", pack_size: "30", dosage_form: "Capsule" });
    assert.equal(kept.json.code, "LEGACY-1");
    // Changing what the code is made from regenerates it while nothing uses the SKU.
    const moved = await call("PUT", `/skus/${plain.id}`, { brand_id: acaroid, label: "New label", strength: "60 mg", pack_size: "30", dosage_form: "Capsule" });
    assert.equal(moved.json.code, "ACA-60-30C");
    // An existing product link is kept, unseen, while off.
    await tdb.run("UPDATE skus SET product_id = ? WHERE id = ?", [rows.VI00375, plain.id]);
    const edited = await call("PUT", `/skus/${plain.id}`, { brand_id: acaroid, label: "Again", strength: "60 mg", pack_size: "30", dosage_form: "Capsule", product_id: null });
    assert.equal(edited.status, 200);
    assert.equal((await get(plain.id)).product_id, rows.VI00375, "not cleared by a request made while off");
  });

  it("product master on: either kind of SKU may be linked to a product of its brand; the link is not part of the code", async () => {
    await setProductsEnabled(appDb, TENANT_ID, true);
    try {
      const t = await template("Linked", "L-{BRAND:3}-{SEQ:2}");
      const preview = await call("POST", "/skus/preview-code", { brand_id: acaroid, template_id: t.id, product_id: rows.VI00374 });
      assert.deepEqual([preview.json.ok, preview.json.code, preview.json.label], [true, "L-ACA-01", "ACAROID DF - AB"]);
      const sku = await makeCustom(t.id, { product_id: rows.VI00374 });
      assert.deepEqual([sku.code, sku.product_id, sku.product_code, sku.sku_variant, sku.label], ["L-ACA-01", rows.VI00374, "VI00374", null, "ACAROID DF - AB"]);
      const wrong = await custom(t.id, { product_id: rows.VI00374 }, fx.brands.alpha);
      assert.equal(wrong.status, 400);
      assert.match(wrong.json.details.fields.product_id, /another brand/);
      const foreign = await custom(t.id, { product_id: otherProduct });
      assert.equal(foreign.status, 400, "another tenant's product does not exist here");
      // A custom SKU's product link never changes.
      assert.equal((await call("PUT", `/skus/${sku.id}`, { product_id: rows.VI00375 })).status, 409);
      // A system SKU: linked on create, re-linked on edit.
      const linked = await makeSystem({ product_id: rows.VI00374 });
      assert.equal(linked.product_id, rows.VI00374);
      const body = { brand_id: acaroid, label: linked.label, strength: linked.strength, pack_size: linked.pack_size, dosage_form: linked.dosage_form };
      assert.equal((await call("PUT", `/skus/${linked.id}`, { ...body, product_id: rows.VI00375 })).json.product_id, rows.VI00375);
      assert.equal((await call("PUT", `/skus/${linked.id}`, { ...body, product_id: null })).json.product_id, null);
      // The product cannot be deleted while a SKU uses it; the wizard list carries the badge data.
      const del = await call("DELETE", `/products/${rows.VI00374}`);
      assert.equal(del.status, 409);
      const wizard = (await call("GET", `/wizard-skus?brand_id=${acaroid}`, undefined, fx.users.author)).json as any[];
      const w = wizard.find((r) => r.id === sku.id);
      assert.deepEqual([w.code_mode, w.product_name, w.product_code, w.sku_variant], ["custom", "ACAROID DF", "VI00374", null]);
      const filtered = (await call("GET", `/skus?product_id=none`)).json as any[];
      assert.ok(filtered.length > 0 && filtered.every((r) => r.product_id === null));
      const customOnly = (await call("GET", `/skus?code_mode=custom`)).json as any[];
      assert.ok(customOnly.length > 0 && customOnly.every((r) => r.code_mode === "custom"));
    } finally {
      await setProductsEnabled(appDb, TENANT_ID, false);
    }
  });

  it("locks a SKU used by documents.sku_id, a data_json sku array or an Approved Email template", async () => {
    const body = (sku: any, extra: Record<string, unknown> = {}) => ({
      brand_id: acaroid, label: sku.label, strength: sku.strength, pack_size: sku.pack_size, dosage_form: sku.dosage_form, ...extra,
    });
    const byColumn = await makeSystem();
    const doc = await makeDocument(tdb, fx, { stageId: fx.stages.draft, createdBy: fx.users.author, brandId: acaroid });
    await tdb.run("UPDATE documents SET sku_id = ? WHERE id = ?", [byColumn.id, doc]);

    const byArray = await makeSystem();
    const first = await makeSystem();
    const doc2 = await makeDocument(tdb, fx, { stageId: fx.stages.draft, createdBy: fx.users.author, brandId: acaroid });
    await tdb.run("UPDATE documents SET sku_id = ? WHERE id = ?", [first.id, doc2]);
    await tdb.run("UPDATE document_versions SET data_json = ? WHERE document_id = ?", [JSON.stringify({ sku: [first.id, String(byArray.id)] }), doc2]);

    const byEmail = await makeSystem();
    await tdb.run(
      `INSERT INTO crm_email_template_lifecycle (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, brand, product_sku_code)
       VALUES ('k_lock', 1, 'S', '<p>B</p>', 'rejected', 'ACAROID', ?)`,
      [byEmail.code],
    );

    for (const [sku, kind] of [[byColumn, "documents"], [byArray, "documents"], [byEmail, "emailTemplates"]] as const) {
      const listed = (await call("GET", "/skus")).json.find((r: any) => r.id === sku.id);
      assert.equal(listed.usage[kind], 1, `${sku.code}: ${JSON.stringify(listed.usage)}`);
      assert.equal(listed.usage_count, 1);
      const changed = await call("PUT", `/skus/${sku.id}`, body(sku, { strength: "999 mg" }));
      assert.equal(changed.status, 409, `${sku.code} identity change`);
      assert.equal(changed.json.error, "sku_locked");
      const relabelled = await call("PUT", `/skus/${sku.id}`, body(sku, { label: "Relabelled", is_active: false }));
      assert.equal(relabelled.status, 200);
      assert.equal(relabelled.json.code, sku.code, "the code is never rewritten");
      const del = await call("DELETE", `/skus/${sku.id}`);
      assert.equal(del.status, 409);
      assert.equal(del.json.error, "sku_in_use");
    }
    // Product master on: a used SKU without a product may be linked to one; the product it has then stays.
    await setProductsEnabled(appDb, TENANT_ID, true);
    try {
      assert.equal((await call("PUT", `/skus/${byColumn.id}`, body(byColumn, { label: "L", product_id: rows.VI00374 }))).status, 200);
      assert.equal((await call("PUT", `/skus/${byColumn.id}`, body(byColumn, { label: "L", product_id: rows.VI00375 }))).json.error, "sku_locked");
    } finally {
      await setProductsEnabled(appDb, TENANT_ID, false);
    }
    // A malformed data_json does not break the count.
    await tdb.run("UPDATE document_versions SET data_json = ? WHERE document_id = ?", ['{"sku": [oops', doc]);
    assert.equal((await call("GET", "/skus")).status, 200);
  });

  it("is tenant-isolated: another tenant's template cannot be used, its SKUs are not listed", async () => {
    const r = await custom(otherTemplate);
    assert.equal(r.status, 400);
    assert.ok(r.json.details.fields.template_id);
    assert.equal((await call("PUT", `/sku-templates/${otherTemplate}`, { name: "x", template_string: "{SEQ}" })).status, 404);
    assert.equal((await call("DELETE", `/sku-templates/${otherTemplate}`)).status, 404);
    const otherSku = Number((await getTenantDb(appDb, OTHER_TENANT).run(
      "INSERT INTO skus (brand_id, code, label) VALUES ((SELECT id FROM brands WHERE name = 'Gamma'), 'GAM-1', 'g')",
    )).lastInsertRowid);
    assert.ok(!(await call("GET", "/skus")).json.some((s: any) => s.id === otherSku));
    assert.equal((await call("GET", `/skus/${otherSku}`)).status, 404);
    assert.equal((await call("DELETE", `/skus/${otherSku}`)).status, 404);
    assert.equal((await call("POST", "/sku-templates", { name: "x", template_string: "{SEQ}" }, fx.users.author)).status, 403);
    assert.equal((await call("POST", "/skus", { code_mode: "custom" }, fx.users.author)).status, 403);
  });
});
