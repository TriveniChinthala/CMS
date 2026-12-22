import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { reviewSubmitContext } from "../src/services/crmEmailDocument.js";

/**
 * An Approved Email without documents starts its review document from its own Product Master SKU and language, so the
 * author does not type brand, molecule, therapy, SKU, country, language and channel again in the submit dialog.
 */
describe("review document details for an email without documents", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let objectTypeId: number;
  let skuId: number;
  let ids: { therapy: number; molecule: number; brand: number; email: number; division: number };

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    const tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Prefill Pharma', 'prefill-pharma') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    objectTypeId = (await tdb.get<{ id: number }>(
      "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES ('Promotional Material', 'promotional-material', 'PM', 'promotional') RETURNING id",
    ))!.id;
    const fields: Array<[string, string, string]> = [
      ["therapy", "therapy_area_picker", "{}"],
      ["moelcule", "molecule_picker", "{}"],
      ["brand", "brand_picker", "{}"],
      ["sku", "sku_picker", "{}"],
      ["country", "country_multi_picker", "{}"],
      ["language", "language_picker", "{}"],
      ["channel", "channel_picker", JSON.stringify({ choices: ["Field Detailing", "Email", "Web"] })],
      ["audience", "audience_picker", JSON.stringify({ choices: ["HCP", "Patient"] })],
      ["start-date", "date", "{}"],
      ["end-date", "date", "{}"],
    ];
    for (const [slug, type, config] of fields) {
      await tdb.run(
        "INSERT INTO field_definitions (object_type_id, name, slug, field_type, config_json) VALUES (?, ?, ?, ?, ?)",
        [objectTypeId, slug, slug, type, config],
      );
    }
    const therapy = (await tdb.get<{ id: number }>("INSERT INTO therapy_areas (name) VALUES ('Anti-Infectives') RETURNING id"))!.id;
    const molecule = (await tdb.get<{ id: number }>(
      "INSERT INTO molecules (inn_name, therapy_area_id) VALUES ('Zidebactam + Cefepime', ?) RETURNING id", [therapy],
    ))!.id;
    const brand = (await tdb.get<{ id: number }>(
      "INSERT INTO brands (name, molecule_id, registered_countries) VALUES ('Zaynich', ?, ?) RETURNING id", [molecule, JSON.stringify(["IND"])],
    ))!.id;
    skuId = (await tdb.get<{ id: number }>(
      "INSERT INTO skus (brand_id, code, label, is_active) VALUES (?, 'ZAY-3-01P', 'Zaynich 3g Injection', 1) RETURNING id", [brand],
    ))!.id;
    await tdb.run("INSERT INTO languages (name, slug) VALUES ('English', 'english')");
    const email = (await tdb.get<{ id: number }>("INSERT INTO methods_of_delivery (name, slug) VALUES ('Email', 'email') RETURNING id"))!.id;
    await tdb.run("INSERT INTO methods_of_delivery (name, slug) VALUES ('Print', 'print')");
    const division = (await tdb.get<{ id: number }>("INSERT INTO divisions (name, slug) VALUES ('Critical Care', 'critical-care') RETURNING id"))!.id;
    await tdb.run("INSERT INTO divisions (name, slug) VALUES ('Primary Care', 'primary-care')");
    await tdb.run("INSERT INTO division_brands (division_id, brand_id) VALUES (?, ?)", [division, brand]);
    ids = { therapy, molecule, brand, email, division };
  });

  it("fills brand, molecule, therapy, SKU, country, language, channel, the Email method and the division from the SKU", async () => {
    const ctx = await reviewSubmitContext(tdb, { objectTypeId, skuId, language: "English" });
    assert.deepEqual(ctx.prefill, {
      therapy: ids.therapy,
      moelcule: ids.molecule,
      brand: ids.brand,
      sku: [skuId],
      country: ["IND"],
      language: ["english"],
      channel: "Email",
      // Approved Email goes to HCPs; it starts today. The end date is the author's call.
      audience: "HCP",
      "start-date": new Date().toISOString().slice(0, 10),
    });
    assert.deepEqual(ctx.prefillDetails.methodIds, [ids.email]);
    // The brand picker lists a division's brands: the brand's one division is chosen too.
    assert.equal(ctx.prefillDetails.divisionId, ids.division);
  });

  it("fills nothing for an inactive SKU", async () => {
    await tdb.run("UPDATE skus SET is_active = 0 WHERE id = ?", [skuId]);
    const ctx = await reviewSubmitContext(tdb, { objectTypeId, skuId, language: "English" });
    assert.deepEqual(ctx.prefill, { audience: "HCP", "start-date": new Date().toISOString().slice(0, 10) });
  });

  it("does not guess the audience when several HCP audiences are offered", async () => {
    await tdb.run(
      "UPDATE field_definitions SET config_json = ? WHERE slug = 'audience'",
      [JSON.stringify({ choices: ["HCP-Specialist", "HCP-GP", "Patient"] })],
    );
    const ctx = await reviewSubmitContext(tdb, { objectTypeId, skuId, language: "English" });
    assert.equal("audience" in ctx.prefill, false);
  });
});
