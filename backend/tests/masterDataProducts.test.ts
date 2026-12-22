import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import * as XLSX from "xlsx";
import { TEST_URL, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  CATALOG_ORDER,
  buildCatalogWorkbook,
  importCatalog,
  validateCatalog,
  type CatalogTxRunner,
} from "../src/services/masterDataCatalog.js";

// The Products sheet of the master data workbook takes the columns of the Salesforce product sheet. The rows below are
// the ACAROID rows of that sheet (brand written "ACAROID Group", one row per product code).
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const SF_HEADERS = [
  "Name", "Product Code", "Product Type", "SKU", "Active", "Product (lookup)", "Parent Brand", "Parent Molecule",
  "Parent Therapy", "Start Date", "End Date", "Launch Date", "Max Sample Order Qty", "Min Sample Order Qty", "Description",
];

type Cell = string | number;
const sfRow = (o: Partial<Record<(typeof SF_HEADERS)[number], Cell>>): Cell[] => SF_HEADERS.map((h) => o[h] ?? "");

const ACAROID_ROWS: Cell[][] = [
  sfRow({ Name: "ACAROID DF", "Product Code": "VI00374", "Product Type": "DF 100%", SKU: "AB", Active: "TRUE", "Product (lookup)": "a0B5g00000XyZ01", "Parent Brand": "ACAROID Group", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Start Date": "1/1/2024", "Launch Date": "3/15/2024", "Max Sample Order Qty": 10, "Min Sample Order Qty": 1, Description: "Allergen immunotherapy, AB" }),
  sfRow({ Name: "ACAROID DF", "Product Code": "VI00375", "Product Type": "DF 100%", SKU: "ABB", Active: "TRUE", "Parent Brand": "ACAROID Group", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Start Date": "1/1/2024" }),
  sfRow({ Name: "ACAROID DF", "Product Code": "VI00376", "Product Type": "DF 100%", SKU: "B", Active: "TRUE", "Parent Brand": "ACAROID Group", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Start Date": "1/1/2024" }),
  sfRow({ Name: "ACAROID DF", "Product Code": "VI00377", "Product Type": "DF 100%", SKU: "BB", Active: "FALSE", "Parent Brand": "ACAROID Group", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Start Date": "1/1/2024", "Launch Date": "12/1/2023" }),
];

function workbook(rows: Cell[][], headers = SF_HEADERS): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), "Products");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

const bindDb = (db: Db): CatalogTxRunner => async (fn) => fn(db);
function dryRun(db: Db): CatalogTxRunner {
  return async (fn) => {
    await db.exec("SAVEPOINT products_test");
    try {
      return await fn(db);
    } finally {
      await db.exec("ROLLBACK TO SAVEPOINT products_test");
    }
  };
}

async function seed(db: Db) {
  const rid = Math.random().toString(36).slice(2, 8);
  const id = async (sql: string, params: unknown[]) => Number((await db.get<{ id: number }>(`${sql} RETURNING id`, params))!.id);
  const tenantId = await id("INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')", [`Products ${rid}`, `prod-${rid}`]);
  const allergy = await id("INSERT INTO therapy_areas (tenant_id, name) VALUES (?, 'Allergy')", [tenantId]);
  const other = await id("INSERT INTO therapy_areas (tenant_id, name) VALUES (?, 'Cardiology')", [tenantId]);
  const allergen = await id("INSERT INTO molecules (tenant_id, inn_name, therapy_area_id, status) VALUES (?, 'Allergen extract', ?, 'active')", [tenantId, allergy]);
  const statin = await id("INSERT INTO molecules (tenant_id, inn_name, therapy_area_id, status) VALUES (?, 'atorvastatin', ?, 'active')", [tenantId, other]);
  const acaroid = await id("INSERT INTO brands (tenant_id, name, status, molecule_id) VALUES (?, 'ACAROID', 'active', ?)", [tenantId, allergen]);
  const novo = await id("INSERT INTO brands (tenant_id, name, status, molecule_id) VALUES (?, 'NOVO-HELISEN', 'active', ?)", [tenantId, allergen]);
  return { tenantId, allergy, other, allergen, statin, acaroid, novo };
}

const products = (db: Db, tenantId: number) =>
  db.all<{ code: string; name: string; brand_id: number; sku_variant: string | null; status: string; start_date: string | null; launch_date: string | null; max_sample_qty: number | null; molecule_id: number }>(
    "SELECT code, name, brand_id, sku_variant, status, start_date, launch_date, max_sample_qty, molecule_id FROM products WHERE tenant_id = ? ORDER BY code",
    [tenantId],
  );

describe("master data: Products sheet (Salesforce columns)", () => {
  it("imports the ACAROID rows: brand 'ACAROID Group' matches ACAROID, dates m/d/yyyy, a launch before the start is a warning", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      const buf = workbook(ACAROID_ROWS);
      const report = await validateCatalog(s.tenantId, "products", ["products"], buf, dryRun(db));
      assert.equal(report.errorRows, 0, JSON.stringify(report.rows));
      assert.equal(report.inserts, 4);
      assert.equal(report.warningRows, 1);
      const warned = report.rows.find((r) => r.warnings.length > 0)!;
      assert.equal(warned.rowNumber, 5);
      assert.match(warned.warnings[0]!, /Launch date 12\/1\/2023 is before the start date 1\/1\/2024/);
      assert.equal((await products(db, s.tenantId)).length, 0, "validate writes nothing");

      const result = await importCatalog(s.tenantId, "products", ["products"], buf, bindDb(db));
      assert.ok(!("report" in result), JSON.stringify(result));
      const rows = await products(db, s.tenantId);
      assert.deepEqual(rows.map((r) => [r.code, r.sku_variant, r.status]), [
        ["VI00374", "AB", "active"], ["VI00375", "ABB", "active"], ["VI00376", "B", "active"], ["VI00377", "BB", "inactive"],
      ]);
      assert.ok(rows.every((r) => r.brand_id === s.acaroid && r.name === "ACAROID DF" && r.molecule_id === s.allergen));
      assert.equal(rows[0]!.start_date, "2024-01-01");
      assert.equal(rows[0]!.launch_date, "2024-03-15");
      assert.equal(rows[0]!.max_sample_qty, 10);
    });
  });

  it("updates the row with the same brand and code; the same code under another brand is a different product", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      await importCatalog(s.tenantId, "products", ["products"], workbook(ACAROID_ROWS), bindDb(db));
      const changed = [
        sfRow({ Name: "ACAROID DF", "Product Code": "vi00374", "Product Type": "DF 100%", SKU: "AB", Active: "No", "Parent Brand": "acaroid", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Max Sample Order Qty": 20 }),
        sfRow({ Name: "NOVO DF", "Product Code": "VI00374", SKU: "AB", "Parent Brand": "NOVO-HELISEN Group", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy" }),
      ];
      const result = await importCatalog(s.tenantId, "products", ["products"], workbook(changed), bindDb(db));
      assert.ok(!("report" in result), JSON.stringify(result));
      if ("report" in result) return;
      assert.equal(result.updated, 1);
      assert.equal(result.inserted, 1);
      const rows = (await products(db, s.tenantId)).filter((r) => r.code === "VI00374");
      assert.equal(rows.length, 2);
      const acaroidRow = rows.find((r) => r.brand_id === s.acaroid)!;
      assert.equal(acaroidRow.status, "inactive");
      assert.equal(acaroidRow.max_sample_qty, 20);
      assert.equal(rows.find((r) => r.brand_id === s.novo)!.name, "NOVO DF");
    });
  });

  it("reports unmatched brands, molecules and therapy areas, and inconsistent rows, as errors and creates nothing", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      const rows = [
        sfRow({ Name: "X", "Product Code": "P1", "Parent Brand": "UNKNOWN Group", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy" }),
        sfRow({ Name: "X", "Product Code": "P2", "Parent Brand": "ACAROID", "Parent Molecule": "no such molecule", "Parent Therapy": "Allergy" }),
        sfRow({ Name: "X", "Product Code": "P3", "Parent Brand": "ACAROID", "Parent Molecule": "Allergen extract", "Parent Therapy": "Dermatology" }),
        sfRow({ Name: "X", "Product Code": "P4", "Parent Brand": "ACAROID", "Parent Molecule": "atorvastatin", "Parent Therapy": "Allergy" }),
        sfRow({ Name: "X", "Product Code": "P 5", "Parent Brand": "ACAROID", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy" }),
        sfRow({ Name: "X", "Product Code": "P6", "Parent Brand": "ACAROID", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Start Date": "31/12/2024" }),
        sfRow({ Name: "X", "Product Code": "P7", "Parent Brand": "ACAROID", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Start Date": "2/1/2024", "End Date": "1/1/2024" }),
        sfRow({ Name: "X", "Product Code": "P8", "Parent Brand": "ACAROID", "Parent Molecule": "Allergen extract", "Parent Therapy": "Allergy", "Max Sample Order Qty": -1 }),
        sfRow({ Name: "X", "Product Code": "P9", "Parent Brand": "ACAROID" }),
      ];
      const report = await validateCatalog(s.tenantId, "products", ["products"], workbook(rows), dryRun(db));
      assert.equal(report.errorRows, rows.length, JSON.stringify(report.rows.map((r) => [r.rowNumber, r.errors])));
      const errorsOf = (n: number) => report.rows.find((r) => r.rowNumber === n)!.errors.join(" ");
      assert.match(errorsOf(2), /no brand named "UNKNOWN Group"/);
      assert.match(errorsOf(3), /no molecule named "no such molecule"/);
      assert.match(errorsOf(4), /no therapy area named "Dermatology"/);
      assert.match(errorsOf(5), /belongs to "Cardiology", not "Allergy"/);
      assert.match(errorsOf(6), /Product Code/);
      assert.match(errorsOf(7), /not a valid date/);
      assert.match(errorsOf(8), /End Date/);
      assert.match(errorsOf(9), /0 or more/);
      assert.match(errorsOf(10), /Parent Therapy" is required/);

      const result = await importCatalog(s.tenantId, "products", ["products"], workbook(rows), bindDb(db));
      assert.ok("report" in result);
      assert.equal((await products(db, s.tenantId)).length, 0);
      for (const t of ["brands", "molecules", "therapy_areas"]) {
        const n = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE tenant_id = ?`, [s.tenantId]);
        assert.equal(Number(n!.n), t === "brands" ? 2 : 2, `${t}: nothing created`);
      }
    });
  });

  it("keeps one therapy area and molecule per brand and name, checked after the whole sheet", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      await db.run("INSERT INTO molecules (tenant_id, inn_name, therapy_area_id, status) VALUES (?, 'mite extract', ?, 'active')", [s.tenantId, s.allergy]);
      await importCatalog(s.tenantId, "products", ["products"], workbook(ACAROID_ROWS), bindDb(db));
      // One row of ACAROID DF moves to another molecule: refused, naming the product.
      const one = [sfRow({ Name: "ACAROID DF", "Product Code": "VI00375", SKU: "ABB", "Parent Brand": "ACAROID Group", "Parent Molecule": "mite extract", "Parent Therapy": "Allergy" })];
      const report = await validateCatalog(s.tenantId, "products", ["products"], workbook(one), dryRun(db));
      assert.equal(report.errorRows, 1);
      assert.match(report.rows[0]!.errors.join(" "), /Every row of product "ACAROID DF" must have the same therapy area and molecule/);
      // All four rows move together: accepted.
      const all = ACAROID_ROWS.map((r) => r.map((c, i) => (SF_HEADERS[i] === "Parent Molecule" ? "mite extract" : c)));
      const ok = await importCatalog(s.tenantId, "products", ["products"], workbook(all), bindDb(db));
      assert.ok(!("report" in ok), JSON.stringify(ok));
      // A duplicate variant label of the name is refused.
      const dup = [sfRow({ Name: "ACAROID DF", "Product Code": "VI00399", SKU: "ab", "Parent Brand": "ACAROID", "Parent Molecule": "mite extract", "Parent Therapy": "Allergy" })];
      const dupReport = await validateCatalog(s.tenantId, "products", ["products"], workbook(dup), dryRun(db));
      assert.match(dupReport.rows[0]!.errors.join(" "), /already has the variant ab \(code VI00374\)/);
    });
  });

  it("round-trips: an exported Products sheet re-imports as updates only, and the combined workbook has the sheet", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      await importCatalog(s.tenantId, "products", ["products"], workbook(ACAROID_ROWS), bindDb(db));
      const exported = await buildCatalogWorkbook(db, s.tenantId, ["products"], { includeData: true });
      const sheet = XLSX.read(exported, { type: "buffer" }).Sheets["Products"]!;
      const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" }) as string[][];
      assert.deepEqual(aoa[0], SF_HEADERS);
      assert.equal(aoa[1]![9], "1/1/2024");
      const report = await validateCatalog(s.tenantId, "products", ["products"], exported, dryRun(db));
      assert.equal(report.errorRows, 0, JSON.stringify(report.rows));
      assert.equal(report.updates, 4);
      assert.equal(report.inserts, 0);
      assert.ok(CATALOG_ORDER.indexOf("products") > CATALOG_ORDER.indexOf("brands"));
      assert.ok(CATALOG_ORDER.indexOf("products") < CATALOG_ORDER.indexOf("skus"));
    });
  });

  it("SKUs sheet: a custom SKU round-trips untouched and a used SKU keeps its code", async () => {
    await withRollback(pool, async (_c, db) => {
      const s = await seed(db);
      await importCatalog(s.tenantId, "products", ["products"], workbook(ACAROID_ROWS), bindDb(db));
      const product = (await db.get<{ id: number }>("SELECT id FROM products WHERE tenant_id = ? AND code = 'VI00374'", [s.tenantId]))!.id;
      const template = (await db.get<{ id: number }>(
        "INSERT INTO sku_code_templates (tenant_id, name, template_string) VALUES (?, 'T', '{PRODUCT_CODE}-{SKU}') RETURNING id",
        [s.tenantId],
      ))!.id;
      await db.run(
        `INSERT INTO skus (tenant_id, brand_id, code, label, code_mode, product_id, sku_template_id, template_snapshot)
         VALUES (?, ?, 'VI00374-AB', 'ACAROID DF - AB', 'custom', ?, ?, '{PRODUCT_CODE}-{SKU}')`,
        [s.tenantId, s.acaroid, product, template],
      );
      await db.run(
        "INSERT INTO skus (tenant_id, brand_id, code, label, strength, pack_size, dosage_form) VALUES (?, ?, 'ACA-100-10T', 'Pack', '100 mg', '10', 'Tablet')",
        [s.tenantId, s.acaroid],
      );
      await db.run(
        `INSERT INTO crm_email_template_lifecycle (tenant_id, email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, product_sku_code)
         VALUES (?, 'k_md', 1, 'S', '<p>B</p>', 'rejected', 'ACA-100-10T')`,
        [s.tenantId],
      );

      const exported = await buildCatalogWorkbook(db, s.tenantId, ["skus"], { includeData: true });
      const report = await validateCatalog(s.tenantId, "skus", ["skus"], exported, dryRun(db));
      assert.equal(report.errorRows, 0, JSON.stringify(report.rows));
      assert.equal(report.updates, 2);

      const aoa = XLSX.utils.sheet_to_json(XLSX.read(exported, { type: "buffer" }).Sheets["SKUs"]!, { header: 1, raw: false, defval: "" }) as string[][];
      const strengthCol = aoa[0]!.indexOf("Strength");
      const usedRow = aoa.findIndex((r) => r[0] === "ACA-100-10T");
      aoa[usedRow]![strengthCol] = "200 mg";
      const customRow = aoa.findIndex((r) => r[0] === "VI00374-AB");
      aoa[customRow]![strengthCol] = "5 mg";
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "SKUs");
      const changed = await validateCatalog(s.tenantId, "skus", ["skus"], XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, dryRun(db));
      const errors = changed.rows.map((r) => r.errors.join(" ")).join(" | ");
      assert.match(errors, /ACA-100-10T" is used by 1 Approved Email template/);
      assert.match(errors, /VI00374-AB" is a custom SKU/);
      const codes = await db.all<{ code: string }>("SELECT code FROM skus WHERE tenant_id = ? ORDER BY code", [s.tenantId]);
      assert.deepEqual(codes.map((c) => c.code), ["ACA-100-10T", "VI00374-AB"]);
    });
  });
});
