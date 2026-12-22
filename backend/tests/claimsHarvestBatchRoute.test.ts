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

// POST /api/documents/:id/harvest-claims/create-batch — the route-level guards
// the service tests cannot see: who may call it, the confirm_count safeguard,
// and that a real call lands as drafts with per-item results.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fx { medical: number; viewer: number; doc: number; viewerDoc: number; piSection: number; safety: number }
let fx: Fx;
let actor = { userId: 0 };
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status, harvest_claims_enabled) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active', true)", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const roleMed = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const roleView = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Initiator', 'initiator', '', 0)");
  const medical = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')");
  const viewer = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('init@w.com', 'x', 'Init', 'active')");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [medical, roleMed]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [viewer, roleView]);
  const brand = await id("INSERT INTO brands (name) VALUES ('Brand-X')");
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleMed]);
  const pi = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand]);
  const piSection = await id("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'Clinical Studies')", [pi]);
  const safety = await id(
    "INSERT INTO claims (claim_text, claim_type, brand_id, approval_status, created_by) VALUES ('Synthetic approved safety claim.', 'safety', ?, 'approved', ?)",
    [brand, medical],
  );
  const atdb = getTenantDb(appDb, TENANT_ID);
  // Created by the Medical user so canRead holds without depending on stage routing.
  const doc = Number((await atdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
     VALUES (?, ?, 'WCK-2026-0001', 'Synthetic PI', ?, ?, 'promotional', ?)`,
    [ot, lc, draft, medical, brand],
  )).lastInsertRowid);
  // A document the Initiator can read (they created it), so the 403 below is
  // the ROLE check and not the earlier read check.
  const viewerDoc = Number((await atdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
     VALUES (?, ?, 'WCK-2026-0002', 'Initiator doc', ?, ?, 'promotional', ?)`,
    [ot, lc, draft, viewer, brand],
  )).lastInsertRowid);
  return { medical, viewer, doc, viewerDoc, piSection, safety };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsRouter);
  return app;
}

async function post(body: unknown, docId = fx.doc): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/documents/${docId}/harvest-claims/create-batch`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const item = (over: Record<string, unknown> = {}) => ({
  client_id: "a", claim_text: "Synthetic efficacy claim.", claim_type: "efficacy",
  pi_section_links: [{ pi_section_id: fx.piSection }], paired_claim_ids: [fx.safety], paired_with_client_ids: [], ...over,
});

describe("POST /api/documents/:id/harvest-claims/create-batch", () => {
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

  it("refuses a user without the Claims Library write role", async () => {
    actor = { userId: fx.viewer };
    const r = await post({ items: [item()], confirm_count: 1 }, fx.viewerDoc);
    assert.equal(r.status, 403);
    assert.match(r.body.error, /Medical Reviewer or Tenant Admin/);
  });

  it("requires confirm_count to equal the number of claims, and creates nothing otherwise", async () => {
    actor = { userId: fx.medical };
    const before = Number((await pool.query("SELECT COUNT(*) n FROM claims")).rows[0].n);
    for (const bad of [undefined, 0, 2, "x"]) {
      const r = await post({ items: [item()], confirm_count: bad });
      assert.equal(r.status, 400, `confirm_count=${String(bad)}`);
      assert.equal(r.body.error, "confirm_count_mismatch");
    }
    assert.equal(Number((await pool.query("SELECT COUNT(*) n FROM claims")).rows[0].n), before, "a refused call must create nothing");
  });

  it("rejects an empty batch and an unknown document", async () => {
    actor = { userId: fx.medical };
    assert.equal((await post({ items: [], confirm_count: 0 })).status, 400);
    const res = await fetch(`${baseUrl}/api/documents/999999/harvest-claims/create-batch`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [item()], confirm_count: 1 }),
    });
    assert.equal(res.status, 404);
  });

  it("creates drafts with per-item results, submits what clears the gates, and audits each claim", async () => {
    actor = { userId: fx.medical };
    const startedAt = new Date(Date.now() - 1000).toISOString();
    const r = await post({
      confirm_count: 3,
      items: [
        item({ client_id: "ready", submit: true }),
        item({ client_id: "nopair", paired_claim_ids: [], submit: true }),
        item({ client_id: "bad", claim_type: "miracle" }),
      ],
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.requested, 3);
    assert.equal(r.body.created, 2);
    assert.equal(r.body.failed, 1);
    assert.equal(r.body.submitted, 1);
    const by = Object.fromEntries(r.body.results.map((x: { client_id: string }) => [x.client_id, x]));
    assert.equal(by.ready.submitted, true);
    assert.match(by.nopair.submit_error, /paired safety claim/);
    assert.equal(by.bad.ok, false);

    const rows = (await pool.query("SELECT id, approval_status FROM claims WHERE id = ANY($1)", [[by.ready.claim_id, by.nopair.claim_id]])).rows;
    const st = Object.fromEntries(rows.map((x) => [x.id, x.approval_status]));
    assert.equal(st[by.ready.claim_id], "under_review");
    assert.equal(st[by.nopair.claim_id], "draft");
    assert.ok(!Object.values(st).includes("approved"), "no path from here reaches approved");

    // Audit is written fire-and-forget; give it a moment.
    await new Promise((res) => setTimeout(res, 400));
    // system_audit_log is append-only and survives truncateAllTenants (and claim
    // ids restart each run), so scope the count to rows written during this test.
    const audits = await pool.query(
      "SELECT COUNT(*) n FROM system_audit_log WHERE action = 'claim.harvested' AND created_at >= $1 AND (after_json::jsonb->>'claim_id')::int = ANY($2)",
      [startedAt, [by.ready.claim_id, by.nopair.claim_id]],
    );
    assert.equal(Number(audits.rows[0].n), 2, "one audit row per created claim, none for the failed one");
  });
});
