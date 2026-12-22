import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import * as XLSX from "xlsx";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  CATALOG_ORDER,
  CATALOG_SHEETS,
  buildCatalogWorkbook,
  importCatalog,
  validateCatalog,
  type CatalogTxRunner,
} from "../src/services/masterDataCatalog.js";

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

before(async () => {
  await ensurePgMigrations(pool);
});

after(async () => {
  await pool.end().catch(() => undefined);
});

const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);

function headers(key: string): string[] {
  return CATALOG_SHEETS.find((s) => s.key === key)!.columns.map((c) => c.header);
}

function workbook(sheets: Record<string, (string | number)[][]>): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/** Run inside the open test transaction (writes stay until the outer rollback). */
function bindDb(db: Db): CatalogTxRunner {
  return async (fn) => fn(db);
}

/**
 * Same as bindDb, but undoes the upserts afterwards — matches production
 * validate, which commits nothing.
 */
function dryRun(db: Db): CatalogTxRunner {
  return async (fn) => {
    await db.exec("SAVEPOINT catalog_test");
    try {
      return await fn(db);
    } finally {
      await db.exec("ROLLBACK TO SAVEPOINT catalog_test");
    }
  };
}

async function seedTenant(db: Db) {
  const rid = Math.random().toString(36).slice(2, 8);
  const tenantId = num(await db.run(
    "INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')",
    [`Catalog ${rid}`, `cat-${rid}`],
  ));
  await db.run(
    "INSERT INTO business_units (tenant_id, name, slug, status) VALUES (?, 'General', 'general', 'active')",
    [tenantId],
  );
  await db.run(
    "INSERT INTO countries_in_scope (tenant_id, country_code, country_name, is_home) VALUES (?, 'IN', 'India', 1)",
    [tenantId],
  );
  return { tenantId, rid };
}

