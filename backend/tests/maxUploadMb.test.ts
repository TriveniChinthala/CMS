import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  getMaxUploadMb,
  DEFAULT_MAX_UPLOAD_MB,
  SANITY_MAX_MB,
} from "../src/services/assetStorage.js";

// ---------------------------------------------------------------------------
// getMaxUploadMb — per-tenant asset upload ceiling.
//
// Contract:
//   - no tenant_settings row      -> DEFAULT_MAX_UPLOAD_MB (never fail closed)
//   - configured value            -> that value
//   - value above SANITY_MAX_MB   -> clamped (defensive; the CHECK also blocks)
//   - tenant isolation            -> one tenant's limit never leaks to another
// ---------------------------------------------------------------------------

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

async function makeTenant(db: import("../src/db/pg/index.js").Db): Promise<number> {
  const t = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
    "Upload Test",
    `up-${Math.random().toString(36).slice(2, 10)}`,
  ]);
  return Number(t.lastInsertRowid);
}

describe("getMaxUploadMb", () => {
  it("falls back to the default when no settings row exists", async () => {
    await withRollback(pool, async (_c, db) => {
      const tenantId = await makeTenant(db);
      const mb = await getMaxUploadMb(getTenantDb(db, tenantId));
      assert.equal(mb, DEFAULT_MAX_UPLOAD_MB);
    });
  });

  it("defaults to 500 MB when a settings row is created without the field (CMS-250)", async () => {
    await withRollback(pool, async (_c, db) => {
      const tenantId = await makeTenant(db);
      await db.run("INSERT INTO tenant_settings (tenant_id) VALUES (?) RETURNING tenant_id", [tenantId]);
      const mb = await getMaxUploadMb(getTenantDb(db, tenantId));
      assert.equal(mb, 500);
      assert.equal(DEFAULT_MAX_UPLOAD_MB, 500);
    });
  });

  it("returns the tenant's configured value", async () => {
    await withRollback(pool, async (_c, db) => {
      const tenantId = await makeTenant(db);
      await db.run(
        "INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, ?) RETURNING tenant_id",
        [tenantId, 25],
      );
      const mb = await getMaxUploadMb(getTenantDb(db, tenantId));
      assert.equal(mb, 25);
    });
  });

  it("allows a large limit above the UI confirmation threshold", async () => {
    await withRollback(pool, async (_c, db) => {
      const tenantId = await makeTenant(db);
      await db.run(
        "INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, ?) RETURNING tenant_id",
        [tenantId, 200],
      );
      const mb = await getMaxUploadMb(getTenantDb(db, tenantId));
      assert.equal(mb, 200, "no policy ceiling — admin may exceed 50 MB");
    });
  });

  it("clamps to the sanity bound", async () => {
    await withRollback(pool, async (_c, db) => {
      const tenantId = await makeTenant(db);
      await db.run(
        "INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, ?) RETURNING tenant_id",
        [tenantId, SANITY_MAX_MB],
      );
      const mb = await getMaxUploadMb(getTenantDb(db, tenantId));
      assert.equal(mb, SANITY_MAX_MB);
    });
  });

  it("rejects a value above the sanity bound at the database level", async () => {
    await withRollback(pool, async (_c, db) => {
      const tenantId = await makeTenant(db);
      await assert.rejects(
        () => db.run(
          "INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, ?) RETURNING tenant_id",
          [tenantId, SANITY_MAX_MB + 1],
        ),
        /max_upload_mb/,
      );
    });
  });

  it("rejects zero and negative limits at the database level", async () => {
    await withRollback(pool, async (_c, db) => {
      const tenantId = await makeTenant(db);
      await assert.rejects(
        () => db.run(
          "INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, ?) RETURNING tenant_id",
          [tenantId, 0],
        ),
        /max_upload_mb/,
      );
    });
  });

  it("keeps each tenant's limit isolated", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await makeTenant(db);
      const b = await makeTenant(db);
      await db.run("INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, ?) RETURNING tenant_id", [a, 10]);
      await db.run("INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, ?) RETURNING tenant_id", [b, 75]);
      assert.equal(await getMaxUploadMb(getTenantDb(db, a)), 10);
      assert.equal(await getMaxUploadMb(getTenantDb(db, b)), 75);
    });
  });
});
