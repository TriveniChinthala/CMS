import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { requireUser } from "../src/middleware/auth.js";
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import {
  BulkUpdateRejectedError,
  mergeDataPatch,
  prepareBulkUpdate,
} from "../src/services/documentBulk.js";
import {
  INTERRUPTED_MESSAGE,
  buildBulkJobContext,
  createBulkJob,
  getBulkJob,
  recoverOrphanedBulkJobs,
  runBulkJob,
  waitForBulkJobsIdle,
  withDocumentLock,
} from "../src/services/bulkJobs.js";
import {
  calculatePermissions,
  editableFields,
  resolveSelection,
  transitionOptions,
} from "../src/services/bulkSelection.js";

// Bulk jobs run the SAME per-document functions as the synchronous paths, and
// performTransition / updateDocumentData open their own transactions on the
// APP pool, so fixtures are committed (as documentsBulk.test.ts does).
const TENANT_ID = 1;
const OTHER_TENANT_ID = 2;

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fixture {
  objectTypeId: number;
  otherObjectTypeId: number;
  lifecycleId: number;
  stageDraft: number;
  stageReview: number;
  stageSigned: number;
  roleAdmin: number;
  roleSpoc: number;
  userAdmin: number;
  userSpoc: number;
  userSpoc2: number;
  userOutsider: number;
  otherTenantUser: number;
  brandId: number;
  divisionA: number;
  binderId: number;
}

async function resetDb(): Promise<void> {
  await waitForBulkJobsIdle();
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; } catch (e) {
      if (attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Other', 'other', 'active')",
    [OTHER_TENANT_ID],
  );
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[]) => Number((await tdb.run(sql, params)).lastInsertRowid);

  const roleAdmin = await id("INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", ["Tenant Admin", "tenant-admin"]);
  const roleSpoc = await id("INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", ["Country SPOC", "country-spoc"]);
  const user = (email: string, name: string) =>
    id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, name]);
  const userAdmin = await user("admin@h.com", "Admin");
  const userSpoc = await user("spoc@h.com", "Spoc");
  const userSpoc2 = await user("spoc2@h.com", "Spoc Two");
  const userOutsider = await user("outsider@h.com", "Outsider");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userSpoc, roleSpoc]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userSpoc2, roleSpoc]);

  const otherTenantUser = Number((await getTenantDb(db, OTHER_TENANT_ID).run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", ["x@o.com", "Other"],
  )).lastInsertRowid);

  const brandId = await id("INSERT INTO brands (name) VALUES (?)", ["Glycomet"]);
  const divisionA = await id("INSERT INTO divisions (name, slug, status) VALUES (?, ?, 'active')", ["Alpha", "alpha"]);

  const objectTypeId = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES (?, ?, ?)", ["Promo Material", "promo", "HET"]);
  const otherObjectTypeId = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES (?, ?, ?)", ["Med Material", "med", "MED"]);
  const lifecycleId = await id(
    "INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, ?, ?, 1)",
    [objectTypeId, "Default", "default"],
  );
  const stageDraft = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)",
    [lifecycleId, roleSpoc],
  );
  const stageReview = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Review', 'review', 1)", [lifecycleId],
  );
  const stageSigned = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, requires_esignature) VALUES (?, 'Signed Review', 'signed-review', 2, 1)",
    [lifecycleId],
  );
  await id(
    "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, required_role_id) VALUES (?, ?, ?, 'Submit', ?)",
    [lifecycleId, stageDraft, stageReview, roleSpoc],
  );
  await id(
    "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, required_role_id) VALUES (?, ?, ?, 'Submit for signed review', ?)",
    [lifecycleId, stageDraft, stageSigned, roleSpoc],
  );

  // Dynamic fields: the promo type has a, b, c, d and a dependent SKU picker;
  // the med type shares only `b` (same type) and has `a` with a DIFFERENT type.
  const field = (ot: number, slug: string, type: string, order: number) =>
    tdb.run(
      "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, ?, ?, ?, 0, ?, '{}')",
      [ot, slug.toUpperCase(), slug, type, order],
    );
  await field(objectTypeId, "a", "text", 1);
  await field(objectTypeId, "b", "text", 2);
  await field(objectTypeId, "c", "multi_select", 3);
  await field(objectTypeId, "d", "text", 4);
  await field(objectTypeId, "sku", "sku_picker", 5);
  await field(otherObjectTypeId, "a", "number", 1);
  await field(otherObjectTypeId, "b", "text", 2);

  const binderId = await id("INSERT INTO document_binders (name, created_by) VALUES (?, ?)", ["Q3 launch", userAdmin]);

  return {
    objectTypeId, otherObjectTypeId, lifecycleId, stageDraft, stageReview, stageSigned,
    roleAdmin, roleSpoc, userAdmin, userSpoc, userSpoc2, userOutsider, otherTenantUser,
    brandId, divisionA, binderId,
  };
}