describe("master data catalog workbook", () => {
  it("imports a new therapy area → molecule → brand → SKU → division in one file", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await seedTenant(db);
      const ta = `Immunology ${rid}`;
      const inn = `examplumab${rid}`;
      const brand = `Examplumab ${rid}`;
      const buf = workbook({
        "Therapy Areas": [headers("therapy_areas"), [ta, "", "active"]],
        Molecules: [headers("molecules"), [inn, ta, "L04AA99", "mAb", "SC", "50 mg, 100 mg", "No", "", "active"]],
        Brands: [headers("brands"), [brand, ta, inn, "IN", 2026, "active"]],
        SKUs: [headers("skus"), ["", brand, `${brand} 50 mg tablets`, "50 mg", "10", "Tablet", "", "", "Yes"]],
        Divisions: [headers("divisions"), [`Oncology ${rid}`, "General", brand, "active"]],
      });

      const report = await validateCatalog(tenantId, "product_catalog", CATALOG_ORDER, buf, dryRun(db));
      assert.equal(report.errorRows, 0);
      assert.equal(report.inserts, 5);

      const result = await importCatalog(tenantId, "product_catalog", CATALOG_ORDER, buf, bindDb(db));
      assert.ok(!("report" in result));
      if ("report" in result) return;
      assert.equal(result.inserted, 5);

      const sku = await db.get<{ code: string }>(
        "SELECT code FROM skus WHERE tenant_id = ? AND label = ?",
        [tenantId, `${brand} 50 mg tablets`],
      );
      const prefix = brand.replace(/[^a-zA-Z0-9]/g, "").slice(0, 3).toUpperCase();
      assert.equal(sku?.code, `${prefix}-50-10T`);

      const links = await db.all<{ n: number }>(
        `SELECT COUNT(*) AS n FROM division_brands db
          JOIN divisions d ON d.id = db.division_id
         WHERE d.tenant_id = ? AND d.name = ?`,
        [tenantId, `Oncology ${rid}`],
      );
      assert.equal(Number(links[0]?.n ?? 0), 1);
    });
  });

  it("round-trips an unmodified download as updates with no errors", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await seedTenant(db);
      const buf = workbook({
        "Therapy Areas": [headers("therapy_areas"), [`Area ${rid}`, "", "active"]],
        Molecules: [headers("molecules"), [`mol${rid}`, `Area ${rid}`, "", "", "", "", "No", "", "active"]],
        Brands: [headers("brands"), [`Brand ${rid}`, `Area ${rid}`, `mol${rid}`, "", "", "active"]],
        SKUs: [headers("skus"), ["", `Brand ${rid}`, "Pack", "10 mg", "20", "Capsule", "", "", "Yes"]],
        Divisions: [headers("divisions"), [`Div ${rid}`, "", `Brand ${rid}`, "active"]],
      });
      const imported = await importCatalog(tenantId, "product_catalog", CATALOG_ORDER, buf, bindDb(db));
      assert.ok(!("report" in imported));

      const snapshot = await buildCatalogWorkbook(db, tenantId, CATALOG_ORDER, { includeData: true });
      const report = await validateCatalog(tenantId, "product_catalog", CATALOG_ORDER, snapshot, dryRun(db));
      assert.equal(report.errorRows, 0, report.rows.filter((r) => r.errors.length).map((r) => r.errors.join(" ")).join("; "));
      assert.equal(report.inserts, 0);
      assert.equal(report.updates, 5);

      const blank = await buildCatalogWorkbook(db, tenantId, CATALOG_ORDER);
      const blankWb = XLSX.read(blank, { type: "buffer" });
      assert.ok(blankWb.SheetNames.includes("Reference Lists"));
      const ta = XLSX.utils.sheet_to_json(blankWb.Sheets["Therapy Areas"], { header: 1, raw: false }) as string[][];
      assert.ok(!ta.slice(1).some((row) => String(row[0] ?? "").includes(rid)));
    });
  });

  it("rejects a molecule whose therapy area is not in this tenant or file", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await seedTenant(db);
      const report = await validateCatalog(
        tenantId,
        "molecules",
        ["molecules"],
        workbook({
          Molecules: [headers("molecules"), [`solo${rid}`, "No Such Area", "", "", "", "", "No", "", "active"]],
        }),
        dryRun(db),
      );
      assert.equal(report.errorRows, 1);
      assert.match(report.rows[0].errors[0] ?? "", /Product Catalog \(all 6 sheets\)/);
    });
  });

  it("rejects a brand whose stated therapy area disagrees with its molecule", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await seedTenant(db);
      const report = await validateCatalog(
        tenantId,
        "product_catalog",
        CATALOG_ORDER,
        workbook({
          "Therapy Areas": [
            headers("therapy_areas"),
            [`Oncology ${rid}`, "", "active"],
            [`Cardiology ${rid}`, "", "active"],
          ],
          Molecules: [headers("molecules"), [`mol${rid}`, `Oncology ${rid}`, "", "", "", "", "No", "", "active"]],
          Brands: [headers("brands"), [`Brand ${rid}`, `Cardiology ${rid}`, `mol${rid}`, "", "", "active"]],
        }),
        dryRun(db),
      );
      const brand = report.sheets.find((s) => s.sheet === "brands");
      assert.equal(brand?.errorRows, 1);
      assert.match(brand?.rows[0].errors[0] ?? "", /belongs to "Oncology/);
    });
  });

  it("generates SKU codes for numeric and alphabetic strengths and refuses a typed-in code that does not exist", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await seedTenant(db);
      await importCatalog(
        tenantId,
        "product_catalog",
        ["therapy_areas", "molecules", "brands"],
        workbook({
          "Therapy Areas": [headers("therapy_areas"), [`Area ${rid}`, "", "active"]],
          Molecules: [headers("molecules"), [`mol${rid}`, `Area ${rid}`, "", "", "", "", "No", "", "active"]],
          Brands: [headers("brands"), [`Zeta ${rid}`, "", `mol${rid}`, "", "", "active"]],
        }),
        bindDb(db),
      );

      const report = await validateCatalog(
        tenantId,
        "skus",
        ["skus"],
        workbook({
          SKUs: [
            headers("skus"),
            ["", `Zeta ${rid}`, "no digits", "strong", "few", "Tablet", "", "", "Yes"],
            ["MADE-UP-99", `Zeta ${rid}`, "typed", "10 mg", "20", "Capsule", "", "", "Yes"],
            ["", `Zeta ${rid}`, "ok pack", "12 mg", "8", "Injection", "", "", "Yes"],
            ["", `Zeta ${rid}`, "alpha strength", "AB", "10", "Injection", "", "", "Yes"],
          ],
        }),
        dryRun(db),
      );
      assert.equal(report.errorRows, 2);
      assert.equal(report.inserts, 2);
      assert.match(report.rows[0].errors.join(" "), /Cannot generate a SKU code/);
      assert.match(report.rows[1].errors.join(" "), /does not match any pack/);
      assert.equal(report.rows[2].action, "insert");
      assert.equal(report.rows[3].action, "insert");

      const imported = await importCatalog(
        tenantId,
        "skus",
        ["skus"],
        workbook({
          SKUs: [
            headers("skus"),
            ["", `Zeta ${rid}`, "alpha strength", "AB", "10", "Injection", "", "", "Yes"],
          ],
        }),
        bindDb(db),
      );
      assert.ok(!("report" in imported));

      const sku = await db.get<{ code: string }>(
        "SELECT code FROM skus WHERE tenant_id = ? AND label = ?",
        [tenantId, "alpha strength"],
      );
      assert.equal(sku?.code, `ZET-AB-10I`);
    });
  });
});
