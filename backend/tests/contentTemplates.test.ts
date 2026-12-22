import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  createTemplate, getTemplate, updateTemplate, deleteTemplate, listTemplates,
  renderTemplateToContent, renderTemplateToPdf,
} from "../src/services/contentTemplates.js";

// ---------------------------------------------------------------------------
// Phase 4 — template CRUD (tenant-scoped) + Fabric JSON -> pdfmake translation.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;
let user1Id: number;

describe("content templates", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('tpl-t1','tpl-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('tpl-t2','tpl-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
    const u1 = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'author@tpl-t1','x') RETURNING id",
      [tenant1Id],
    );
    user1Id = u1.rows[0].id;
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM content_templates WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("creates, lists (tenant-scoped), updates and deletes a template", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const tdb2 = getTenantDb(db, tenant2Id);

    const created = await createTemplate(tdb1, {
      name: "Leave Behind v1", brandId: null, canvasWidth: 800, canvasHeight: 1000, createdBy: user1Id,
    });
    assert.equal(created.name, "Leave Behind v1");

    const list1 = await listTemplates(tdb1);
    const list2 = await listTemplates(tdb2);
    assert.ok(list1.some((t) => t.id === created.id));
    assert.ok(!list2.some((t) => t.id === created.id));

    const updated = await updateTemplate(tdb1, created.id, {
      name: "Leave Behind v2",
      canvasJson: { objects: [{ type: "textbox", left: 10, top: 20, text: "Hello {{brand_name}}", fontSize: 24 }] },
    });
    assert.equal(updated?.name, "Leave Behind v2");

    const fetched = await getTemplate(tdb1, created.id);
    assert.equal((fetched?.canvas_json as { objects: unknown[] }).objects.length, 1);

    // A different tenant's handle can't see or delete it (tenantDb scoping).
    assert.equal(await getTemplate(tdb2, created.id), undefined);
    assert.equal(await deleteTemplate(tdb2, created.id), false);

    assert.equal(await deleteTemplate(tdb1, created.id), true);
    assert.equal(await getTemplate(tdb1, created.id), undefined);
  });

  it("translates fabric textbox/rect objects into pdfmake content with field substitution", () => {
    const content = renderTemplateToContent(
      {
        canvas_json: {
          objects: [
            { type: "textbox", left: 10, top: 20, text: "Hello {{brand_name}}!", fontSize: 24, fill: "#111827" },
            { type: "rect", left: 0, top: 0, width: 100, height: 50, fill: "#e5e7eb" },
            { type: "image", left: 0, top: 0 }, // unsupported type — must be skipped, not throw
          ],
        },
      },
      { brand_name: "Xelora" },
    );
    assert.equal(content.length, 2);
    assert.deepEqual((content[0] as { text: string }).text, "Hello Xelora!");
  });

  it("renders a template to actual PDF bytes", async () => {
    const bytes = await renderTemplateToPdf({
      canvas_width: 400,
      canvas_height: 300,
      canvas_json: { objects: [{ type: "textbox", left: 10, top: 10, text: "Test", fontSize: 20 }] },
    });
    assert.ok(bytes.length > 0);
    // %PDF magic header
    assert.equal(Buffer.from(bytes.slice(0, 4)).toString("ascii"), "%PDF");
  });
});
