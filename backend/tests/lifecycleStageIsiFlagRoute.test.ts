import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import lifecyclesRouter from "../src/routes/admin/lifecycles.js";

// CMS-277 (D277-1): the per-stage "requires ISI/PI link" switch is set from
// the stage editor, so the stage create / update endpoints must accept and
// persist it, refuse a value that is not a yes/no, and a stage save that does
// not mention a gate flag must keep it (the editor used to send no
// requires_isi_pi_link, and every save switched the gate off).

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

let admin = 0;
let lc = 0;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<void> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  admin = Number((await tdb.run("INSERT INTO users (email, password_hash, name, status) VALUES ('admin@w.com', 'x', 'Admin', 'active')")).lastInsertRowid);
  const ot = Number((await tdb.run("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')")).lastInsertRowid);
  lc = Number((await tdb.run("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 0)", [ot])).lastInsertRowid);
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: admin, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/lifecycles", requireTenant, lifecyclesRouter);
  return app;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/admin/lifecycles/${lc}${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const stored = async (stageId: number) =>
  (await pool.query("SELECT requires_isi_pi_link, requires_product_registration FROM stages WHERE id = $1", [stageId])).rows[0];

describe("lifecycle stage requires_isi_pi_link (CMS-277)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("creates a stage with the switch on, turns it off and on again", async () => {
    const created = await call("POST", "/stages", { name: "MLR Review", requires_isi_pi_link: true });
    assert.equal(created.status, 201);
    assert.equal(created.body.requires_isi_pi_link, true);
    const id = created.body.id;
    assert.equal((await stored(id)).requires_isi_pi_link, 1);

    const off = await call("PUT", `/stages/${id}`, { name: "MLR Review", requires_isi_pi_link: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.requires_isi_pi_link, false);
    assert.equal((await stored(id)).requires_isi_pi_link, 0);

    const on = await call("PUT", `/stages/${id}`, { name: "MLR Review", requires_isi_pi_link: true });
    assert.equal(on.body.requires_isi_pi_link, true);
    assert.equal((await stored(id)).requires_isi_pi_link, 1);
  });

  it("keeps the gate flags when a stage save does not mention them", async () => {
    const created = await call("POST", "/stages", {
      name: "Final Approval", requires_isi_pi_link: true, requires_product_registration: true,
    });
    const id = created.body.id;
    const r = await call("PUT", `/stages/${id}`, { name: "Final Approval renamed" });
    assert.equal(r.status, 200);
    assert.deepEqual(await stored(id), { requires_isi_pi_link: 1, requires_product_registration: 1 });
  });

  it("refuses a value that is not a yes/no", async () => {
    const bad = await call("POST", "/stages", { name: "Bad", requires_isi_pi_link: "sometimes" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "invalid_flag");
    const created = await call("POST", "/stages", { name: "Good", requires_isi_pi_link: 1 });
    assert.equal(created.status, 201);
    const put = await call("PUT", `/stages/${created.body.id}`, { name: "Good", requires_isi_pi_link: { yes: true } });
    assert.equal(put.status, 400);
    assert.equal((await stored(created.body.id)).requires_isi_pi_link, 1);
  });
});
