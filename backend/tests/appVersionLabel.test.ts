import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import appVersionRouter from "../src/routes/app-version.js";

// ---------------------------------------------------------------------------
// Tracker L2 — every version label reads GET /api/app-version. The login page
// can name the organisation (?tenant=slug) so it shows exactly what that
// organisation's sidebar shows after sign-in.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 2, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let session: Record<string, unknown> | undefined;
let server: http.Server;
let baseUrl = "";
let savedPlatform: { version: string; display_label: string } | undefined;

async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

before(async () => {
  await ensurePgMigrations(pool);
  await truncateAllTenants(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (1, 'Hetero', 'hetero', 'active')");
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (2, 'Other', 'other', 'active')");
  savedPlatform = await db.get("SELECT version, display_label FROM platform_app_version WHERE id = 1");
  await db.run(
    `INSERT INTO platform_app_version (id, version, display_label, source) VALUES (1, '26R3.2', 'v26R3.2', 'manual')
       ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, display_label = EXCLUDED.display_label`,
  );
  await db.run(
    "INSERT INTO tenant_app_version (tenant_id, version, display_label, assignment_mode) VALUES (1, '26R3.1', 'v26R3.1', 'manual')",
  );
  const app = express();
  app.use((req, _res, next) => { (req as unknown as { session: unknown }).session = session; next(); });
  app.use("/api", appVersionRouter);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  if (savedPlatform) {
    await db.run("UPDATE platform_app_version SET version = ?, display_label = ? WHERE id = 1",
      [savedPlatform.version, savedPlatform.display_label]).catch(() => undefined);
  }
  await truncateAllTenants(pool).catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("GET /api/app-version — one source for every label (L2)", () => {
  it("the login page with the organisation's slug shows what its sidebar shows", async () => {
    session = { userType: "user", userId: 1, tenantId: 1 };
    const sidebar = await get("/api/app-version");
    assert.equal(sidebar.body.display_label, "v26R3.1");
    assert.equal(sidebar.body.scope, "tenant");

    session = undefined;
    const login = await get("/api/app-version?tenant=Hetero");
    assert.equal(login.status, 200);
    assert.equal(login.body.display_label, sidebar.body.display_label);
    assert.equal(login.body.scope, "tenant");
  });

  it("without a known organisation it is the platform version, the same one an unassigned tenant's sidebar shows", async () => {
    session = undefined;
    assert.equal((await get("/api/app-version")).body.display_label, "v26R3.2");
    assert.equal((await get("/api/app-version?tenant=nope")).body.display_label, "v26R3.2");
    session = { userType: "user", userId: 1, tenantId: 2 };
    assert.equal((await get("/api/app-version")).body.display_label, "v26R3.2");
    // A signed-in user's own tenant wins over any ?tenant= in the URL.
    assert.equal((await get("/api/app-version?tenant=hetero")).body.display_label, "v26R3.2");
  });
});
