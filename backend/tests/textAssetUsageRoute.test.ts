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

// CMS-276 (D276-1): POST /api/admin/text-assets/:id/usage records that a
// snippet was inserted into a document, so it takes the DOCUMENT's edit gate
// (creator or canEdit on the current stage; a locked document always refuses),
// the same one the design editor's own save and claim linking use.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

interface Fx { creator: number; stageOwner: number; reader: number; asset: number; doc: number; lockedDoc: number }
let fx: Fx;
let actor = { userId: 0 };
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const roleAuthor = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Initiator', 'initiator', '', 0)");
  const roleOwner = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const roleReader = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Brand Manager', 'brand-manager', '', 0)");
  const user = async (email: string, roleId: number) => {
    const u = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, roleId]);
    return u;
  };
  const creator = await user("author@w.com", roleAuthor);
  const stageOwner = await user("med@w.com", roleOwner);
  const reader = await user("reader@w.com", roleReader);
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleOwner]);
  const approved = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, issues_approval_code) VALUES (?, 'Approved', 'approved', 1, ?, 1)",
    [lc, roleOwner],
  );
  const doc = await id(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES (?, ?, 'WCK-2026-0001', 'Draft doc', ?, ?, 'promotional')`,
    [ot, lc, draft, creator],
  );
  const lockedDoc = await id(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES (?, ?, 'WCK-2026-0002', 'Approved doc', ?, ?, 'promotional')`,
    [ot, lc, approved, creator],
  );
  const asset = await id(
    `INSERT INTO text_assets (name, asset_type, content, approval_status, created_by)
     VALUES ('Boilerplate', 'boilerplate', 'approved safety text', 'approved', ?)`,
    [stageOwner],
  );
  return { creator, stageOwner, reader, asset, doc, lockedDoc };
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
  app.use("/api/admin/text-assets", requireTenant, textAssetsRouter);
  return app;
}

async function use(documentId: number): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/admin/text-assets/${fx.asset}/usage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ document_id: documentId, usage_context: "body_text" }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const usageCount = async () =>
  Number((await pool.query("SELECT COUNT(*) n FROM text_asset_usages WHERE text_asset_id = $1", [fx.asset])).rows[0].n);

describe("POST /api/admin/text-assets/:id/usage takes the document edit gate (CMS-276)", () => {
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

  it("refuses a user who cannot edit the document and records nothing", async () => {
    actor = { userId: fx.reader };
    const before = await usageCount();
    const r = await use(fx.doc);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, "forbidden");
    assert.equal(await usageCount(), before);
  });

  it("refuses a locked (approved) document even for its creator and stage owner", async () => {
    const before = await usageCount();
    for (const u of [fx.creator, fx.stageOwner]) {
      actor = { userId: u };
      const r = await use(fx.lockedDoc);
      assert.equal(r.status, 403);
      assert.equal(r.body.error, "document_locked");
    }
    assert.equal(await usageCount(), before);
  });

  it("records the use for the creator and for the current stage owner", async () => {
    const before = await usageCount();
    for (const u of [fx.creator, fx.stageOwner]) {
      actor = { userId: u };
      const r = await use(fx.doc);
      assert.equal(r.status, 201);
      assert.equal(r.body.usage.document_id, fx.doc);
    }
    assert.equal(await usageCount(), before + 2);
  });
});
