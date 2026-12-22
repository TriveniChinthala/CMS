import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import analyticsRouter from "../src/routes/analytics.js";

// CMS-304 (dev-server M6-M8, M10 / D-304-3): every analytics endpoint that
// takes from/to (and period-comparison's compare_from/compare_to) must refuse
// a date that is not a real calendar day, a reversed range and an absurd span
// with a 400, never a 500 and never a nonsense previous period.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
let userId = 0;
let server: http.Server;
let baseUrl = "";

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/analytics", requireTenant, analyticsRouter);
  return app;
}

async function get(path: string): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/analytics${path}`);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const ENDPOINTS = ["/reviewer-workload", "/period-comparison", "/benchmarks", "/velocity", "/velocity/compare"];

describe("analytics from/to are validated as real dates with a bounded span (CMS-304)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    const db = makeDb(pool);
    await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
    userId = Number((await getTenantDb(db, TENANT_ID).run(
      "INSERT INTO users (email, password_hash, name, status) VALUES ('u@w.com', 'x', 'U', 'active')",
    )).lastInsertRowid);
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("invalid calendar dates, reversed ranges and huge spans are 400 on every endpoint", async () => {
    const bad: Array<[string, string]> = [
      ["2026-13-01", "2026-13-45"],
      ["2026-02-31", "2026-03-05"],
      ["2026-02-01", "2026-02-30"],
      ["0001-01-01", "9999-12-31"],
      ["2026-03-10", "2026-03-01"],
      ["2025-01-01", "2026-01-03"],
    ];
    for (const ep of ENDPOINTS) {
      for (const [from, to] of bad) {
        const r = await get(`${ep}?from=${from}&to=${to}`);
        assert.equal(r.status, 400, `${ep} ${from}..${to} -> ${JSON.stringify(r.body)}`);
        assert.equal(r.body.error, "invalid_date_range");
        assert.equal(typeof r.body.message, "string");
      }
    }
  });

  it("an explicit compare range is held to the same rules", async () => {
    for (const [cf, ct] of [["2026-13-01", "2026-13-02"], ["2026-02-31", "2026-03-01"], ["0001-01-01", "9999-12-31"]]) {
      const r = await get(`/period-comparison?from=2026-03-01&to=2026-03-31&compare_from=${cf}&compare_to=${ct}`);
      assert.equal(r.status, 400, `${cf}..${ct}`);
      assert.equal(r.body.error, "invalid_compare_range");
    }
  });

  it("a valid range up to 366 days still works, leap day included", async () => {
    for (const ep of ENDPOINTS) {
      assert.equal((await get(`${ep}?from=2024-02-29&to=2024-03-01`)).status, 200, ep);
      assert.equal((await get(`${ep}?from=2024-01-01&to=2024-12-31`)).status, 200, ep);
    }
    const cmp = await get("/period-comparison?from=2026-03-01&to=2026-03-07");
    assert.deepEqual(cmp.body.previous, { from: "2026-02-22", to: "2026-02-28" });
  });
});
