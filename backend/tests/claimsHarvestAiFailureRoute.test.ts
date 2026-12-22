import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type express from "express";
import pg from "pg";
import { TEST_URL } from "./helpers/loadTestEnv.js";

// CMS-278 (dev-server E16/E17 / N1): when the AI provider fails (quota, 429,
// 5xx, bad key, network) POST /api/documents/:id/harvest-claims answered 400
// with the provider's own message and request id. It must answer like an
// unconfigured key: 503 ai_unavailable with a generic message, and leak
// neither the provider text nor its request id.
//
// A real key and a fake provider: ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL are set
// BEFORE the app modules load (config reads the key at import time), so the
// real SDK talks to the local server below. Every src import is therefore dynamic.

const PROVIDER_SECRET = "You have reached your specified API usage limits. Secret-detail-xyz";
const REQUEST_ID = "req_011CSecretRequestId";
let mode: "quota" | "429" | "500" | "401" | "drop" = "quota";

const provider = http.createServer((req, res) => {
  req.resume();
  if (mode === "drop") { req.socket.destroy(); return; }
  const status = { quota: 400, "429": 429, "500": 500, "401": 401 }[mode];
  res.writeHead(status, { "content-type": "application/json", "request-id": REQUEST_ID, "x-should-retry": "false" });
  res.end(JSON.stringify({
    type: "error", error: { type: "invalid_request_error", message: PROVIDER_SECRET }, request_id: REQUEST_ID,
  }));
});

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
let server: http.Server;
let baseUrl = "";
let fx: { med: number; doc: number };

async function seed(): Promise<{ med: number; doc: number }> {
  const { getTenantDb } = await import("../src/db/pg/tenantDb.js");
  const { makeDb } = await import("./helpers/pgTestDb.js");
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status, harvest_claims_enabled) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active', true)", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const role = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const med = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [med, role]);
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const stage = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, role]);
  const doc = await id(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES (?, ?, 'WCK-2026-0001', 'Verix reduces stroke risk by 21%', ?, ?, 'promotional')`,
    [ot, lc, stage, med],
  );
  return { med, doc };
}

async function harvest(): Promise<{ status: number; text: string; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/documents/${fx.doc}/harvest-claims`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ include_assets: false }),
  });
  const text = await res.text();
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, body };
}

describe("harvest-claims maps an AI provider failure to 503 ai_unavailable (CMS-278)", () => {
  before(async () => {
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", () => r()));
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;

    const { ensurePgMigrations, truncateAllTenants } = await import("./helpers/pgTestDb.js");
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    fx = await seed();

    const { default: expressMod } = await import("express");
    const { requireTenant } = await import("../src/middleware/tenant.js");
    const { default: documentsRouter } = await import("../src/routes/documents.js");
    const app: express.Express = expressMod();
    app.use(expressMod.json());
    app.use((req, _res, next) => {
      (req as unknown as { session: unknown }).session = {
        userType: "user", userId: fx.med, tenantId: TENANT_ID, passwordChangedAt: null,
        id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
      };
      (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
      next();
    });
    app.use("/api/documents", requireTenant, documentsRouter);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    const { truncateAllTenants } = await import("./helpers/pgTestDb.js");
    await truncateAllTenants(pool).catch(() => undefined);
    if (server) await new Promise<void>((r) => server.close(() => r()));
    provider.closeAllConnections();
    await new Promise<void>((r) => provider.close(() => r()));
    await pool.end();
    const { pool: appPool } = await import("../src/db/pg/index.js");
    await appPool.end().catch(() => undefined);
  });

  for (const m of ["quota", "429", "500", "401", "drop"] as const) {
    it(`provider failure '${m}' -> 503 ai_unavailable, no provider detail`, async () => {
      mode = m;
      const r = await harvest();
      assert.equal(r.status, 503, r.text);
      assert.equal(r.body.error, "ai_unavailable");
      assert.ok(!r.text.includes("Secret-detail-xyz"), r.text);
      assert.ok(!r.text.includes(REQUEST_ID), r.text);
      assert.ok(!/usage limits/i.test(r.text), r.text);
    });
  }
});
