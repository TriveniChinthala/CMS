import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { IsiPiLinkageError, validateIsiPiLinkage } from "../src/services/isiPiLinkage.js";
import documentsRouter from "../src/routes/documents.js";

// CMS-277 (dev-server D9 / D-new-2): PATCH /api/documents/:id/pi-link stored a
// PI of another brand (a Biovac-B PI on an Odrate document). A PI whose brand
// differs from the document's brand is refused; the rule is null-tolerant both
// ways, like the claim PI-section brand check. A wrong link already stored must
// stay readable, clearable and replaceable, and must not satisfy the gate.

const T1 = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fx { owner: number; doc: number; unbrandedDoc: number; piOwn: number; piOther: number; piUnbranded: number }
let fx: Fx;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [T1]);
  const t1 = getTenantDb(db, T1);
  const id = async (sql: string, p: unknown[] = []) => Number((await t1.run(sql, p)).lastInsertRowid);
  const roleOwner = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const owner = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')");
  await t1.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [owner, roleOwner]);
  const molecule = await id("INSERT INTO molecules (inn_name) VALUES ('verixaban')");
  const brandOwn = await id("INSERT INTO brands (name, molecule_id) VALUES ('Odrate', ?)", [molecule]);
  const brandOther = await id("INSERT INTO brands (name, molecule_id) VALUES ('Biovac-B', ?)", [molecule]);
  const piOwn = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brandOwn]);
  const piOther = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brandOther]);
  const piUnbranded = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (NULL, '1.0', 'active')");
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleOwner]);
  const tdb = getTenantDb(appDb, T1);
  const doc = async (num: string, brand: number | null) => Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?)`,
    [ot, lc, num, num, draft, owner, brand],
  )).lastInsertRowid);
  return {
    owner,
    doc: await doc("WCK-2026-0001", brandOwn),
    unbrandedDoc: await doc("WCK-2026-0002", null),
    piOwn, piOther, piUnbranded,
  };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: fx.owner, tenantId: T1, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsRouter);
  return app;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/documents${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const piLink = async (docId: number) => (await pool.query("SELECT pi_document_id FROM documents WHERE id = $1", [docId])).rows[0].pi_document_id;
const setPiLinkRaw = (docId: number, piId: number | null) =>
  pool.query("UPDATE documents SET pi_document_id = $1 WHERE id = $2", [piId, docId]);

describe("PATCH /api/documents/:id/pi-link refuses a PI of another brand (CMS-277)", () => {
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

  it("refuses another brand's PI with 400 and a clear message, storing nothing", async () => {
    await setPiLinkRaw(fx.doc, null);
    const r = await call("PATCH", `/${fx.doc}/pi-link`, { pi_document_id: fx.piOther });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "pi_brand_mismatch");
    assert.match(r.body.error, /different brand/i);
    assert.equal(await piLink(fx.doc), null);
  });

  it("accepts the document's own brand PI and an unbranded PI", async () => {
    for (const pi of [fx.piOwn, fx.piUnbranded]) {
      const r = await call("PATCH", `/${fx.doc}/pi-link`, { pi_document_id: pi });
      assert.equal(r.status, 200);
      assert.equal(await piLink(fx.doc), pi);
    }
  });

  it("accepts any brand's PI on a document without a brand", async () => {
    const r = await call("PATCH", `/${fx.unbrandedDoc}/pi-link`, { pi_document_id: fx.piOther });
    assert.equal(r.status, 200);
    assert.equal(await piLink(fx.unbrandedDoc), fx.piOther);
  });

  it("an already-stored wrong-brand link stays readable and can be cleared or replaced", async () => {
    await setPiLinkRaw(fx.doc, fx.piOther);
    const read = await call("GET", `/${fx.doc}/isi-links`);
    assert.equal(read.status, 200);
    const clear = await call("PATCH", `/${fx.doc}/pi-link`, { pi_document_id: null });
    assert.equal(clear.status, 200);
    assert.equal(await piLink(fx.doc), null);

    await setPiLinkRaw(fx.doc, fx.piOther);
    const fix = await call("PATCH", `/${fx.doc}/pi-link`, { pi_document_id: fx.piOwn });
    assert.equal(fix.status, 200);
    assert.equal(await piLink(fx.doc), fx.piOwn);
  });

  it("a stored wrong-brand PI link does not satisfy the ISI/PI review gate", async () => {
    const tdb = getTenantDb(appDb, T1);
    await setPiLinkRaw(fx.doc, fx.piOther);
    await assert.rejects(
      () => validateIsiPiLinkage(tdb, fx.doc),
      (e: unknown) => e instanceof IsiPiLinkageError && e.violation.missing_safety_link === true,
    );
    await setPiLinkRaw(fx.doc, fx.piOwn);
    await validateIsiPiLinkage(tdb, fx.doc);
  });
});
