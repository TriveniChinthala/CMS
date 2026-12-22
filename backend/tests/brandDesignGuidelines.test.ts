import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  getBrandGuidelines, createBrandGuidelines, updateBrandGuidelines, deleteBrandGuidelines, listBrandGuidelines,
} from "../src/services/brandDesignGuidelines.js";

// ---------------------------------------------------------------------------
// Section B — Brand Guidelines Engine.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;
let brand1Id: number;

describe("brand design guidelines", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('bdg-t1','bdg-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('bdg-t2','bdg-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
    const b1 = await pool.query("INSERT INTO brands (tenant_id, name) VALUES ($1,'BDGBrand') RETURNING id", [tenant1Id]);
    brand1Id = b1.rows[0].id;
    // Tenant-wide defaults, same as migration 037 seeds for real tenants.
    await pool.query("INSERT INTO brand_design_guidelines (tenant_id, brand_id) VALUES ($1, NULL), ($2, NULL)", [tenant1Id, tenant2Id]);
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM brand_design_guidelines WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM brands WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("returns the tenant-wide default when brandId is null/0", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const def = await getBrandGuidelines(tdb1, null);
    assert.equal(def?.brand_id, null);
    assert.equal(def?.primary_color, "#0B2545");
  });

  it("creates brand-specific guidelines inheriting the tenant default, then updates them", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const created = await createBrandGuidelines(tdb1, brand1Id, { primaryColor: "#FF0000" });
    assert.equal(created.brand_id, brand1Id);
    assert.equal(created.primary_color, "#FF0000");
    assert.equal(created.secondary_color, "#13A89E"); // inherited from default

    const updated = await updateBrandGuidelines(tdb1, brand1Id, { secondaryColor: "#00FF00", approvedFonts: ["Helvetica"] });
    assert.equal(updated?.secondary_color, "#00FF00");
    assert.deepEqual(updated?.approved_fonts, ["Helvetica"]);
    assert.equal(updated?.primary_color, "#FF0000"); // untouched fields preserved
  });

  it("rejects creating guidelines twice for the same brand", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    await assert.rejects(() => createBrandGuidelines(tdb1, brand1Id, {}), /guidelines_already_exist/);
  });

  it("cannot delete the tenant-wide default", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    await assert.rejects(() => deleteBrandGuidelines(tdb1, 0), /cannot_delete_default/);
  });

  it("tenant-scopes the guidelines list (tenant2 cannot see tenant1's brand row)", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const tdb2 = getTenantDb(db, tenant2Id);
    const list1 = await listBrandGuidelines(tdb1);
    const list2 = await listBrandGuidelines(tdb2);
    assert.ok(list1.some((g) => g.brand_id === brand1Id));
    assert.ok(!list2.some((g) => g.brand_id === brand1Id));
    assert.equal(list2.length, 1); // only its own default
  });

  it("deleting a brand's guidelines works and getBrandGuidelines then falls through to nothing", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    assert.equal(await deleteBrandGuidelines(tdb1, brand1Id), true);
    assert.equal(await getBrandGuidelines(tdb1, brand1Id), undefined);
  });
});
