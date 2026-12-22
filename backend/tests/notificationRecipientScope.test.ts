import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  filterRecipientsByDocumentScope,
  scopedRoleRecipients,
  lastStageWorker,
} from "../src/services/document.js";

// ---------------------------------------------------------------------------
// Notification recipient scoping regression tests
//
// Production issue: a Research-division Emrok document sent back to Draft
// emailed every Marketing Initiator in the tenant, including users of other
// divisions who cannot even open the document. Role-wide fan-outs must be
// narrowed by the same brand / division / content-type gates as canReadNormal,
// and a send-back must reach the person who last worked the stage.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantId: number;
let researchDiv: number;
let biopharmaDiv: number;
let emrokBrand: number;
let otherBrand: number;
let miRoleId: number;
let regRoleId: number;
let miResearchA: number;
let miResearchB: number;
let miBiopharma: number;
let miDisabled: number;
let miBrandScopedOther: number;
let miNonPromoOnly: number;
let regResearch: number;
let docId: number;
let versionId: number;
let draftStage: number;
let regStage: number;
let submitTransition: number;

const doc = () => ({ brand_id: emrokBrand, division_id: researchDiv, content_type: "promotional" as const });
const sorted = (a: number[]) => [...a].sort((x, y) => x - y);

async function setGuard(enabled: 0 | 1): Promise<void> {
  await pool.query("UPDATE audit_guard SET enabled = $1 WHERE id = 1", [enabled]);
}

