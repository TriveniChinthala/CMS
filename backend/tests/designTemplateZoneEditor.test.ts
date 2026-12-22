import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { createDesignTemplate, getDesignTemplateZones, replaceDesignTemplateZones } from "../src/services/designTemplates.js";

// ---------------------------------------------------------------------------
// The visual zone editor always saves a template's FULL zone list in one
// call (replaceDesignTemplateZones) rather than incremental add/move/delete —
// these tests cover that it's a true replace (old zones gone, new ones in)
// and stays scoped to the right template.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
let tenantId: number;
let userId: number;

describe("replaceDesignTemplateZones", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('zone-editor-t1','zone-editor-t1') RETURNING id");
    tenantId = t.rows[0].id;
    const u = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'author@zone-editor-t1','x') RETURNING id",
      [tenantId],
    );
    userId = u.rows[0].id;
  });

  after(async () => {
    await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("saves a fresh zone list for a new blank template", async () => {
    const tdb = getTenantDb(db, tenantId);
    const template = await createDesignTemplate(tdb, {
      name: "Custom Flyer", subtypeCode: "brochure", pageWidthMm: 210, pageHeightMm: 297,
      pageCount: 1, orientation: "portrait", brandId: null, createdBy: userId,
    });

    const zones = await replaceDesignTemplateZones(tdb, template.id, [
      {
        zoneName: "headline", zoneType: "headline", pageNumber: 1, x: 10, y: 10, width: 180, height: 30,
        isEditable: true, isRequired: true, constraints: { max_chars: 60 }, defaultContent: null,
        helpText: null, mlrChecks: [275], sortOrder: 0,
      },
    ]);
    assert.equal(zones.length, 1);
    assert.equal(zones[0].zone_name, "headline");
    assert.deepEqual(zones[0].mlr_checks, [275]);
  });

  it("a second save fully replaces the first — old zones are gone", async () => {
    const tdb = getTenantDb(db, tenantId);
    const template = await createDesignTemplate(tdb, {
      name: "Custom Flyer 2", subtypeCode: "brochure", pageWidthMm: 210, pageHeightMm: 297,
      pageCount: 1, orientation: "portrait", brandId: null, createdBy: userId,
    });
    await replaceDesignTemplateZones(tdb, template.id, [
      { zoneName: "a", zoneType: "headline", pageNumber: 1, x: 0, y: 0, width: 10, height: 10, isEditable: true, isRequired: false, constraints: {}, defaultContent: null, helpText: null, mlrChecks: [], sortOrder: 0 },
      { zoneName: "b", zoneType: "body_text", pageNumber: 1, x: 0, y: 0, width: 10, height: 10, isEditable: true, isRequired: false, constraints: {}, defaultContent: null, helpText: null, mlrChecks: [], sortOrder: 1 },
    ]);
    const replaced = await replaceDesignTemplateZones(tdb, template.id, [
      { zoneName: "c", zoneType: "safety_info", pageNumber: 1, x: 0, y: 0, width: 10, height: 10, isEditable: false, isRequired: true, constraints: {}, defaultContent: null, helpText: null, mlrChecks: [], sortOrder: 0 },
    ]);
    assert.equal(replaced.length, 1);
    assert.equal(replaced[0].zone_name, "c");
    const zones = await getDesignTemplateZones(tdb, template.id);
    assert.equal(zones.length, 1);
    assert.deepEqual(zones.map((z) => z.zone_name), ["c"]);
  });

  it("rejects saving zones for a template that doesn't exist", async () => {
    const tdb = getTenantDb(db, tenantId);
    await assert.rejects(() => replaceDesignTemplateZones(tdb, 999999999, []), /not found/);
  });
});