let docCounter = 0;
async function seedDocument(
  fx: Fixture,
  opts: { stage?: number; createdBy?: number; data?: Record<string, unknown>; withContent?: boolean; objectTypeId?: number } = {},
): Promise<number> {
  docCounter += 1;
  const tdb = getTenantDb(appDb, TENANT_ID);
  const documentId = Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?)`,
    [
      opts.objectTypeId ?? fx.objectTypeId, fx.lifecycleId, `HET-2026-${String(docCounter).padStart(4, "0")}`,
      `Doc ${docCounter}`, opts.stage ?? fx.stageDraft, opts.createdBy ?? fx.userSpoc, fx.brandId,
    ],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions (document_id, version_number, data_json, major_version, minor_version, created_by)
     VALUES (?, 1, ?, 0, 1, ?)`,
    [documentId, JSON.stringify(opts.data ?? {}), opts.createdBy ?? fx.userSpoc],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  if (opts.withContent) {
    await tdb.run(
      `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, asset_version, is_locked, storage_provider, uploaded_by)
       VALUES (?, 'a.pdf', 'application/pdf', ?, 10, 1, 0, 'local', ?)`,
      [documentId, `${TENANT_ID}/${documentId}/a.pdf`, fx.userSpoc],
    );
    const claimId = Number((await tdb.run(
      "INSERT INTO claims (claim_text, claim_type, approval_status, version, created_by) VALUES (?, 'safety', 'approved', 1, ?)",
      ["Placeholder claim text for a test fixture.", fx.userSpoc],
    )).lastInsertRowid);
    await tdb.run("INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)", [documentId, claimId, fx.userSpoc]);
  }
  return documentId;
}

async function placeHold(fx: Fixture, documentId: number): Promise<void> {
  const tdb = getTenantDb(appDb, TENANT_ID);
  const holdId = Number((await tdb.run(
    "INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Matter', 'preserve', 'active', ?)", [fx.userAdmin],
  )).lastInsertRowid);
  await tdb.run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [holdId, documentId]);
}

async function currentData(documentId: number): Promise<Record<string, unknown>> {
  const tdb = getTenantDb(appDb, TENANT_ID);
  const row = await tdb.get<{ data_json: string }>(
    "SELECT v.data_json FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = ?",
    [documentId],
  );
  return JSON.parse(row!.data_json);
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  docCounter = 0;
  const fx = await seedFixture(makeDb(pool));
  try { return await fn(fx); } finally { await resetDb(); }
}

// ---------------------------------------------------------------------------
// HTTP harness — the REAL bulk router behind the REAL requireUser.
// ---------------------------------------------------------------------------
let actor: { userId: number; tenantId: number } = { userId: 0, tenantId: TENANT_ID };
let server: http.Server;
let baseUrl = "";

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: actor.tenantId, passwordChangedAt: null,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsBulkRouter);
  app.use("/api/documents", requireUser, (_req, res) => { res.status(404).json({ error: "fallthrough" }); });
  return app;
}

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  server = http.createServer(buildApp());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await resetDb().catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

