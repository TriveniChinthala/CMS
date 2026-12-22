import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  listDesignTemplates, getDesignTemplateWithZones, getDesignTemplateZones, duplicateDesignTemplate,
} from "../src/services/designTemplates.js";

// ---------------------------------------------------------------------------
// Section B — design template browsing + duplication.
//   design_template_zones has no tenant_id column (see migration 037), so
//   the key thing to verify is that zone access is gated by a tenant-scoped
//   template lookup, not by the zones table itself.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;
let user1Id: number;
let brand1Id: number;
let templateId: number;

describe("design templates", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('dt-t1','dt-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('dt-t2','dt-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
    const u1 = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'author@dt-t1','x') RETURNING id",
      [tenant1Id],
    );
    user1Id = u1.rows[0].id;
    const b1 = await pool.query("INSERT INTO brands (tenant_id, name) VALUES ($1,'DTBrand') RETURNING id", [tenant1Id]);
    brand1Id = b1.rows[0].id;

    const tpl = await pool.query(
      "INSERT INTO design_templates (tenant_id, name, subtype_code, page_width_mm, page_height_mm) VALUES ($1,'Test Email','email',600,900) RETURNING id",
      [tenant1Id],
    );
    templateId = tpl.rows[0].id;
    await pool.query(
      `INSERT INTO design_template_zones (template_id, zone_name, zone_type, page_number, x, y, width, height)
       VALUES ($1, 'headline', 'headline', 1, 0, 0, 100, 20), ($1, 'body_text', 'body_text', 1, 0, 20, 100, 80)`,
      [templateId],
    );
  });

  after(async () => {
    await pool.query("DELETE FROM design_template_zones WHERE template_id = $1", [templateId]);
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM design_templates WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM brands WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("lists templates scoped to the tenant, filterable by subtype", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const tdb2 = getTenantDb(db, tenant2Id);
    const all1 = await listDesignTemplates(tdb1);
    assert.ok(all1.some((t) => t.id === templateId));
    assert.equal((await listDesignTemplates(tdb2)).length, 0);
    assert.equal((await listDesignTemplates(tdb1, { subtypeCode: "brochure" })).length, 0);
  });

  it("returns a template with its zones", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const result = await getDesignTemplateWithZones(tdb1, templateId);
    assert.equal(result?.template.id, templateId);
    assert.equal(result?.zones.length, 2);
    assert.deepEqual(result?.zones.map((z) => z.zone_name).sort(), ["body_text", "headline"]);
  });

  it("a template belonging to another tenant is invisible, including its zones", async () => {
    const tdb2 = getTenantDb(db, tenant2Id);
    assert.equal(await getDesignTemplateWithZones(tdb2, templateId), undefined);
    // getDesignTemplateZones alone must also refuse — it does its own
    // ownership check rather than trusting the caller already did one.
    assert.deepEqual(await getDesignTemplateZones(tdb2, templateId), []);
  });

  it("duplicating a template for a brand copies all zones into a new template", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const copy = await duplicateDesignTemplate(tdb1, templateId, { brandId: brand1Id, name: "Brand Email", createdBy: user1Id });
    assert.equal(copy?.template.brand_id, brand1Id);
    assert.equal(copy?.template.name, "Brand Email");
    assert.equal(copy?.zones.length, 2);
    assert.notEqual(copy?.template.id, templateId);
  });
});
