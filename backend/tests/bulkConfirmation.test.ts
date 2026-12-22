import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import bcrypt from "bcryptjs";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { requireUser } from "../src/middleware/auth.js";
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import { waitForBulkJobsIdle } from "../src/services/bulkJobs.js";
import { BULK_CONFIRM_THRESHOLD } from "../src/services/bulkSelection.js";

// M5: destructive bulk endpoints above BULK_CONFIRM_THRESHOLD documents need
// confirm_count equal to the number of documents in the request.
const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);
const ADMIN_PASSWORD = "correct horse";
const ADMIN_HASH = bcrypt.hashSync(ADMIN_PASSWORD, 4);

interface Fx { admin: number; reviewer: number; review: number; holdId: number; binderId: number; doc: number }

async function resetDb(): Promise<void> {
  await waitForBulkJobsIdle();
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; } catch (e) {
      if (attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const roleAdmin = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Tenant Admin', 'tenant-admin', '', 0)");
  const roleReviewer = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Reviewer', 'reviewer', '', 0)");
  // M6: legal-hold removal re-verifies the admin's password.
  const admin = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('admin@h.com', ?, 'Admin', 'active')", [ADMIN_HASH]);
  const reviewer = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('rev@h.com', 'x', 'Rev', 'active')");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [reviewer, roleReviewer]);
  const brand = await id("INSERT INTO brands (name) VALUES ('Glycomet')");
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'HET')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleAdmin]);
  const review = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Review', 'review', 1, ?)", [lc, roleReviewer]);
  await id(
    "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, required_role_id) VALUES (?, ?, ?, 'Submit', ?)",
    [lc, draft, review, roleAdmin],
  );
  const holdId = await id("INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Matter', 'r', 'active', ?)", [admin]);
  const binderId = await id("INSERT INTO document_binders (name, created_by) VALUES ('Q3', ?)", [admin]);

  const atdb = getTenantDb(appDb, TENANT_ID);
  const doc = Number((await atdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
     VALUES (?, ?, 'HET-2026-0001', 'Doc 1', ?, ?, 'promotional', ?)`,
    [ot, lc, draft, admin, brand],
  )).lastInsertRowid);
  const v = Number((await atdb.run(
    "INSERT INTO document_versions (document_id, version_number, data_json, major_version, minor_version, created_by) VALUES (?, 1, '{}', 0, 1, ?)",
    [doc, admin],
  )).lastInsertRowid);
  await atdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [v, doc]);
  return { admin, reviewer, review, holdId, binderId, doc };
}

async function withFx(fn: (fx: Fx) => Promise<void>): Promise<void> {
  await resetDb();
  const fx = await seed();
  try { await fn(fx); } finally { await resetDb(); }
}

let actor = { userId: 0, tenantId: TENANT_ID };
let server: http.Server;
let baseUrl = "";

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: actor.tenantId, passwordChangedAt: null,
      // A fresh id per request keeps the 5/min/session re-auth throttle out of these tests.
      id: `s-${Math.random()}`,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsBulkRouter);
  app.use("/api/documents", requireUser, (_req, res) => { res.status(404).json({ error: "fallthrough" }); });
  return app;
}

async function api(p: string, body: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}${p}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  server = http.createServer(buildApp());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await resetDb().catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

/** The real document plus (n - 1) ids that do not exist (they fail per document in the job). */
function idsOf(fx: Fx, n: number): number[] {
  return [fx.doc, ...Array.from({ length: n - 1 }, (_, i) => 900_000 + i)];
}

const DESTRUCTIVE: Array<{ name: string; path: string; body: (fx: Fx) => Record<string, unknown> }> = [
  { name: "archive", path: "/api/documents/bulk/archive", body: () => ({}) },
  { name: "legal hold add", path: "/api/documents/bulk/legal-hold", body: (fx) => ({ hold_id: fx.holdId, mode: "add", cascade: false }) },
  { name: "legal hold remove", path: "/api/documents/bulk/legal-hold", body: (fx) => ({ hold_id: fx.holdId, mode: "remove", reason: "Matter settled", password: ADMIN_PASSWORD }) },
  { name: "edit fields", path: "/api/documents/bulk/update", body: () => ({ updates: { division_id: null } }) },
  { name: "change state", path: "/api/documents/bulk/transition", body: (fx) => ({ target_stage_id: fx.review }) },
  { name: "reassign", path: "/api/documents/bulk/reassign", body: (fx) => ({ to_user_id: fx.reviewer }) },
];

describe("M5: typed confirmation for destructive bulk actions", () => {
  for (const ep of DESTRUCTIVE) {
    it(`${ep.name}: none needed at the threshold; above it confirm_count must equal the document count`, async () => {
      await withFx(async (fx) => {
        actor = { userId: fx.admin, tenantId: TENANT_ID };

        const atThreshold = await api(ep.path, { ...ep.body(fx), document_ids: idsOf(fx, BULK_CONFIRM_THRESHOLD) });
        assert.equal(atThreshold.status, 202, JSON.stringify(atThreshold.body));
        await waitForBulkJobsIdle();

        const above = idsOf(fx, BULK_CONFIRM_THRESHOLD + 1);
        const missing = await api(ep.path, { ...ep.body(fx), document_ids: above });
        assert.equal(missing.status, 400);
        assert.equal(missing.body.error, "confirmation_required");
        assert.equal(missing.body.expected_count, above.length);
        assert.equal(missing.body.threshold, BULK_CONFIRM_THRESHOLD);

        const wrong = await api(ep.path, { ...ep.body(fx), document_ids: above, confirm_count: above.length - 1 });
        assert.equal(wrong.status, 400);
        assert.equal(wrong.body.error, "confirmation_required");
        assert.equal(wrong.body.expected_count, above.length);

        // Duplicate ids are not counted twice: the expected count is the distinct documents.
        const dup = await api(ep.path, { ...ep.body(fx), document_ids: [...above, fx.doc], confirm_count: above.length + 1 });
        assert.equal(dup.status, 400);
        assert.equal(dup.body.expected_count, above.length);

        const ok = await api(ep.path, { ...ep.body(fx), document_ids: above, confirm_count: above.length });
        assert.equal(ok.status, 202, JSON.stringify(ok.body));
        assert.equal(ok.body.total, above.length);
        await waitForBulkJobsIdle();
      });
    });
  }

  it("the endpoint's own validation still answers first (no confirmation prompt for a bad request)", async () => {
    await withFx(async (fx) => {
      actor = { userId: fx.admin, tenantId: TENANT_ID };
      const res = await api("/api/documents/bulk/legal-hold", { document_ids: idsOf(fx, BULK_CONFIRM_THRESHOLD + 1), hold_id: 999_999 });
      assert.equal(res.status, 404);
      assert.equal(res.body.error, "hold_not_found");
    });
  });

  it("non-destructive endpoints are unaffected", async () => {
    await withFx(async (fx) => {
      actor = { userId: fx.admin, tenantId: TENANT_ID };
      const ids = idsOf(fx, BULK_CONFIRM_THRESHOLD + 5);
      const binder = await api("/api/documents/bulk/binder-add", { document_ids: ids, binder_id: fx.binderId });
      assert.equal(binder.status, 202, JSON.stringify(binder.body));
      await waitForBulkJobsIdle();

      const perms = await api("/api/documents/bulk/calculate-permissions", { action: "binder_add", document_ids: ids });
      assert.equal(perms.status, 200);
      assert.equal(perms.body.confirm_threshold, null, "binder-add never needs the typed confirmation");
      for (const action of ["export", "cart_add"]) {
        const r = await api("/api/documents/bulk/calculate-permissions", { action, document_ids: ids });
        assert.equal(r.body.confirm_threshold, null, action);
      }
      for (const action of ["archive", "legal_hold", "update_fields", "update_division", "transition", "reassign"]) {
        const r = await api("/api/documents/bulk/calculate-permissions", { action, document_ids: ids });
        assert.equal(r.body.confirm_threshold, BULK_CONFIRM_THRESHOLD, action);
      }
    });
  });
});
