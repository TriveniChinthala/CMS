import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { TEST_URL, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { computeAdoptionReport } from "../src/services/adoptionReport.js";

const pool = new Pool({ connectionString: TEST_URL });

// The shared test database restarts tenant identities between files, while the
// append-only audit and error logs keep rows from earlier files. Give each test
// tenant an id no earlier tenant (or leftover log row) ever used, so "a tenant
// with no activity yet" is exactly that, whatever ran before in the same database.
const ISOLATED_TENANT_INSERT = `INSERT INTO tenants (id, name, slug, status, created_at, updated_at)
  OVERRIDING SYSTEM VALUE
  SELECT GREATEST(
           (SELECT COALESCE(MAX(id), 0) FROM tenants),
           (SELECT COALESCE(MAX(tenant_id), 0) FROM system_audit_log),
           (SELECT COALESCE(MAX(tenant_id), 0) FROM system_error_log),
           (SELECT COALESCE(MAX(tenant_id), 0) FROM support_requests)
         ) + 1, ?, ?, 'active', ?, ?
  RETURNING id`;

describe("computeAdoptionReport", () => {
  it("computes real numbers for a tenant with no activity yet, for an arbitrary period", async () => {
    await ensurePgMigrations(pool);
    await withRollback(pool, async (client, db) => {
      const tenantRow = await db.get<{ id: number }>(
        ISOLATED_TENANT_INSERT,
        ["Adoption Report Test Co", "adoption-report-test-co", new Date().toISOString(), new Date().toISOString()],
      );
      const tenantId = tenantRow!.id;
      const tenantDb = getTenantDb(db, tenantId);

      const end = new Date();
      const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
      const report = await computeAdoptionReport(tenantDb, tenantId, { start, end });

      assert.equal(report.active_users_in_period, 0);
      assert.equal(report.new_users_in_period, 0);
      assert.equal(report.dau, 0);
      assert.equal(report.wau, 0);
      assert.equal(report.mau, 0);
      assert.equal(report.login_success_count, 0);
      assert.equal(report.login_failure_count, 0);
      assert.equal(report.feature_usage.length, 0);
      assert.equal(report.support_tickets.length, 0);
      assert.equal(report.error_summary.length, 0);
      // login_trend covers the whole requested period, day by day, zero-filled.
      assert.equal(report.login_trend.length, 8); // 7-day period inclusive of both endpoints
      assert.ok(report.login_trend.every((r) => r.count === 0));
    });
  });

  it("a new user created inside the period counts toward new_users_in_period, and outside it doesn't", async () => {
    await ensurePgMigrations(pool);
    await withRollback(pool, async (client, db) => {
      const tenantRow = await db.get<{ id: number }>(
        ISOLATED_TENANT_INSERT,
        ["Adoption Report Test Co 2", "adoption-report-test-co-2", new Date().toISOString(), new Date().toISOString()],
      );
      const tenantId = tenantRow!.id;
      const tenantDb = getTenantDb(db, tenantId);

      const now = new Date();
      const insidePeriod = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();
      const beforePeriod = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();

      await db.run(
        `INSERT INTO users (tenant_id, email, password_hash, name, status, created_at, password_changed_at)
         VALUES (?, ?, 'x', 'Inside', 'active', ?, ?)`,
        [tenantId, "inside@example.com", insidePeriod, insidePeriod],
      );
      await db.run(
        `INSERT INTO users (tenant_id, email, password_hash, name, status, created_at, password_changed_at)
         VALUES (?, ?, 'x', 'Before', 'active', ?, ?)`,
        [tenantId, "before@example.com", beforePeriod, beforePeriod],
      );

      const end = now;
      const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const report = await computeAdoptionReport(tenantDb, tenantId, { start, end });

      assert.equal(report.new_users_in_period, 1); // only the one created inside the 7-day window
    });
  });

  it("reports only users who signed in during the period — no count of inactive users (CMS-243)", async () => {
    await ensurePgMigrations(pool);
    await withRollback(pool, async (client, db) => {
      const tenantRow = await db.get<{ id: number }>(
        ISOLATED_TENANT_INSERT,
        ["Adoption Report Test Co 3", "adoption-report-test-co-3", new Date().toISOString(), new Date().toISOString()],
      );
      const tenantId = tenantRow!.id;
      const tenantDb = getTenantDb(db, tenantId);
      const now = new Date();
      const created = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000).toISOString();

      const addUser = async (email: string, status: string): Promise<number> =>
        (await db.get<{ id: number }>(
          `INSERT INTO users (tenant_id, email, password_hash, name, status, created_at, password_changed_at)
           VALUES (?, ?, 'x', ?, ?, ?, ?) RETURNING id`,
          [tenantId, email, email, status, created, created],
        ))!.id;
      const signedIn = await addUser("signed-in@example.com", "active");
      await addUser("never-logged-in@example.com", "active");
      const disabled = await addUser("disabled@example.com", "disabled");

      const login = (actorId: number, at: Date) => db.run(
        `INSERT INTO system_audit_log (tenant_id, actor_id, actor_type, action, occurred_at)
         VALUES (?, ?, 'user', 'auth.login_success', ?)`,
        [tenantId, actorId, at.toISOString()],
      );
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      await login(signedIn, yesterday);
      await login(signedIn, new Date(now.getTime() - 2 * 60 * 60 * 1000)); // twice, still one person
      await login(disabled, yesterday); // signed in, then disabled: not active

      const report = await computeAdoptionReport(tenantDb, tenantId, {
        start: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), end: now,
      });

      assert.equal(report.active_users_in_period, 1);
      // Total = enabled accounts (licence seats): both active users, signed in or not; never the disabled one.
      assert.equal(report.total_users, 2);
    });
  });
});
