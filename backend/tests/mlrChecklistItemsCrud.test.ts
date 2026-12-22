import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  createChecklistItem, updateChecklistItem, deleteChecklistItem, listChecklistItems, getChecklistItem,
} from "../src/services/mlrChecklist.js";

// ---------------------------------------------------------------------------
// MLR checklist items are no longer seed-only — this is the admin CRUD that
// lets a tenant add a local-market check, edit wording, or deactivate an
// item without a migration.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
let tenantId: number;

describe("MLR checklist item CRUD", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('mlr-crud-t1','mlr-crud-t1') RETURNING id");
    tenantId = t.rows[0].id;
  });

  after(async () => {
    await pool.query("DELETE FROM mlr_checklist_items WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("auto-numbers a new item past any existing max (e.g. the 484-item seed)", async () => {
    const tdb = getTenantDb(db, tenantId);
    // No seed here (fresh tenant created after migration ran) — starts at 1.
    const first = await createChecklistItem(tdb, {
      reviewArea: "Medical", section: "18. Local Market", subSection: "18.1 Language",
      checklistItem: "Is the material in the local official language?",
      needsGroundTruth: false, validationType: "RULE-BASED", priority: "MEDIUM",
    });
    assert.equal(first.item_number, 1);
    const second = await createChecklistItem(tdb, {
      reviewArea: "Legal", section: "19. Local", subSection: "19.1",
      checklistItem: "second", needsGroundTruth: false, validationType: "RULE-BASED", priority: "LOW",
    });
    assert.equal(second.item_number, 2);
  });

  it("updates wording and priority without touching other fields", async () => {
    const tdb = getTenantDb(db, tenantId);
    const [item] = await listChecklistItems(tdb, { reviewArea: "Medical" });
    const updated = await updateChecklistItem(tdb, item.id, { checklistItem: "Revised wording", priority: "HIGH" });
    assert.equal(updated?.checklist_item, "Revised wording");
    assert.equal(updated?.priority, "HIGH");
    assert.equal(updated?.section, item.section);
  });

  it("deactivating an item hides it from the default (active-only) listing but not from includeInactive", async () => {
    const tdb = getTenantDb(db, tenantId);
    const [item] = await listChecklistItems(tdb, { reviewArea: "Medical" });
    await updateChecklistItem(tdb, item.id, { isActive: false });
    assert.equal((await listChecklistItems(tdb, { reviewArea: "Medical" })).length, 0);
    const all = await listChecklistItems(tdb, { reviewArea: "Medical", includeInactive: true });
    assert.equal(all.length, 1);
    assert.equal(all[0].is_active, 0);
  });

  it("deletes an item", async () => {
    const tdb = getTenantDb(db, tenantId);
    const items = await listChecklistItems(tdb, { includeInactive: true });
    const target = items.find((i) => i.review_area === "Legal")!;
    assert.equal(await deleteChecklistItem(tdb, target.id), true);
    assert.equal(await getChecklistItem(tdb, target.id), undefined);
  });
});
