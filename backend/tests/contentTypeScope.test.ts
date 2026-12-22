import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { getContentTypeScopeForUser, canAccessNonPromotional } from "../src/services/document.js";

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

before(async () => {
  await ensurePgMigrations(pool);
});

after(async () => {
  await pool.end().catch(() => undefined);
});

/** Create a tenant, a role with the given access, and a user holding it. */
async function fixture(
  db: import("../src/db/pg/index.js").Db,
  accesses: string[],
): Promise<{ tenantId: number; userId: number }> {
  const t = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
    "CT Test",
    `ct-${Math.random().toString(36).slice(2, 10)}`,
  ]);
  const tenantId = Number(t.lastInsertRowid);

  const u = await db.run(
    "INSERT INTO users (tenant_id, email, password_hash, name) VALUES (?, ?, ?, ?)",
    [tenantId, `u${tenantId}@ct.test`, "x", "CT User"],
  );
  const userId = Number(u.lastInsertRowid);

  for (let i = 0; i < accesses.length; i++) {
    const r = await db.run(
      "INSERT INTO roles (tenant_id, name, slug, content_type_access) VALUES (?, ?, ?, ?)",
      [tenantId, `Role ${i}`, `role-${i}`, accesses[i]],
    );
    await db.run(
      "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES (?, ?, ?)",
      [tenantId, userId, Number(r.lastInsertRowid)],
    );
  }
  return { tenantId, userId };
}

describe("getContentTypeScopeForUser", () => {
  it("returns null when the only role is 'both'", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId } = await fixture(db, ["both"]);
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.equal(scope, null);
    });
  });

  it("returns ['promotional'] for a promotional-only role", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId } = await fixture(db, ["promotional"]);
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.deepEqual(scope, ["promotional"]);
    });
  });

  it("returns ['non_promotional'] for a non-promotional-only role", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId } = await fixture(db, ["non_promotional"]);
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.deepEqual(scope, ["non_promotional"]);
    });
  });

  it("widest wins: null when any role grants both", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId } = await fixture(db, ["promotional", "both"]);
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.equal(scope, null);
    });
  });

  it("unions distinct restricted roles", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId } = await fixture(db, ["promotional", "non_promotional"]);
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.deepEqual([...scope!].sort(), ["non_promotional", "promotional"]);
    });
  });

  it("returns null for a user with no roles", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId } = await fixture(db, []);
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.equal(scope, null);
    });
  });

  it("returns null for a tenant-admin even when the role is restricted", async () => {
    await withRollback(pool, async (_c, db) => {
      const t = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "CT Admin",
        `ct-admin-${Math.random().toString(36).slice(2, 10)}`,
      ]);
      const tenantId = Number(t.lastInsertRowid);
      const u = await db.run(
        "INSERT INTO users (tenant_id, email, password_hash, name) VALUES (?, ?, ?, ?)",
        [tenantId, `admin${tenantId}@ct.test`, "x", "Admin"],
      );
      const userId = Number(u.lastInsertRowid);
      const r = await db.run(
        "INSERT INTO roles (tenant_id, name, slug, content_type_access) VALUES (?, ?, ?, ?)",
        [tenantId, "Tenant Admin", "tenant-admin", "promotional"],
      );
      await db.run(
        "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES (?, ?, ?)",
        [tenantId, userId, Number(r.lastInsertRowid)],
      );
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.equal(scope, null);
    });
  });
});

describe("canAccessNonPromotional (CMS-119 PI create gate)", () => {
  it("allows unrestricted scope (null)", () => {
    assert.equal(canAccessNonPromotional(null), true);
  });

  it("allows non_promotional-only scope", () => {
    assert.equal(canAccessNonPromotional(["non_promotional"]), true);
  });

  it("allows union that includes non_promotional", () => {
    assert.equal(canAccessNonPromotional(["promotional", "non_promotional"]), true);
  });

  it("blocks promotional-only scope", () => {
    assert.equal(canAccessNonPromotional(["promotional"]), false);
  });

  it("blocks empty scope", () => {
    assert.equal(canAccessNonPromotional([]), false);
  });
});
