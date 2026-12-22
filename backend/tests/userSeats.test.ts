import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import * as XLSX from "xlsx";
import { TEST_URL, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { db } from "../src/db/pg/index.js";
import { importUsersUpload } from "../src/services/masterDataUsers.js";
import { createUser } from "../src/services/userProvisioning.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";

// Licence seats are held by enabled users only. Users are never deleted, so
// disabling one is how a seat is freed; the bulk import is held to the cap on
// its end result. importUsersUpload runs its own transaction, so this test
// commits to the test database under a tenant of its own.

const pool = new pg.Pool({ connectionString: TEST_URL, max: 2 });
before(() => ensurePgMigrations(pool));
after(() => pool.end());

function sheet(rows: string[][]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Email", "Status", "Divisions"], ...rows.map((r) => [...r, "Common"])]), "Users");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

async function tenantWithSeats(maxUsers: number, users: Array<[string, "active" | "disabled"]>): Promise<number> {
  const now = new Date().toISOString();
  const slug = `seats-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const t = await pool.query<{ id: number }>(
    "INSERT INTO tenants (name, slug, status, max_users, created_at, updated_at) VALUES ($1, $1, 'active', $2, $3, $3) RETURNING id",
    [slug, maxUsers, now],
  );
  const tenantId = t.rows[0].id;
  await pool.query("INSERT INTO divisions (tenant_id, name, slug, status) VALUES ($1, 'Common', 'common', 'active')", [tenantId]);
  for (const [email, status] of users) {
    await pool.query(
      `INSERT INTO users (tenant_id, email, password_hash, name, status, created_at, password_changed_at)
       VALUES ($1, $2, 'x', $2, $3, $4, $4)`,
      [tenantId, email, status, now],
    );
  }
  return tenantId;
}

const statusOf = async (tenantId: number, email: string) =>
  (await pool.query<{ status: string }>("SELECT status FROM users WHERE tenant_id = $1 AND email = $2", [tenantId, email]))
    .rows[0]?.status;

describe("user import is held to the licence seats of enabled users", () => {
  it("refuses to re-enable a disabled user when every seat is taken, and changes nothing", async () => {
    const tenantId = await tenantWithSeats(2, [["a@x.test", "active"], ["b@x.test", "active"], ["off@x.test", "disabled"]]);
    await assert.rejects(
      importUsersUpload(db, tenantId, sheet([["a@x.test", "active"], ["off@x.test", "active"]]), { actorId: null }),
      /tenant_user_limit_reached/,
    );
    assert.equal(await statusOf(tenantId, "off@x.test"), "disabled", "the whole batch was rolled back");
  });

  it("lets a sheet free a seat and fill it in the same batch — disabled users don't count", async () => {
    const tenantId = await tenantWithSeats(2, [["a@x.test", "active"], ["b@x.test", "active"], ["off@x.test", "disabled"]]);
    const result = await importUsersUpload(db, tenantId, sheet([["b@x.test", "inactive"], ["new@x.test", "active"]]), { actorId: null });
    assert.ok("inserted" in result, JSON.stringify(result));
    assert.equal(await statusOf(tenantId, "b@x.test"), "disabled");
    assert.equal(await statusOf(tenantId, "new@x.test"), "active");
  });
});

describe("creating a user (admin page and SSO sign-in) is held to the seats of enabled users", () => {
  it("does not count disabled users, and refuses once every seat is taken", async () => {
    const tenantId = await tenantWithSeats(2, [["a@x.test", "active"], ["off@x.test", "disabled"]]);
    const division = (await pool.query<{ id: number }>("SELECT id FROM divisions WHERE tenant_id = $1", [tenantId])).rows[0].id;
    const create = (email: string) => createUser(getTenantDb(db, tenantId), db, tenantId, {
      email, name: email, password: "correct-horse-battery", divisionIds: [division], roleIds: [], designerType: null,
    });
    const second = await create("second@x.test");
    assert.ok(second.ok, JSON.stringify(second));
    assert.equal(await statusOf(tenantId, "second@x.test"), "active");
    const third = await create("third@x.test");
    assert.deepEqual(third, { ok: false, error: "tenant_user_limit_reached", maxUsers: 2 });
  });
});
