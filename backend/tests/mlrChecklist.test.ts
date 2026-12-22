import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  getChecklistForDocument, updateCheckResult, bulkUpdateCheckResults, getMlrSummary, runRuleBasedPreCheck,
} from "../src/services/mlrChecklist.js";

// ---------------------------------------------------------------------------
// Section C — MLR 484-item checklist: per-document resolution via the
// document's content_taxonomy subtype -> mlr_checklist_profiles -> items,
// check-result tracking, and the summary rollup.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;
let userId: number;
let documentId: number;
let itemPassId: number;
let itemFailId: number;
let ruleBasedItemId: number;

describe("MLR checklist", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('mlr-t1','mlr-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('mlr-t2','mlr-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;

    const u = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'reviewer@mlr-t1','x') RETURNING id",
      [tenant1Id],
    );
    userId = u.rows[0].id;

    const ot = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ($1,'Promo','promo-mlr','MLR',24,0) RETURNING id",
      [tenant1Id],
    );
    const lc = await pool.query(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active) VALUES ($1,$2,'Std','std-mlr',1,1) RETURNING id",
      [tenant1Id, ot.rows[0].id],
    );
    const stage = await pool.query(
      `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
       VALUES ($1,$2,'Draft','draft-mlr',1,0,0,0,0) RETURNING id`,
      [tenant1Id, lc.rows[0].id],
    );

    const taxonomy = await pool.query(
      "INSERT INTO content_taxonomy (tenant_id, type_code, type_label, display_order) VALUES ($1,'test_email','Test Email',1) RETURNING id",
      [tenant1Id],
    );

    const items = await pool.query(
      `INSERT INTO mlr_checklist_items (tenant_id, item_number, review_area, section, sub_section, checklist_item, needs_ground_truth, validation_type, priority)
       VALUES
         ($1, 9001, 'Medical', 'Test Section', 'Test Sub', 'Is the claim substantiated?', 1, 'GROUND TRUTH-DEPENDENT', 'MEDIUM'),
         ($1, 9002, 'Legal', 'Test Section', 'Test Sub', 'Is copyright cleared?', 0, 'GROUND TRUTH-DEPENDENT', 'MEDIUM'),
         ($1, 9003, 'Legal', 'Test Section', 'Test Sub', 'Does the material include the company trademark symbol?', 0, 'RULE-BASED', 'LOW')
       RETURNING id`,
      [tenant1Id],
    );
    [itemPassId, itemFailId, ruleBasedItemId] = items.rows.map((r: { id: number }) => r.id);

    await pool.query(
      "INSERT INTO mlr_checklist_profiles (tenant_id, subtype_code, checklist_item_ids) VALUES ($1,'test_email',$2)",
      [tenant1Id, JSON.stringify([itemPassId, itemFailId, ruleBasedItemId])],
    );

    const doc = await pool.query(
      `INSERT INTO documents
         (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
          document_type_id, content_type, created_at, updated_at, needs_re_review, expiry_notified_days, is_expired, version_number)
       VALUES ($1,$2,$3,'MLR-1','Test Doc',$4,$5,$6,'promotional','2026-01-01','2026-01-01',0,0,0,1)
       RETURNING id`,
      [tenant1Id, ot.rows[0].id, lc.rows[0].id, stage.rows[0].id, userId, taxonomy.rows[0].id],
    );
    documentId = doc.rows[0].id;
  });

  after(async () => {
    await pool.end();
  });

  it("resolves the checklist for a document via its content-taxonomy subtype's profile", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const entries = await getChecklistForDocument(tdb1, documentId);
    assert.equal(entries.length, 3);
    assert.ok(entries.every((e) => e.result.status === "not_checked"));
  });

  it("tenant isolation: a document from another tenant is not visible", async () => {
    const tdb2 = getTenantDb(db, tenant2Id);
    await assert.rejects(() => getChecklistForDocument(tdb2, documentId), /not found/);
  });

  it("updateCheckResult records status + reviewer, then the summary reflects it", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    await updateCheckResult(tdb1, documentId, itemPassId, { status: "pass", checkedBy: userId });
    await updateCheckResult(tdb1, documentId, itemFailId, { status: "fail", notes: "Missing (R) mark", checkedBy: userId });

    const entries = await getChecklistForDocument(tdb1, documentId);
    const passEntry = entries.find((e) => e.id === itemPassId)!;
    const failEntry = entries.find((e) => e.id === itemFailId)!;
    assert.equal(passEntry.result.status, "pass");
    assert.equal(passEntry.result.checked_by, userId);
    assert.equal(failEntry.result.status, "fail");
    assert.equal(failEntry.result.notes, "Missing (R) mark");

    const summary = await getMlrSummary(tdb1, documentId);
    assert.equal(summary.total_applicable, 3);
    assert.equal(summary.checked, 2);
    assert.equal(summary.passed, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.not_checked, 1);
    assert.equal(summary.by_area.Legal.total, 2);
    assert.equal(summary.by_area.Legal.failed, 1);
  });

  it("updateCheckResult is idempotent per (document, item) — re-checking updates, not duplicates", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    await updateCheckResult(tdb1, documentId, itemPassId, { status: "waived", checkedBy: userId });
    const entries = await getChecklistForDocument(tdb1, documentId);
    assert.equal(entries.find((e) => e.id === itemPassId)!.result.status, "waived");
    // Reset for later tests.
    await updateCheckResult(tdb1, documentId, itemPassId, { status: "pass", checkedBy: userId });
  });

  it("bulkUpdateCheckResults applies multiple statuses in one call", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    await bulkUpdateCheckResults(tdb1, documentId, [
      { itemId: itemFailId, status: "na" },
      { itemId: ruleBasedItemId, status: "pass" },
    ], userId);
    const entries = await getChecklistForDocument(tdb1, documentId);
    assert.equal(entries.find((e) => e.id === itemFailId)!.result.status, "na");
    assert.equal(entries.find((e) => e.id === ruleBasedItemId)!.result.status, "pass");
  });

  it("runRuleBasedPreCheck only annotates not_checked RULE-BASED items, never sets a status", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    // itemFailId/ruleBasedItemId are already checked (na/pass) from the bulk
    // update above, so reset one RULE-BASED item back to not_checked first.
    await updateCheckResult(tdb1, documentId, ruleBasedItemId, { status: "not_checked", checkedBy: userId });
    const suggested = await runRuleBasedPreCheck(tdb1, documentId);
    assert.equal(suggested, 1); // only the RULE-BASED item qualifies
    const entries = await getChecklistForDocument(tdb1, documentId);
    const ruleEntry = entries.find((e) => e.id === ruleBasedItemId)!;
    assert.equal(ruleEntry.result.status, "not_checked"); // still unchecked
    assert.ok(ruleEntry.result.ai_suggestion?.includes("Rule-based check"));
  });
});
