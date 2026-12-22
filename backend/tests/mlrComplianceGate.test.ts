import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { performTransition } from "../src/services/document.js";
import { mlrGateUnchecked, mlrGateMessage, updateCheckResult } from "../src/services/mlrChecklist.js";

// CMS-289 MLR compliance gate: a stage with requires_mlr_checklist_complete
// refuses a forward move out of it while items in its review areas are
// unchecked. Driven through performTransition, same as the other stage gates.

const pool = new pg.Pool({ connectionString: TEST_URL, max: 8, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
const rid = Math.random().toString(36).slice(2, 8);

let tdb: TenantDb;
let tenantId: number;
let userId: number;
let objectTypeId: number;
let lifecycleId: number;
let taxonomyId: number;
let stages: { intake: number; legal: number; open: number; next: number };
let tr: { legalForward: number; legalBack: number; openForward: number };
let items: { medical: number; legal1: number; legal2: number };
let seq = 0;

async function makeDoc(stageId: number): Promise<number> {
  seq += 1;
  const id = Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
                            document_type_id, content_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'non_promotional')`,
    [objectTypeId, lifecycleId, `GAT-${rid}-${seq}`, `Gate doc ${seq}`, stageId, userId, taxonomyId],
  )).lastInsertRowid);
  const v = Number((await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{}', ?)`,
    [id, userId],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [v, id]);
  return id;
}

const move = (documentId: number, transitionId: number) =>
  performTransition(db, tenantId, userId, { documentId, transitionId, assignedUserId: userId });

const stageOf = async (documentId: number) =>
  (await tdb.get<{ current_stage_id: number }>("SELECT current_stage_id FROM documents WHERE id = ?", [documentId]))!
    .current_stage_id;

before(async () => {
  await ensurePgMigrations(pool);
  tenantId = (await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [`gate-${rid}`])).rows[0].id;
  tdb = getTenantDb(db, tenantId);
  const roleId = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Reviewer', ?, '', 0)", [`rev-${rid}`],
  )).lastInsertRowid);
  userId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', 'Rae Reviewer', 'active')", [`r@gate-${rid}.test`],
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
  objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ('Promo', ?, 'GAT', 24, 0)",
    [`promo-${rid}`],
  )).lastInsertRowid);
  lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', ?, 1, 1)", [objectTypeId, `std-${rid}`],
  )).lastInsertRowid);

  const stage = async (name: string, order: number, legal: 0 | 1, gate: 0 | 1) => Number((await tdb.run(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry,
                         is_legal_review, requires_mlr_checklist_complete)
     VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`,
    [lifecycleId, name, `${name.toLowerCase().replace(/ /g, "-")}-${rid}`, order, roleId, legal, gate],
  )).lastInsertRowid);
  // order_index 0 is a placeholder: leaving the initial stage carries the
  // unrelated CMS-79 asset/claim rule, which would fire before this gate.
  stages = {
    intake: await stage("Intake", 0, 0, 0),
    legal: await stage("Legal Review", 1, 1, 1),
    open: await stage("Ungated Review", 2, 0, 0),
    next: await stage("Approved", 3, 0, 0),
  };
  const txn = async (from: number, to: number, type: "forward" | "send_back") => Number((await tdb.run(
    `INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
                              required_role_id, require_comment, require_esignature)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
    [lifecycleId, from, to, type, type, roleId],
  )).lastInsertRowid);
  tr = {
    legalForward: await txn(stages.legal, stages.next, "forward"),
    legalBack: await txn(stages.legal, stages.intake, "send_back"),
    openForward: await txn(stages.open, stages.next, "forward"),
  };

  taxonomyId = Number((await tdb.run(
    "INSERT INTO content_taxonomy (type_code, type_label, display_order) VALUES (?, 'Gate Email', 1)", [`gate_email_${rid}`],
  )).lastInsertRowid);
  const item = async (n: number, area: string) => Number((await tdb.run(
    `INSERT INTO mlr_checklist_items (item_number, review_area, section, sub_section, checklist_item, needs_ground_truth, validation_type, priority)
     VALUES (?, ?, 'S', 'SS', ?, 0, 'RULE-BASED', 'LOW')`,
    [n, area, `${area} item ${n}`],
  )).lastInsertRowid);
  items = { medical: await item(9101, "Medical"), legal1: await item(9102, "Legal"), legal2: await item(9103, "Legal") };
  await tdb.run(
    "INSERT INTO mlr_checklist_profiles (subtype_code, checklist_item_ids) VALUES (?, ?)",
    [`gate_email_${rid}`, JSON.stringify(Object.values(items))],
  );
});

after(async () => { await pool.end(); });

describe("MLR compliance gate (CMS-289)", () => {
  it("is off by default on a stage that does not ask for it", async () => {
    const s = await tdb.get<{ requires_mlr_checklist_complete: number }>(
      "SELECT requires_mlr_checklist_complete FROM stages WHERE id = ?", [stages.open],
    );
    assert.equal(s!.requires_mlr_checklist_complete, 0);
    const doc = await makeDoc(stages.open);
    await move(doc, tr.openForward);
    assert.equal(await stageOf(doc), stages.next, "an ungated stage moves on with every item unchecked");
  });

  it("blocks a forward move out of a gated stage while its area has unchecked items", async () => {
    const doc = await makeDoc(stages.legal);
    await assert.rejects(move(doc, tr.legalForward), /MLR checklist incomplete: Legal 2 unchecked\./);
    assert.equal(await stageOf(doc), stages.legal, "the document did not move");
  });

  it("never gates a send-back", async () => {
    const doc = await makeDoc(stages.legal);
    await move(doc, tr.legalBack);
    assert.equal(await stageOf(doc), stages.intake);
  });

  it("lets the document through once the stage's own area is checked; fail and n/a count as checked", async () => {
    const doc = await makeDoc(stages.legal);
    await updateCheckResult(tdb, doc, items.legal1, { status: "fail", checkedBy: userId });
    await assert.rejects(move(doc, tr.legalForward), /Legal 1 unchecked/);
    await updateCheckResult(tdb, doc, items.legal2, { status: "na", checkedBy: userId });
    // Medical is still unchecked, but this stage only reviews Legal.
    await move(doc, tr.legalForward);
    assert.equal(await stageOf(doc), stages.next);
  });

  it("covers every area on a gated stage with no review flags", async () => {
    const doc = await makeDoc(stages.open);
    const all = { is_medical_review: 0, is_legal_review: 0, is_regulatory_review: 0 };
    assert.deepEqual((await mlrGateUnchecked(tdb, doc, all)).map((a) => a.area).sort(), ["Legal", "Medical"]);
  });

  it("names each open area in the refusal message", () => {
    assert.match(
      mlrGateMessage([{ area: "Medical", unchecked: 12 }, { area: "Legal", unchecked: 3 }]),
      /^MLR checklist incomplete: Medical 12 unchecked, Legal 3 unchecked\./,
    );
  });
});