// ---------------------------------------------------------------------------
describe("bulk job runner", () => {
  it("runs a job to completion, records every outcome, and notifies in-app + by email", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx);
      const b = await seedDocument(fx);
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "update", documentIds: [a, b], params: { updates: { division_id: fx.divisionA } },
      });
      assert.equal((await getBulkJob(appDb, TENANT_ID, jobId))!.status, "queued");
      await runBulkJob(appDb, TENANT_ID, jobId);

      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.status, "completed");
      assert.equal(job.processed, 2);
      assert.equal(job.succeeded, 2);
      assert.deepEqual(job.results.map((r) => [r.document_id, r.ok]), [[a, true], [b, true]]);
      assert.equal(job.results[0]!.document_number, "HET-2026-0001");
      assert.ok(job.started_at && job.completed_at);

      const tdb = getTenantDb(appDb, TENANT_ID);
      const notes = await tdb.all<{ type: string; message: string; link_url: string }>(
        "SELECT type, message, link_url FROM in_app_notifications WHERE user_id = ?", [fx.userSpoc],
      );
      assert.equal(notes.length, 1);
      assert.equal(notes[0]!.type, "bulk_jobs");
      assert.equal(notes[0]!.link_url, `/app/bulk-jobs/${jobId}`);
      assert.match(notes[0]!.message, /Edit fields finished: 2 succeeded, 0 failed/);
      const mail = await tdb.all<{ event_type: string; subject: string }>(
        "SELECT event_type, subject FROM email_log WHERE recipient_user_id = ?", [fx.userSpoc],
      );
      assert.equal(mail.length, 1);
      assert.equal(mail[0]!.event_type, "bulk_job_completed");
      assert.match(mail[0]!.subject, /Edit fields finished — 2 succeeded, 0 failed/);
    });
  });

  it("reports partial failure per document and ends completed_with_errors", async () => {
    await withFixture(async (fx) => {
      const good = await seedDocument(fx, { withContent: true });
      const noContent = await seedDocument(fx);
      const unreadable = await seedDocument(fx, { createdBy: fx.userOutsider, stage: fx.stageReview });
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "transition", documentIds: [good, noContent, unreadable], params: { target_stage_id: fx.stageReview },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.status, "completed_with_errors");
      assert.equal(job.succeeded, 1);
      assert.equal(job.failed, 2);
      const byId = new Map(job.results.map((r) => [r.document_id, r]));
      assert.equal(byId.get(good)!.ok, true);
      assert.equal(byId.get(noContent)!.error, "pre_transition_validation_failed");
      assert.equal(byId.get(unreadable)!.error, "forbidden");
      assert.equal(byId.get(unreadable)!.document_number, undefined, "an unreadable document is never named");

      const tdb = getTenantDb(appDb, TENANT_ID);
      const stage = await tdb.get<{ current_stage_id: number }>("SELECT current_stage_id FROM documents WHERE id = ?", [good]);
      assert.equal(stage!.current_stage_id, fx.stageReview);

      // The email lists the failures (capped) — built by the same helper.
      const ctx = buildBulkJobContext(job).context as { bulk_failures: Array<{ reason: string }>; bulk_failure_summary: string };
      assert.equal(ctx.bulk_failures.length, 2);
      assert.match(ctx.bulk_failure_summary, /missing an asset and a linked claim/);
    });
  });

  it("caps the emailed failure list and says how many more there are", () => {
    const results = Array.from({ length: 23 }, (_, i) => ({ document_id: i + 1, ok: false, error: "legal_hold", document_number: `D-${i + 1}` }));
    const job = {
      id: 9, tenant_id: 1, user_id: 1, action: "archive" as const, status: "completed_with_errors" as const,
      params: {}, document_ids: results.map((r) => r.document_id), total: 23, processed: 23, succeeded: 0, failed: 23,
      results, summary: null, error_message: null, created_at: "", started_at: null, completed_at: null,
    };
    const ctx = buildBulkJobContext(job).context as { bulk_failures: unknown[]; bulk_failures_more: number; bulk_failure_summary: string };
    assert.equal(ctx.bulk_failures.length, 20);
    assert.equal(ctx.bulk_failures_more, 3);
    assert.match(ctx.bulk_failure_summary, /and 3 more$/);
  });

  it("marks jobs orphaned by a restart as failed, keeps their outcomes, and notifies the owner", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx);
      const running = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "update", documentIds: [a], params: { updates: { division_id: fx.divisionA } },
      });
      const queued = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "update", documentIds: [a], params: { updates: { division_id: fx.divisionA } },
      });
      await appDb.run("UPDATE bulk_jobs SET status = 'running', processed = 1, succeeded = 1 WHERE id = ?", [running]);

      const n = await recoverOrphanedBulkJobs(appDb);
      assert.equal(n, 2);
      for (const id of [running, queued]) {
        const job = (await getBulkJob(appDb, TENANT_ID, id))!;
        assert.equal(job.status, "failed");
        assert.equal(job.error_message, INTERRUPTED_MESSAGE);
        assert.ok(job.completed_at);
      }
      assert.equal((await getBulkJob(appDb, TENANT_ID, running))!.succeeded, 1, "recorded progress survives");
      const notes = await getTenantDb(appDb, TENANT_ID).all<{ message: string }>(
        "SELECT message FROM in_app_notifications WHERE user_id = ?", [fx.userSpoc],
      );
      assert.equal(notes.length, 2);
      assert.ok(notes.every((m) => /stopped before finishing/.test(m.message)));
      // Re-running a job that was already closed out is a no-op.
      await runBulkJob(appDb, TENANT_ID, queued);
      assert.equal((await getBulkJob(appDb, TENANT_ID, queued))!.status, "failed");
    });
  });

  it("serialises per-document work across concurrent callers", async () => {
    const order: string[] = [];
    const slow = (tag: string, ms: number) => async () => {
      order.push(`${tag}:start`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${tag}:end`);
    };
    await Promise.all([
      withDocumentLock(1, 42, slow("first", 40)),
      withDocumentLock(1, 42, slow("second", 5)),
      withDocumentLock(1, 43, slow("other-doc", 5)),
    ]);
    const i = (s: string) => order.indexOf(s);
    assert.ok(i("first:end") < i("second:start"), `same document ran concurrently: ${order.join(", ")}`);
    assert.ok(i("other-doc:start") < i("first:end"), "a different document is not blocked");
  });
});

// ---------------------------------------------------------------------------
describe("bulk edit fields — merge-safe data_patch", () => {
  it("merges into each document's data: other keys preserved, set applied, clear removes", async () => {
    await withFixture(async (fx) => {
      const d = await seedDocument(fx, { data: { a: "keep", b: "old", c: ["x", "y"] } });
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "update", documentIds: [d],
        params: { updates: { data_patch: { set: { b: "new", d: "added" }, clear: ["c"] }, change_reason: "Bulk tidy-up" } },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.status, "completed", JSON.stringify(job.results));
      assert.deepEqual(await currentData(d), { a: "keep", b: "new", d: "added" });
      const versions = await getTenantDb(appDb, TENANT_ID).all<{ change_reason: string }>(
        "SELECT change_reason FROM document_versions WHERE document_id = ? ORDER BY version_number", [d],
      );
      assert.equal(versions.length, 2, "a new minor version, through updateDocumentData");
      assert.equal(versions[1]!.change_reason, "Bulk tidy-up");
    });
  });

  it("refuses non-Draft, non-creator and held documents, and fields the content type lacks or that are dependent", async () => {
    await withFixture(async (fx) => {
      const ok = await seedDocument(fx, { data: { a: "1" } });
      const inReview = await seedDocument(fx, { stage: fx.stageReview, data: { a: "1" } });
      const notMine = await seedDocument(fx, { createdBy: fx.userSpoc2, data: { a: "1" } });
      const held = await seedDocument(fx, { data: { a: "1" } });
      await placeHold(fx, held);
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "update", documentIds: [ok, inReview, notMine, held],
        params: { updates: { data_patch: { set: { a: "2" }, clear: [] }, change_reason: "r" } },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const byId = new Map((await getBulkJob(appDb, TENANT_ID, jobId))!.results.map((r) => [r.document_id, r]));
      assert.equal(byId.get(ok)!.ok, true);
      assert.equal(byId.get(inReview)!.error, "forbidden");
      assert.match(byId.get(inReview)!.message!, /Draft stage/);
      assert.equal(byId.get(notMine)!.error, "forbidden");
      assert.match(byId.get(notMine)!.message!, /creator/);
      assert.equal(byId.get(held)!.error, "legal_hold");
      assert.deepEqual(await currentData(inReview), { a: "1" }, "a refused document is untouched");

      const bad = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "update", documentIds: [ok],
        params: { updates: { data_patch: { set: { zzz: "x", sku: [1] } }, change_reason: "r" } },
      });
      await runBulkJob(appDb, TENANT_ID, bad);
      const r = (await getBulkJob(appDb, TENANT_ID, bad))!.results[0]!;
      assert.equal(r.error, "field_not_on_content_type");
    });
  });

  it("validates the patch before any job exists: change_reason required, no set+clear of one key, never both data and data_patch", async () => {
    await withFixture(async () => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      await assert.rejects(() => prepareBulkUpdate(tdb, { data_patch: { set: { a: 1 } } }),
        (e: unknown) => e instanceof BulkUpdateRejectedError && e.fields.includes("change_reason"));
      await assert.rejects(() => prepareBulkUpdate(tdb, { data_patch: { set: { a: 1 }, clear: ["a"] }, change_reason: "r" }),
        (e: unknown) => e instanceof BulkUpdateRejectedError && e.message === "field_both_set_and_cleared");
      await assert.rejects(() => prepareBulkUpdate(tdb, { data: {}, data_patch: { set: { a: 1 } }, change_reason: "r" }),
        (e: unknown) => e instanceof BulkUpdateRejectedError && e.message === "data_and_data_patch");
      await assert.rejects(() => prepareBulkUpdate(tdb, { title: "x" }),
        (e: unknown) => e instanceof BulkUpdateRejectedError && e.fields.includes("title"));
    });
  });

  it("mergeDataPatch reports only real changes", () => {
    const { merged, changed } = mergeDataPatch({ a: 1, b: [] }, { set: { a: 1 }, clear: ["b", "missing"] });
    assert.deepEqual(merged, { a: 1 });
    assert.deepEqual(changed, []);
  });
});

// ---------------------------------------------------------------------------
describe("selection helpers", () => {
  it("resolve-selection matches the list filter (binder) and never returns unreadable documents", async () => {
    await withFixture(async (fx) => {
      const inBinder = await seedDocument(fx);
      const alsoInBinder = await seedDocument(fx, { createdBy: fx.userOutsider, stage: fx.stageReview });
      const notInBinder = await seedDocument(fx);
      const tdb = getTenantDb(appDb, TENANT_ID);
      for (const d of [inBinder, alsoInBinder]) {
        await tdb.run("INSERT INTO document_binder_members (binder_id, document_id, added_by) VALUES (?, ?, ?)", [fx.binderId, d, fx.userAdmin]);
      }
      // Admin sees both binder members; the SPOC cannot read the outsider's
      // Review-stage document (no grant on that stage) and never gets its id.
      const asAdmin = await resolveSelection(appDb, TENANT_ID, fx.userAdmin, { mode: "filters", binderId: fx.binderId });
      assert.deepEqual(new Set(asAdmin.ids), new Set([inBinder, alsoInBinder]));
      const asSpoc = await resolveSelection(appDb, TENANT_ID, fx.userSpoc, { mode: "filters", binderId: fx.binderId });
      assert.deepEqual(asSpoc.ids, [inBinder]);
      const all = await resolveSelection(appDb, TENANT_ID, fx.userSpoc, { mode: "filters" });
      assert.deepEqual(new Set(all.ids), new Set([inBinder, notInBinder]));
      assert.equal(all.total, 2);

      const byIds = await resolveSelection(appDb, TENANT_ID, fx.userSpoc, {
        mode: "ids", candidateIds: [notInBinder, alsoInBinder, inBinder, 99999],
      });
      assert.deepEqual(byIds.ids, [notInBinder, inBinder], "readable ones only, in the order given");

      const capped = await resolveSelection(appDb, TENANT_ID, fx.userAdmin, { mode: "filters", limit: 2 });
      assert.equal(capped.ids.length, 2);
      assert.equal(capped.total, 3);
      assert.equal(capped.capped, true);
    });
  });

  it("calculate-permissions counts who may act and why not", async () => {
    await withFixture(async (fx) => {
      const ok = await seedDocument(fx);
      const inReview = await seedDocument(fx, { stage: fx.stageReview });
      const held = await seedDocument(fx);
      await placeHold(fx, held);
      const unreadable = await seedDocument(fx, { createdBy: fx.userOutsider, stage: fx.stageReview });
      const report = await calculatePermissions(appDb, TENANT_ID, fx.userSpoc, "update_fields", [ok, inReview, held, unreadable]);
      assert.equal(report.total, 4);
      assert.equal(report.allowed, 1);
      assert.deepEqual(report.allowed_ids, [ok]);
      assert.deepEqual(report.denied, { forbidden: 2, legal_hold: 1 });
      const unread = report.documents.find((d) => d.document_id === unreadable)!;
      assert.equal(unread.title, undefined, "no details for an unreadable document");

      const archive = await calculatePermissions(appDb, TENANT_ID, fx.userSpoc, "archive", [ok]);
      assert.equal(archive.allowed, 0, "archive is tenant-admin only");
      const archiveAdmin = await calculatePermissions(appDb, TENANT_ID, fx.userAdmin, "archive", [ok, held]);
      assert.deepEqual(archiveAdmin.allowed_ids, [ok]);
      assert.equal(archiveAdmin.denied.legal_hold, 1);
    });
  });

  it("transition-options: shared stage only; e-signature targets offered disabled with the explanation", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx);
      const b = await seedDocument(fx);
      const r = await transitionOptions(appDb, TENANT_ID, fx.userSpoc, [a, b]);
      assert.equal(r.shared, true);
      const review = r.targets.find((t) => t.to_stage_id === fx.stageReview)!;
      assert.equal(review.disabled_reason, null);
      const signed = r.targets.find((t) => t.to_stage_id === fx.stageSigned)!;
      assert.equal(signed.esignature_required, true);
      assert.match(signed.disabled_reason!, /e-signature — transition these documents individually or through a review meeting/);

      const c = await seedDocument(fx, { stage: fx.stageReview });
      const mixed = await transitionOptions(appDb, TENANT_ID, fx.userSpoc, [a, c]);
      assert.equal(mixed.shared, false);
      assert.equal(mixed.groups.length, 2);
      assert.equal(mixed.targets.length, 0);
    });
  });

  it("editable-fields keeps only fields shared (same slug AND type) and bulk-editable", async () => {
    await withFixture(async (fx) => {
      const p = await seedDocument(fx);
      const m = await seedDocument(fx, { objectTypeId: fx.otherObjectTypeId });
      const one = await editableFields(appDb, TENANT_ID, fx.userAdmin, [p]);
      assert.deepEqual(one.fields.map((f) => f.slug), ["a", "b", "c", "d"]);
      assert.deepEqual(one.excluded_not_bulk_editable, ["sku"]);
      const both = await editableFields(appDb, TENANT_ID, fx.userAdmin, [p, m]);
      assert.deepEqual(both.fields.map((f) => f.slug), ["b"]);
      assert.ok(both.excluded_not_shared.includes("a"), "same slug, different type is not shared");
    });
  });
});

// ---------------------------------------------------------------------------
describe("bulk routes (HTTP)", () => {
  it("queues jobs with 202, refuses e-signature targets up front, and serves results to the owner only", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx);
      actor = { userId: fx.userSpoc, tenantId: TENANT_ID };

      const signed = await api("POST", "/api/documents/bulk/transition", { document_ids: [a], target_stage_id: fx.stageSigned });
      assert.equal(signed.status, 400);
      assert.equal(signed.body.error, "esignature_required");

      const badPatch = await api("POST", "/api/documents/bulk/update", { document_ids: [a], updates: { data_patch: { set: { a: "x" } } } });
      assert.equal(badPatch.status, 400, "change_reason is mandatory");

      const tooMany = await api("POST", "/api/documents/bulk/update", {
        document_ids: Array.from({ length: 1001 }, (_, i) => i + 1), updates: { division_id: fx.divisionA },
      });
      assert.equal(tooMany.status, 400);
      assert.equal(tooMany.body.error, "too_many_documents");

      const queued = await api("POST", "/api/documents/bulk/update", {
        document_ids: [a], updates: { data_patch: { set: { a: "x" } }, change_reason: "why" },
      });
      assert.equal(queued.status, 202);
      const jobId = queued.body.job_id as number;
      await waitForBulkJobsIdle();

      const mine = await api("GET", `/api/documents/bulk/jobs/${jobId}`);
      assert.equal(mine.status, 200);
      assert.equal(mine.body.status, "completed");
      assert.equal(mine.body.params._actor, undefined, "request metadata is not echoed");
      const list = await api("GET", "/api/documents/bulk/jobs");
      assert.deepEqual(list.body.jobs.map((j: { id: number }) => j.id), [jobId]);

      actor = { userId: fx.userSpoc2, tenantId: TENANT_ID };
      assert.equal((await api("GET", `/api/documents/bulk/jobs/${jobId}`)).status, 404, "another user's job does not exist for you");
      assert.deepEqual((await api("GET", "/api/documents/bulk/jobs")).body.jobs, []);

      actor = { userId: fx.otherTenantUser, tenantId: OTHER_TENANT_ID };
      assert.equal((await api("GET", `/api/documents/bulk/jobs/${jobId}`)).status, 404, "nor for another tenant");
    });
  });

  it("M3: refuses a bulk transition in which no document can make the move, queues it when one can", async () => {
    await withFixture(async (fx) => {
      const held = await seedDocument(fx);
      await placeHold(fx, held);
      const inReview = await seedDocument(fx, { stage: fx.stageReview });
      const good = await seedDocument(fx);
      actor = { userId: fx.userSpoc, tenantId: TENANT_ID };

      const none = await api("POST", "/api/documents/bulk/transition", {
        document_ids: [held, inReview, 999_999], target_stage_id: fx.stageReview,
      });
      assert.equal(none.status, 400);
      assert.equal(none.body.error, "no_actionable_documents");
      assert.deepEqual(none.body.denied, { legal_hold: 1, transition_not_available: 1, not_found: 1 });
      const tdb = getTenantDb(appDb, TENANT_ID);
      assert.equal((await tdb.all("SELECT id FROM bulk_jobs")).length, 0, "no job was recorded");

      // The outsider cannot make the move on a document they could otherwise see.
      actor = { userId: fx.userOutsider, tenantId: TENANT_ID };
      const outsider = await api("POST", "/api/documents/bulk/transition", { document_ids: [good], target_stage_id: fx.stageReview });
      assert.equal(outsider.status, 400);
      assert.equal(outsider.body.error, "no_actionable_documents");

      actor = { userId: fx.userSpoc, tenantId: TENANT_ID };
      const some = await api("POST", "/api/documents/bulk/transition", {
        document_ids: [held, inReview, good], target_stage_id: fx.stageReview,
      });
      assert.equal(some.status, 202, "one actionable document is enough; the rest are reported per document");
      assert.equal(some.body.total, 3);
      await waitForBulkJobsIdle();
    });
  });

  it("serves the selection helpers", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx);
      actor = { userId: fx.userSpoc, tenantId: TENANT_ID };
      const sel = await api("POST", "/api/documents/bulk/resolve-selection", { mode: "filters" });
      assert.equal(sel.status, 200);
      assert.deepEqual(sel.body.ids, [a]);
      const perm = await api("POST", "/api/documents/bulk/calculate-permissions", { action: "transition", document_ids: [a] });
      assert.equal(perm.status, 200);
      assert.equal(perm.body.allowed, 1);
      const badAction = await api("POST", "/api/documents/bulk/calculate-permissions", { action: "delete", document_ids: [a] });
      assert.equal(badAction.status, 400);
      const opts = await api("POST", "/api/documents/bulk/transition-options", { document_ids: [a] });
      assert.equal(opts.body.shared, true);
      const fields = await api("POST", "/api/documents/bulk/editable-fields", { document_ids: [a] });
      assert.ok(fields.body.fields.length > 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("bulk_jobs tenant isolation", () => {
  it("another tenant cannot read a job, through the service or the tenant wrapper", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx);
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userSpoc, {
        action: "update", documentIds: [a], params: { updates: { division_id: fx.divisionA } },
      });
      assert.ok(await getBulkJob(appDb, TENANT_ID, jobId));
      assert.equal(await getBulkJob(appDb, OTHER_TENANT_ID, jobId), undefined);
      const viaWrapper = await getTenantDb(appDb, OTHER_TENANT_ID).all("SELECT id FROM bulk_jobs");
      assert.equal(viaWrapper.length, 0);
      const own = await getTenantDb(appDb, TENANT_ID).all("SELECT id FROM bulk_jobs");
      assert.equal(own.length, 1);
    });
  });
});