describe("notification recipient scoping", () => {
  before(async () => {
    await ensurePgMigrations(pool);

    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('notifscope','notifscope') RETURNING id");
    tenantId = t.rows[0].id;
    await pool.query("INSERT INTO tenant_settings (tenant_id, enforce_division_scope) VALUES ($1, 1)", [tenantId]);

    const divs = await pool.query(
      "INSERT INTO divisions (tenant_id, name, slug) VALUES ($1,'Common','common'), ($1,'Research','research'), ($1,'Biopharma','biopharma') RETURNING id",
      [tenantId],
    );
    [, researchDiv, biopharmaDiv] = divs.rows.map((r: { id: number }) => r.id);

    const brands = await pool.query(
      "INSERT INTO brands (tenant_id, name) VALUES ($1,'Emrok'), ($1,'Glaritus') RETURNING id",
      [tenantId],
    );
    [emrokBrand, otherBrand] = brands.rows.map((r: { id: number }) => r.id);

    const roles = await pool.query(
      "INSERT INTO roles (tenant_id, slug, name) VALUES ($1,'marketing-initiator','Marketing Initiator'), ($1,'regulatory-approver','Regulatory Approver') RETURNING id",
      [tenantId],
    );
    [miRoleId, regRoleId] = roles.rows.map((r: { id: number }) => r.id);
    const npRole = await pool.query(
      "INSERT INTO roles (tenant_id, slug, name, content_type_access) VALUES ($1,'mi-np','MI Non-Promo','non_promotional') RETURNING id",
      [tenantId],
    );

    const users = await pool.query(
      `INSERT INTO users (tenant_id, email, password_hash, status) VALUES
         ($1,'mi-research-a@t','x','active'),
         ($1,'mi-research-b@t','x','active'),
         ($1,'mi-biopharma@t','x','active'),
         ($1,'mi-disabled@t','x','disabled'),
         ($1,'mi-brand-other@t','x','active'),
         ($1,'mi-nonpromo@t','x','active'),
         ($1,'reg-research@t','x','active')
       RETURNING id`,
      [tenantId],
    );
    [miResearchA, miResearchB, miBiopharma, miDisabled, miBrandScopedOther, miNonPromoOnly, regResearch] =
      users.rows.map((r: { id: number }) => r.id);

    await pool.query(
      `INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES
         ($1,$2,$9,NULL), ($1,$3,$9,NULL), ($1,$4,$9,NULL), ($1,$5,$9,NULL),
         ($1,$6,$9,$11), ($1,$7,$12,NULL), ($1,$8,$10,NULL)`,
      [tenantId, miResearchA, miResearchB, miBiopharma, miDisabled, miBrandScopedOther, miNonPromoOnly, regResearch,
        miRoleId, regRoleId, JSON.stringify({ brand_ids: [otherBrand] }), npRole.rows[0].id],
    );

    for (const [uid, div] of [
      [miResearchA, researchDiv], [miResearchB, researchDiv], [miBiopharma, biopharmaDiv],
      [miDisabled, researchDiv], [miBrandScopedOther, researchDiv], [miNonPromoOnly, researchDiv],
      [regResearch, researchDiv],
    ] as const) {
      await pool.query("INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES ($1,$2,$3)", [tenantId, uid, div]);
    }

    const ot = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1,'Promo','promo','P') RETURNING id",
      [tenantId],
    );
    const lc = await pool.query(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug) VALUES ($1,$2,'LC','lc') RETURNING id",
      [tenantId, ot.rows[0].id],
    );
    const stages = await pool.query(
      "INSERT INTO stages (tenant_id, lifecycle_id, name, slug, owner_role_id) VALUES ($1,$2,'Draft','draft',$3), ($1,$2,'Regulatory','reg',$4) RETURNING id",
      [tenantId, lc.rows[0].id, miRoleId, regRoleId],
    );
    [draftStage, regStage] = stages.rows.map((r: { id: number }) => r.id);
    const tr = await pool.query(
      "INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label) VALUES ($1,$2,$3,$4,'Submit') RETURNING id",
      [tenantId, lc.rows[0].id, draftStage, regStage],
    );
    submitTransition = tr.rows[0].id;
    const d = await pool.query(
      `INSERT INTO documents (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
         created_by, brand_id, division_id)
       VALUES ($1,$2,$3,'P-1','Emrok LBL',$4,$5,$6,$7) RETURNING id`,
      [tenantId, ot.rows[0].id, lc.rows[0].id, draftStage, miResearchA, emrokBrand, researchDiv],
    );
    docId = d.rows[0].id;
    const dv = await pool.query(
      "INSERT INTO document_versions (tenant_id, document_id, version_number, data_json, created_by) VALUES ($1,$2,1,'{}',$3) RETURNING id",
      [tenantId, docId, miResearchA],
    );
    versionId = dv.rows[0].id;
  });

  after(async () => {
    await setGuard(0);
    try {
      await pool.query("DELETE FROM document_transitions WHERE tenant_id = $1", [tenantId]);
    } finally {
      await setGuard(1);
    }
    for (const table of [
      "document_versions", "documents", "transitions", "stages", "lifecycles", "object_types",
      "user_divisions", "user_roles", "users", "roles", "brands", "divisions", "tenant_settings",
    ]) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end().catch(() => undefined);
  });

  it("scopedRoleRecipients keeps only active role holders who can see the document", async () => {
    const tdb = getTenantDb(db, tenantId);
    const ids = await scopedRoleRecipients(tdb, doc(), miRoleId);
    // Excluded: other division, disabled, brand-scoped to another brand.
    assert.deepEqual(sorted(ids), sorted([miResearchA, miResearchB]));
  });

  it("users whose roles only grant the other content type are excluded", async () => {
    const tdb = getTenantDb(db, tenantId);
    const ids = await filterRecipientsByDocumentScope(tdb, doc(), [miNonPromoOnly, miResearchA]);
    assert.deepEqual(ids, [miResearchA]);
  });

  it("other-division users are excluded (the production Biopharma/Research case)", async () => {
    const tdb = getTenantDb(db, tenantId);
    const ids = await filterRecipientsByDocumentScope(tdb, doc(), [miBiopharma, miResearchA]);
    assert.deepEqual(ids, [miResearchA]);
  });

  it("a document with no division (Common) is visible to every division", async () => {
    const tdb = getTenantDb(db, tenantId);
    const ids = await filterRecipientsByDocumentScope(
      tdb, { brand_id: emrokBrand, division_id: null, content_type: "promotional" }, [miBiopharma, miResearchA],
    );
    assert.deepEqual(sorted(ids), sorted([miBiopharma, miResearchA]));
  });

  it("returns no one for a null role and de-duplicates ids", async () => {
    const tdb = getTenantDb(db, tenantId);
    assert.deepEqual(await scopedRoleRecipients(tdb, doc(), null), []);
    assert.deepEqual(await filterRecipientsByDocumentScope(tdb, doc(), [miResearchA, miResearchA, null]), [miResearchA]);
  });

  it("lastStageWorker is null before the document ever left the stage", async () => {
    const tdb = getTenantDb(db, tenantId);
    assert.equal(await lastStageWorker(tdb, docId, draftStage), null);
  });

  it("lastStageWorker returns whoever most recently moved the document out of the stage", async () => {
    const tdb = getTenantDb(db, tenantId);
    const insert = (by: number, at: string) =>
      pool.query(
        `INSERT INTO document_transitions (tenant_id, document_id, document_version_id, transition_id,
           from_stage_id, to_stage_id, performed_by, performed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [tenantId, docId, versionId, submitTransition, draftStage, regStage, by, at],
      );
    await insert(miResearchA, "2026-10-01 09:00:00");
    await insert(miResearchB, "2026-10-02 09:00:00");
    assert.equal(await lastStageWorker(tdb, docId, draftStage), miResearchB);
    // Nothing has left the Regulatory stage yet.
    assert.equal(await lastStageWorker(tdb, docId, regStage), null);
  });

  it("lastStageWorker skips a worker who has since been disabled", async () => {
    const tdb = getTenantDb(db, tenantId);
    await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [miResearchB]);
    try {
      assert.equal(await lastStageWorker(tdb, docId, draftStage), miResearchA);
    } finally {
      await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [miResearchB]);
    }
  });
});
