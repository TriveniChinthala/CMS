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
import legalHoldsRouter from "../src/routes/admin/legal-holds.js";
import { createBulkJob, getBulkJob, runBulkJob, waitForBulkJobsIdle } from "../src/services/bulkJobs.js";
import { BULK_CONFIRM_THRESHOLD } from "../src/services/bulkSelection.js";
import { HOLD_REMOVAL_REASON_MAX } from "../src/services/dam/legal-hold.js";

// M6: removing documents from a legal hold needs a reason and password
// re-authentication (bulk and single-document paths), and releases the
// documents the removed one cascaded onto the hold — unless they are still
// held for another reason.
const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);
const PASSWORD = "correct horse";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

interface Fx { admin: number; holdId: number; otherHoldId: number; docs: number[] }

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
  const admin = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('admin@h.com', ?, 'Admin', 'active')", [PASSWORD_HASH]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin, roleAdmin]);
  const brand = await id("INSERT INTO brands (name) VALUES ('Glycomet')");
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'HET')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleAdmin]);
  const holdId = await id("INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Matter', 'r', 'active', ?)", [admin]);
  const otherHoldId = await id("INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Other', 'r', 'active', ?)", [admin]);
  const docs: number[] = [];
  for (let i = 1; i <= 5; i++) {
    docs.push(await id(
      `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
       VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?)`,
      [ot, lc, `HET-2026-000${i}`, `Doc ${i}`, draft, admin, brand],
    ));
  }
  return { admin, holdId, otherHoldId, docs };
}

async function withFx(fn: (fx: Fx) => Promise<void>): Promise<void> {
  await resetDb();
  const fx = await seed();
  actor = { userId: fx.admin, tenantId: TENANT_ID, sessionId: null };
  try { await fn(fx); } finally { await resetDb(); }
}

