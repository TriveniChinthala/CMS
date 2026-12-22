import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import documentsRouter from "../src/routes/documents.js";

// CMS-275 (dev-server F7 / D-new-3): after DELETE /api/documents/:id/claims/:claimId
// the document's where-used still listed the claim, because the per-document
// claim_pi_sections mirror rows written on link were left behind. Unlink now
// removes that document's mirror rows for that claim only, and where-used only
// lists claims still linked through document_claims (covers stale rows too).

const T1 = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fx { owner: number; docA: number; docB: number; claim: number; staleClaim: number; section: number }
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
  const section = await id("INSERT INTO pi_sections (pi_document_id, section_name, content, ordinal) VALUES (?, 'Clinical Studies', 'x', 1)", [pi]);
  const claim = await id(
    "INSERT INTO claims (claim_text, claim_type, approval_status, brand_id, molecule_id, created_by) VALUES ('Works well', 'mechanism', 'approved', ?, ?, ?)",
    [brand, molecule, owner],
  );
  const staleClaim = await id(
    "INSERT INTO claims (claim_text, claim_type, approval_status, brand_id, molecule_id, created_by) VALUES ('Old link', 'mechanism', 'approved', ?, ?, ?)",
    [brand, molecule, owner],
  );
  for (const c of [claim, staleClaim]) {
    await t1.run("INSERT INTO claim_pi_sections (claim_id, pi_section_id) VALUES (?, ?)", [c, section]);
  }
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleOwner]);
  const tdb = getTenantDb(appDb, T1);
  const doc = async (num: string) => Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?)`,
    [ot, lc, num, num, draft, owner, brand],
  )).lastInsertRowid);
  const docA = await doc("WCK-2026-0001");
  const docB = await doc("WCK-2026-0002");
  // A stale mirror row left behind by an unlink made before this fix.
  await t1.run("INSERT INTO claim_pi_sections (claim_id, pi_section_id, document_id) VALUES (?, ?, ?)", [staleClaim, section, docA]);
  return { owner, docA, docB, claim, staleClaim, section };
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

const mirrorRows = async (claimId: number, docId: number | null) => Number((await pool.query(
  "SELECT COUNT(*) n FROM claim_pi_sections WHERE claim_id = $1 AND document_id IS NOT DISTINCT FROM $2", [claimId, docId],
)).rows[0].n);
const whereUsedClaimIds = async (docId: number): Promise<number[]> => {
  const r = await call("GET", `/${docId}/where-used`);
  assert.equal(r.status, 200);
  return r.body.linkedClaims.map((c: { id: number }) => c.id);
};

describe("unlinking a claim removes it from the document's where-used (CMS-275)", () => {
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

  it("unlink deletes only this document's mirror rows for the claim", async () => {
    for (const d of [fx.docA, fx.docB]) {
      assert.equal((await call("POST", `/${d}/claims`, { claim_id: fx.claim })).status, 201);
      assert.equal(await mirrorRows(fx.claim, d), 1);
    }
    assert.ok((await whereUsedClaimIds(fx.docA)).includes(fx.claim));

    assert.equal((await call("DELETE", `/${fx.docA}/claims/${fx.claim}`)).status, 200);
    assert.equal(await mirrorRows(fx.claim, fx.docA), 0);
    assert.equal(await mirrorRows(fx.claim, fx.docB), 1, "other document keeps its mirror row");
    assert.equal(await mirrorRows(fx.claim, null), 1, "library-level row untouched");
    assert.equal(await mirrorRows(fx.staleClaim, fx.docA), 1, "other claim on the same document untouched");

    assert.ok(!(await whereUsedClaimIds(fx.docA)).includes(fx.claim));
    assert.ok((await whereUsedClaimIds(fx.docB)).includes(fx.claim));
  });

  it("where-used ignores a stale mirror row whose document link no longer exists", async () => {
    assert.ok(!(await whereUsedClaimIds(fx.docA)).includes(fx.staleClaim));
  });

  it("relinking after unlink shows the claim again", async () => {
    assert.equal((await call("POST", `/${fx.docA}/claims`, { claim_id: fx.claim })).status, 201);
    assert.equal(await mirrorRows(fx.claim, fx.docA), 1);
    assert.ok((await whereUsedClaimIds(fx.docA)).includes(fx.claim));
  });
});
