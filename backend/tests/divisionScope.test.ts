import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { getDivisionScopeForUser } from "../src/services/document.js";

// ---------------------------------------------------------------------------
// Division-scope regression tests
//
// Covers the getDivisionScopeForUser contract that every enforcement surface
// (canReadNormal, documents list, insights, my-tasks) relies on:
//   - flag off / missing settings row  -> null (no scoping)
//   - tenant-admin                     -> null (bypass)
//   - scoped user                      -> user_divisions + Common id
//   - narrowing predicate semantics: NULL division_id is always visible,
//     out-of-scope division_id is not.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;
let common1Id: number;
let onc1Id: number;
let derm1Id: number;
let common2Id: number;
let admin1Id: number;
let author1Id: number;
let nodiv1Id: number;
let user2Id: number;

describe("getDivisionScopeForUser", () => {
  before(async () => {
    await ensurePgMigrations(pool);

    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('divscope-t1','divscope-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('divscope-t2','divscope-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;

    // tenant 1 fixtures
    const divs1 = await pool.query(
      "INSERT INTO divisions (tenant_id, name, slug) VALUES ($1,'Common','common'), ($1,'Onc','onc'), ($1,'Derm','derm') RETURNING id",
      [tenant1Id],
    );
    [common1Id, onc1Id, derm1Id] = divs1.rows.map((r: { id: number }) => r.id);

    const roles1 = await pool.query(
      "INSERT INTO roles (tenant_id, slug, name) VALUES ($1,'tenant-admin','Tenant Admin'), ($1,'author','Author') RETURNING id",
      [tenant1Id],
    );
    const [adminRoleId, authorRoleId] = roles1.rows.map((r: { id: number }) => r.id);

    const users1 = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'admin@divscope-t1','x'), ($1,'author@divscope-t1','x'), ($1,'nodiv@divscope-t1','x') RETURNING id",
      [tenant1Id],
    );
    [admin1Id, author1Id, nodiv1Id] = users1.rows.map((r: { id: number }) => r.id);

    await pool.query(
      "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1,$2,$3), ($1,$4,$5), ($1,$6,$5)",
      [tenant1Id, admin1Id, adminRoleId, author1Id, authorRoleId, nodiv1Id],
    );
    await pool.query("INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES ($1,$2,$3)", [
      tenant1Id, author1Id, onc1Id,
    ]);

    // tenant 2: its own Common + a user, to prove tenant isolation of scope
    const divs2 = await pool.query(
      "INSERT INTO divisions (tenant_id, name, slug) VALUES ($1,'Common','common') RETURNING id",
      [tenant2Id],
    );
    common2Id = divs2.rows[0].id;
    const users2 = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'u@divscope-t2','x') RETURNING id",
      [tenant2Id],
    );
    user2Id = users2.rows[0].id;
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM user_divisions WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM user_roles WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM roles WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM divisions WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenant_settings WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end().catch(() => undefined);
  });

  it("returns null when there is no tenant_settings row (flag defaults off)", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal(await getDivisionScopeForUser(tdb, author1Id), null);
  });

  it("returns null when enforce_division_scope = 0", async () => {
    await pool.query("INSERT INTO tenant_settings (tenant_id, enforce_division_scope) VALUES ($1, 0)", [tenant1Id]);
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal(await getDivisionScopeForUser(tdb, author1Id), null);
    await pool.query("DELETE FROM tenant_settings WHERE tenant_id = $1", [tenant1Id]);
  });

  it("returns null for tenant-admin even when the flag is on", async () => {
    await pool.query("INSERT INTO tenant_settings (tenant_id, enforce_division_scope) VALUES ($1, 1)", [tenant1Id]);
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal(await getDivisionScopeForUser(tdb, admin1Id), null);
  });

  it("returns user's divisions plus the Common division id for a scoped user", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const scope = await getDivisionScopeForUser(tdb, author1Id);
    assert.ok(scope !== null);
    assert.deepEqual([...scope!].sort((a, b) => a - b), [common1Id, onc1Id].sort((a, b) => a - b));
  });

  it("returns only the Common id for a user with no division assignments", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const scope = await getDivisionScopeForUser(tdb, nodiv1Id);
    assert.deepEqual(scope, [common1Id]);
  });

  it("never returns another tenant's Common id (tenant isolation)", async () => {
    await pool.query("INSERT INTO tenant_settings (tenant_id, enforce_division_scope) VALUES ($1, 1)", [tenant2Id]);
    const tdb2 = getTenantDb(db, tenant2Id);
    const scope = await getDivisionScopeForUser(tdb2, user2Id);
    assert.deepEqual(scope, [common2Id]);
  });

  it("narrowing predicate: NULL division is visible, out-of-scope is not", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const scope = (await getDivisionScopeForUser(tdb, author1Id))!;
    const visible = (division_id: number | null) =>
      division_id == null || scope.includes(division_id);
    assert.equal(visible(null), true);       // Common/unassigned doc
    assert.equal(visible(common1Id), true);  // Common division
    assert.equal(visible(onc1Id), true);     // own division
    assert.equal(visible(derm1Id), false);   // other division
  });
});
