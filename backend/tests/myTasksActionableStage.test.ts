import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { ACTIONABLE_STAGE_SQL } from "../src/routes/my-tasks.js";

// ---------------------------------------------------------------------------
// Production issue: documents already approved by Legal & Compliance stayed
// in that approver's My Tasks, because the "Approved Promotional" stage is
// owned by the same role (so they can Withdraw) and My Tasks listed every
// document whose current stage the user's role owns. Approval-issuing stages
// and terminal stages must not produce tasks.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantId: number;
let roleId: number;
const docByStage: Record<string, number> = {};

describe("My Tasks actionable-stage predicate", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('mytasks-actionable','mytasks-actionable') RETURNING id");
    tenantId = t.rows[0].id;
    const r = await pool.query(
      "INSERT INTO roles (tenant_id, slug, name) VALUES ($1,'lc-approver','Legal & Compliance Approver') RETURNING id",
      [tenantId],
    );
    roleId = r.rows[0].id;
    const u = await pool.query("INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'lc@t','x') RETURNING id", [tenantId]);
    const ot = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1,'Promo','promo','P') RETURNING id",
      [tenantId],
    );
    const lc = await pool.query(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug) VALUES ($1,$2,'LC','lc') RETURNING id",
      [tenantId, ot.rows[0].id],
    );
    // Mirrors the Wockhardt promotional lifecycle: the L&C role owns both its
    // review stage and the approved stage; Withdrawn has no way out.
    const st = await pool.query(
      `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, owner_role_id, issues_approval_code) VALUES
         ($1,$2,'Legal & Compliance Approval','lc-review',$3,0),
         ($1,$2,'Approved Promotional','approved',$3,1),
         ($1,$2,'Withdrawn','withdrawn',$3,0)
       RETURNING id`,
      [tenantId, lc.rows[0].id, roleId],
    );
    const [review, approved, withdrawn] = st.rows.map((x: { id: number }) => x.id);
    await pool.query(
      `INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label) VALUES
         ($1,$2,$3,$4,'Approved for Distribution'), ($1,$2,$4,$5,'Withdraw')`,
      [tenantId, lc.rows[0].id, review, approved, withdrawn],
    );
    for (const [key, stageId] of [["review", review], ["approved", approved], ["withdrawn", withdrawn]] as const) {
      const d = await pool.query(
        `INSERT INTO documents (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
         VALUES ($1,$2,$3,$4,$4,$5,$6) RETURNING id`,
        [tenantId, ot.rows[0].id, lc.rows[0].id, `P-${key}`, stageId, u.rows[0].id],
      );
      docByStage[key] = d.rows[0].id;
    }
  });

  after(async () => {
    for (const table of ["documents", "transitions", "stages", "lifecycles", "object_types", "users", "roles"]) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end().catch(() => undefined);
  });

  it("lists only documents still under review, not approved or withdrawn ones", async () => {
    const tdb = getTenantDb(db, tenantId);
    const rows = await tdb.all<{ id: number }>(
      `SELECT d.id FROM documents d
         JOIN stages s ON s.id = d.current_stage_id
        WHERE s.owner_role_id IN (?) AND d.is_disabled = 0
          AND ${ACTIONABLE_STAGE_SQL}`,
      [roleId],
    );
    assert.deepEqual(rows.map((x) => x.id), [docByStage.review]);
  });
});