let actor: { userId: number; tenantId: number; sessionId: string | null } = { userId: 0, tenantId: TENANT_ID, sessionId: null };
let server: http.Server;
let baseUrl = "";

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}${p}`, {
    method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: actor.tenantId, passwordChangedAt: null,
      // A fresh session per request unless a test pins one (the throttle test).
      id: actor.sessionId ?? `s-${Math.random()}`,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsBulkRouter);
  app.use("/api/admin/legal-holds", requireUser, legalHoldsRouter);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await resetDb().catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

async function translate(source: number, translated: number, lang = "vi"): Promise<void> {
  await getTenantDb(appDb, TENANT_ID).run(
    `INSERT INTO document_translations (source_document_id, translated_document_id, target_language_code, target_language_label, target_country_code)
     VALUES (?, ?, ?, 'L', 'VN')`, [source, translated, lang],
  );
}

async function addToHold(holdId: number, ids: number[], cascade = true): Promise<void> {
  const r = await api("POST", `/api/admin/legal-holds/${holdId}/items${cascade ? "" : "?cascade=0"}`, {
    items: ids.map((id) => ({ item_type: "document", item_id: id })),
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}

async function held(holdId: number): Promise<number[]> {
  const rows = await getTenantDb(appDb, TENANT_ID).all<{ item_id: number }>(
    "SELECT item_id FROM legal_hold_items WHERE legal_hold_id = ? ORDER BY item_id", [holdId],
  );
  return rows.map((r) => Number(r.item_id));
}

async function auditMark(): Promise<number> {
  return Number((await appDb.get<{ max: string | null }>("SELECT MAX(id) AS max FROM system_audit_log"))?.max ?? 0);
}

async function bulkRemove(fx: Fx, ids: number[], extra: Record<string, unknown> = {}) {
  return api("POST", "/api/documents/bulk/legal-hold", {
    document_ids: ids, hold_id: fx.holdId, mode: "remove", reason: "Matter settled", password: PASSWORD, ...extra,
  });
}

describe("M6: bulk legal-hold removal needs a reason and re-authentication", () => {
  it("rejects a missing / blank / over-long reason with 400 and leaves the hold untouched", async () => {
    await withFx(async (fx) => {
      const [a] = fx.docs;
      await addToHold(fx.holdId, [a]);
      for (const reason of [undefined, "", "   "]) {
        const r = await bulkRemove(fx, [a], { reason });
        assert.equal(r.status, 400);
        assert.equal(r.body.error, "reason_required");
      }
      const long = await bulkRemove(fx, [a], { reason: "x".repeat(HOLD_REMOVAL_REASON_MAX + 1) });
      assert.equal(long.status, 400);
      assert.equal(long.body.error, "reason_too_long");
      assert.deepEqual(await held(fx.holdId), [a]);
    });
  });

  it("rejects a missing password (400) and a wrong one (401), auditing the failure without the password", async () => {
    await withFx(async (fx) => {
      const [a] = fx.docs;
      await addToHold(fx.holdId, [a]);
      const mark = await auditMark();
      const none = await bulkRemove(fx, [a], { password: undefined });
      assert.equal(none.status, 400);
      assert.equal(none.body.error, "password_required");
      const wrong = await bulkRemove(fx, [a], { password: "wrong-password-123" });
      assert.equal(wrong.status, 401);
      assert.equal(wrong.body.error, "invalid_credentials");
      assert.deepEqual(await held(fx.holdId), [a]);
      const fails = await appDb.all<{ id: number }>(
        "SELECT id FROM system_audit_log WHERE id > ? AND action = 'legal_hold.reauth_failed'", [mark],
      );
      assert.equal(fails.length, 2);
      const all = JSON.stringify(await appDb.all("SELECT * FROM system_audit_log WHERE id > ?", [mark]));
      assert.ok(!all.includes("wrong-password-123"), "the password is never written to the audit log");
      const jobs = await appDb.get<{ n: string }>("SELECT COUNT(*) AS n FROM bulk_jobs WHERE tenant_id = ?", [TENANT_ID]);
      assert.equal(Number(jobs!.n), 0, "no job is queued without re-authentication");
    });
  });

  it("throttles password attempts like every other re-auth (429 after 5 a minute per session)", async () => {
    await withFx(async (fx) => {
      const [a] = fx.docs;
      await addToHold(fx.holdId, [a]);
      actor.sessionId = `throttle-${Math.random()}`;
      for (let i = 0; i < 5; i++) assert.equal((await bulkRemove(fx, [a], { password: "nope" })).status, 401);
      const sixth = await bulkRemove(fx, [a]);
      assert.equal(sixth.status, 429, "even the right password is refused once throttled");
      assert.equal(sixth.body.error, "rate_limited");
    });
  });

  it("with a reason and the right password: the job runs, the reason is on the job and in every audit row", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await addToHold(fx.holdId, [a, b], false);
      const mark = await auditMark();
      const r = await bulkRemove(fx, [a, b], { reason: "  Matter settled  " });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      await waitForBulkJobsIdle();
      const job = (await getBulkJob(appDb, TENANT_ID, r.body.job_id))!;
      assert.equal(job.status, "completed");
      assert.equal(job.params.reason, "Matter settled");
      assert.equal(job.params.password, undefined, "the password never reaches the job");
      assert.equal(job.summary!.reason, "Matter settled");
      assert.equal(job.summary!.removed, 2);
      assert.equal(job.summary!.cascade_released, 0);
      assert.deepEqual(await held(fx.holdId), []);
      const audits = await appDb.all<{ reason: string | null; after_json: string }>(
        "SELECT reason, after_json FROM system_audit_log WHERE id > ? AND action = 'legal_hold.remove_item'", [mark],
      );
      assert.equal(audits.length, 2);
      for (const a2 of audits) {
        assert.equal(a2.reason, "Matter settled");
        assert.equal(JSON.parse(a2.after_json).reason, "Matter settled");
      }
      const all = JSON.stringify(await appDb.all("SELECT * FROM system_audit_log WHERE id > ?", [mark]));
      assert.ok(!all.includes(PASSWORD), "the password is never written to the audit log");
    });
  });

  it("a remove job queued without the route's re-authentication refuses to run", async () => {
    await withFx(async (fx) => {
      const [a] = fx.docs;
      await addToHold(fx.holdId, [a]);
      // Even a caller-supplied _reauth_at is stripped by createBulkJob.
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.admin, {
        action: "legal_hold", documentIds: [a], params: { hold_id: fx.holdId, mode: "remove", reason: "x", _reauth_at: "now" },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      assert.equal((await getBulkJob(appDb, TENANT_ID, jobId))!.status, "failed");
      assert.deepEqual(await held(fx.holdId), [a]);
    });
  });

  it("M5's confirm_count is still required above the threshold, before re-authentication", async () => {
    await withFx(async (fx) => {
      const ids = [...fx.docs, ...Array.from({ length: BULK_CONFIRM_THRESHOLD }, (_, i) => 900_000 + i)];
      const r = await bulkRemove(fx, ids, { password: "wrong" });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "confirmation_required");
      const ok = await bulkRemove(fx, ids, { confirm_count: ids.length });
      assert.equal(ok.status, 202, JSON.stringify(ok.body));
      await waitForBulkJobsIdle();
    });
  });

  it("adding to a hold is unchanged: no reason or password needed", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await translate(a, b);
      const r = await api("POST", "/api/documents/bulk/legal-hold", { document_ids: [a], hold_id: fx.holdId, mode: "add" });
      assert.equal(r.status, 202);
      await waitForBulkJobsIdle();
      assert.equal((await getBulkJob(appDb, TENANT_ID, r.body.job_id))!.summary!.cascade_added, 1);
      assert.deepEqual(await held(fx.holdId), [a, b].sort((x, y) => x - y));
    });
  });
});

describe("M6: removal releases what the cascade added — and only that", () => {
  it("A held with cascaded B: removing A releases B, reported on the job and audited", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await translate(a, b);
      await addToHold(fx.holdId, [a]);
      assert.deepEqual(await held(fx.holdId), [a, b].sort((x, y) => x - y));
      const mark = await auditMark();
      const r = await bulkRemove(fx, [a]);
      assert.equal(r.status, 202);
      await waitForBulkJobsIdle();
      const job = (await getBulkJob(appDb, TENANT_ID, r.body.job_id))!;
      assert.equal(job.summary!.cascade_released, 1);
      assert.deepEqual(job.summary!.cascade_released_document_ids, [b]);
      assert.deepEqual(await held(fx.holdId), []);
      const audits = (await appDb.all<{ before_json: string; reason: string | null }>(
        "SELECT before_json, reason FROM system_audit_log WHERE id > ? AND action = 'legal_hold.remove_item' ORDER BY id", [mark],
      )).map((x) => ({ ...x, before: JSON.parse(x.before_json) as { item_id: number; released_with?: number; cascade_released?: number[] } }));
      assert.equal(audits.length, 2);
      const forA = audits.find((x) => x.before.item_id === a)!;
      assert.deepEqual(forA.before.cascade_released, [b]);
      const forB = audits.find((x) => x.before.item_id === b)!;
      assert.equal(forB.before.released_with, a);
      assert.equal(forB.reason, "Matter settled");
      const links = await appDb.get<{ n: string }>("SELECT COUNT(*) AS n FROM legal_hold_item_cascades WHERE legal_hold_id = ?", [fx.holdId]);
      assert.equal(Number(links!.n), 0);
    });
  });

  it("B also added directly stays held", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await translate(a, b);
      await addToHold(fx.holdId, [a]);
      await addToHold(fx.holdId, [b], false); // named directly as well
      const r = await bulkRemove(fx, [a]);
      await waitForBulkJobsIdle();
      assert.equal((await getBulkJob(appDb, TENANT_ID, r.body.job_id))!.summary!.cascade_released, 0);
      assert.deepEqual(await held(fx.holdId), [b]);
    });
  });

  it("B cascaded from another held document stays until that one is removed too", async () => {
    await withFx(async (fx) => {
      const [a, b, c] = fx.docs;
      await translate(a, b, "vi");
      await translate(c, b, "th");
      await addToHold(fx.holdId, [a, c]);
      await bulkRemove(fx, [a]);
      await waitForBulkJobsIdle();
      assert.deepEqual(await held(fx.holdId), [b, c].sort((x, y) => x - y), "B is still reached from C");
      await bulkRemove(fx, [c]);
      await waitForBulkJobsIdle();
      assert.deepEqual(await held(fx.holdId), [], "the last reason for holding B is gone");
    });
  });

  it("a cascade on one hold never releases the document from another hold", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await translate(a, b);
      await addToHold(fx.holdId, [a]);
      await addToHold(fx.otherHoldId, [b], false);
      await bulkRemove(fx, [a]);
      await waitForBulkJobsIdle();
      assert.deepEqual(await held(fx.holdId), []);
      assert.deepEqual(await held(fx.otherHoldId), [b]);
    });
  });

  it("rows from before migration 121 count as directly held and are never auto-released", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await translate(a, b);
      const tdb = getTenantDb(appDb, TENANT_ID);
      // Inserted the way the old code did: no added_directly, no cascade link.
      await tdb.run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [fx.holdId, a]);
      await tdb.run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [fx.holdId, b]);
      await bulkRemove(fx, [a]);
      await waitForBulkJobsIdle();
      assert.deepEqual(await held(fx.holdId), [b]);
    });
  });
});

describe("M6: single-document removal (admin legal-holds screen) follows the same rule", () => {
  it("DELETE /:id/items/:itemId needs a reason and the password, and releases the cascade", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await translate(a, b);
      await addToHold(fx.holdId, [a]);
      const row = await getTenantDb(appDb, TENANT_ID).get<{ id: number }>(
        "SELECT id FROM legal_hold_items WHERE legal_hold_id = ? AND item_id = ?", [fx.holdId, a],
      );
      const url = `/api/admin/legal-holds/${fx.holdId}/items/${row!.id}`;
      const noReason = await api("DELETE", url, { password: PASSWORD });
      assert.equal(noReason.status, 400);
      assert.equal(noReason.body.error, "reason_required");
      const noBody = await api("DELETE", url);
      assert.equal(noBody.status, 400);
      const wrong = await api("DELETE", url, { reason: "Settled", password: "nope" });
      assert.equal(wrong.status, 401);
      assert.deepEqual(await held(fx.holdId), [a, b].sort((x, y) => x - y));

      const mark = await auditMark();
      const ok = await api("DELETE", url, { reason: "Settled", password: PASSWORD });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.cascade_released, 1);
      assert.deepEqual(await held(fx.holdId), []);
      const audits = await appDb.all<{ reason: string | null }>(
        "SELECT reason FROM system_audit_log WHERE id > ? AND action = 'legal_hold.remove_item'", [mark],
      );
      assert.equal(audits.length, 2);
      for (const x of audits) assert.equal(x.reason, "Settled");

      const missing = await api("DELETE", url, { reason: "Settled", password: PASSWORD });
      assert.equal(missing.status, 404);
    });
  });

  it("POST /:id/items/bulk-remove needs a reason and the password too", async () => {
    await withFx(async (fx) => {
      const [a, b] = fx.docs;
      await translate(a, b);
      await addToHold(fx.holdId, [a]);
      const items = [{ item_type: "document", item_id: a }];
      const url = `/api/admin/legal-holds/${fx.holdId}/items/bulk-remove`;
      assert.equal((await api("POST", url, { items, password: PASSWORD })).status, 400);
      assert.equal((await api("POST", url, { items, reason: "Settled", password: "nope" })).status, 401);
      const ok = await api("POST", url, { items, reason: "Settled", password: PASSWORD });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.removed, 1);
      assert.equal(ok.body.cascade_released, 1);
      assert.deepEqual(await held(fx.holdId), []);
    });
  });
});
