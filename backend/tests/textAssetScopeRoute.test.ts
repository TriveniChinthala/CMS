import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import textAssetsRouter from "../src/routes/admin/text-assets.js";

// CMS-276 (dev-server C5/C6 / D-new-1): a text asset's brand/molecule go through
// the same scope check as a claim's (assertClaimScope): an unknown brand was a
// 500, a brand of another molecule was accepted. On edit only ids being set or
// changed are checked, so an asset already stored with a bad pair stays editable.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

interface Fx { user: number; molA: number; molB: number; brandA: number; legacy: number; legacyApproved: number }
let fx: Fx;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const role = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const user = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [user, role]);
  const molA = await id("INSERT INTO molecules (inn_name) VALUES ('verixaban')");
  const molB = await id("INSERT INTO molecules (inn_name) VALUES ('otheramab')");
  const brandA = await id("INSERT INTO brands (name, molecule_id) VALUES ('Verix', ?)", [molA]);
  // Stored before this check existed: brand A with molecule B.
  const legacy = await id(
    `INSERT INTO text_assets (name, asset_type, content, brand_id, molecule_id, approval_status, created_by)
     VALUES ('Legacy draft', 'boilerplate', 'old text', ?, ?, 'draft', ?)`,
    [brandA, molB, user],
  );
  const legacyApproved = await id(
    `INSERT INTO text_assets (name, asset_type, content, brand_id, molecule_id, approval_status, created_by)
     VALUES ('Legacy approved', 'boilerplate', 'old text', ?, ?, 'approved', ?)`,
    [brandA, molB, user],
  );
  return { user, molA, molB, brandA, legacy, legacyApproved };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: fx.user, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/text-assets", requireTenant, textAssetsRouter);
  return app;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/admin/text-assets${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let n = 0;
const create = (extra: Record<string, unknown>) =>
  call("POST", "/", { name: `Snippet ${++n}`, asset_type: "boilerplate", content: "text", ...extra });

describe("text asset brand/molecule use the Claims Library scope check (CMS-276)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    fx = await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("create: unknown brand, unknown molecule and brand of another molecule are 400", async () => {
    const before = Number((await pool.query("SELECT COUNT(*) n FROM text_assets")).rows[0].n);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ brand_id: 999999 }, "Please select a valid Brand."],
      [{ brand_id: "abc" }, "Please select a valid Brand."],
      [{ molecule_id: 999999 }, "Please select a valid Molecule."],
      [{ brand_id: fx.brandA, molecule_id: fx.molB }, "The selected Brand does not belong to the selected Molecule."],
    ];
    for (const [extra, msg] of cases) {
      const r = await create(extra);
      assert.equal(r.status, 400, JSON.stringify(extra));
      assert.equal(r.body.error, msg);
    }
    assert.equal(Number((await pool.query("SELECT COUNT(*) n FROM text_assets")).rows[0].n), before);
  });

  it("create: a matching brand and molecule, or neither, is 201", async () => {
    assert.equal((await create({ brand_id: fx.brandA, molecule_id: fx.molA })).status, 201);
    assert.equal((await create({ brand_id: fx.brandA })).status, 201);
    assert.equal((await create({})).status, 201);
  });

  it("edit: setting an unknown brand or a mismatching pair is 400", async () => {
    const created = await create({ brand_id: fx.brandA, molecule_id: fx.molA });
    const r1 = await call("PUT", `/${created.body.id}`, { brand_id: 999999 });
    assert.equal(r1.status, 400);
    assert.equal(r1.body.error, "Please select a valid Brand.");
    const r2 = await call("PUT", `/${created.body.id}`, { molecule_id: fx.molB });
    assert.equal(r2.status, 400);
    assert.equal(r2.body.error, "The selected Brand does not belong to the selected Molecule.");
  });

  it("edit: an asset already stored with a bad pair stays editable when its scope is untouched", async () => {
    const r = await call("PUT", `/${fx.legacy}`, { content: "new text", brand_id: fx.brandA, molecule_id: fx.molB });
    assert.equal(r.status, 200);
    assert.equal(r.body.content, "new text");
    const fixed = await call("PUT", `/${fx.legacy}`, { molecule_id: fx.molA });
    assert.equal(fixed.status, 200);
  });

  it("new version of an approved asset copies its stored scope and is not refused", async () => {
    const r = await call("POST", `/${fx.legacyApproved}/new-version`, { content: "v2 text" });
    assert.equal(r.status, 201);
  });
});
