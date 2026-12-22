import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { addIsiLink } from "../src/services/isiPiLinkage.js";
import documentsRouter from "../src/routes/documents.js";

// CMS-277 (D277-2): the ISI link add/remove and PI link routes must refuse a
// locked (approved) document with the same 403 document_locked the claim-link
// routes use, and keep working on an editable one.

const T1 = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fx { owner: number; doc: number; lockedDoc: number; isiDoc: number; pi: number }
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
  const brand = await id("INSERT INTO brands (name, molecule_id) VALUES ('Verix', ?)", [molecule]);
  const pi = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand]);
  const isiTax = await id(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order)
     VALUES ('important_safety_information', 'Important Safety Information', 'Reference', 10)`,
  );
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleOwner]);
  const approved = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, issues_approval_code) VALUES (?, 'Approved', 'approved', 1, ?, 1)",
    [lc, roleOwner],
  );
  const tdb = getTenantDb(appDb, T1);
  const doc = async (num: string, stage: number, typeId: number | null) => Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id, document_type_id)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?, ?)`,
    [ot, lc, num, num, stage, owner, brand, typeId],
  )).lastInsertRowid);
  const isiDoc = await doc("WCK-2026-0001", draft, isiTax);
  const d = await doc("WCK-2026-0002", draft, null);
  const lockedDoc = await doc("WCK-2026-0003", approved, null);
  await addIsiLink(tdb, lockedDoc, isiDoc);
  await tdb.run("UPDATE documents SET pi_document_id = ? WHERE id = ?", [pi, lockedDoc]);
  return { owner, doc: d, lockedDoc, isiDoc, pi };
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

const isiLinkCount = async (docId: number) => Number((await pool.query(
  "SELECT COUNT(*) n FROM document_references WHERE source_document_id = $1 AND reference_type = 'isi'", [docId],
)).rows[0].n);
const piLink = async (docId: number) => (await pool.query("SELECT pi_document_id FROM documents WHERE id = $1", [docId])).rows[0].pi_document_id;

describe("ISI / PI link routes respect the document lock (CMS-277)", () => {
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

  it("refuses to add or remove an ISI link on a locked document", async () => {
    const add = await call("POST", `/${fx.lockedDoc}/isi-links`, { isi_document_id: fx.isiDoc });
    assert.equal(add.status, 403);
    assert.equal(add.body.error, "document_locked");
    const del = await call("DELETE", `/${fx.lockedDoc}/isi-links/${fx.isiDoc}`);
    assert.equal(del.status, 403);
    assert.equal(del.body.error, "document_locked");
    assert.equal(await isiLinkCount(fx.lockedDoc), 1);
  });

  it("refuses to change or clear the PI link on a locked document", async () => {
    for (const value of [null, fx.pi]) {
      const r = await call("PATCH", `/${fx.lockedDoc}/pi-link`, { pi_document_id: value });
      assert.equal(r.status, 403);
      assert.equal(r.body.error, "document_locked");
    }
    assert.equal(await piLink(fx.lockedDoc), fx.pi);
  });

  it("still adds and removes ISI links and sets the PI link on an editable document", async () => {
    const add = await call("POST", `/${fx.doc}/isi-links`, { isi_document_id: fx.isiDoc });
    assert.equal(add.status, 201);
    assert.equal(await isiLinkCount(fx.doc), 1);
    const del = await call("DELETE", `/${fx.doc}/isi-links/${fx.isiDoc}`);
    assert.equal(del.status, 200);
    assert.equal(await isiLinkCount(fx.doc), 0);
    const pi = await call("PATCH", `/${fx.doc}/pi-link`, { pi_document_id: fx.pi });
    assert.equal(pi.status, 200);
    assert.equal(await piLink(fx.doc), fx.pi);
  });
});
