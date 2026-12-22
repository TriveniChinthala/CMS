import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import documentsRouter from "../src/routes/documents.js";
import {
  bulkJobResponse,
  createBulkJob,
  getBulkJob,
  recoverOrphanedBulkJobs,
  runBulkJob,
  waitForBulkJobsIdle,
} from "../src/services/bulkJobs.js";
import { DIGEST_LIST_CAP } from "../src/services/notificationDigest.js";

// ---------------------------------------------------------------------------
// Tracker M7 — a bulk job sends each recipient ONE in-app notification and
// ONE email summarising what happened to their documents, instead of one per
// document. Single-document actions are unchanged.
// Fixtures are committed: performTransition opens its own transactions on
// the app pool (as in bulkJobs.test.ts).
// ---------------------------------------------------------------------------

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);
const tdb = () => getTenantDb(appDb, TENANT_ID);

interface Fixture {
  objectTypeId: number; lifecycleId: number; stageDraft: number; stageReview: number; submitId: number;
  roleAdmin: number; roleSpoc: number; roleReviewer: number;
  admin: number; spoc: number; spoc2: number; spoc3: number; rev1: number; rev2: number;
  brandA: number; brandB: number; binderId: number;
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

async function seedFixture(): Promise<Fixture> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  const t = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[]) => Number((await t.run(sql, params)).lastInsertRowid);
  const role = (name: string, slug: string) => id("INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", [name, slug]);
  const roleAdmin = await role("Tenant Admin", "tenant-admin");
  const roleSpoc = await role("Country SPOC", "country-spoc");
  const roleReviewer = await role("Medical Reviewer", "medical-reviewer");
  const user = (email: string, name: string) =>
    id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, name]);
  const admin = await user("admin@h.com", "Admin");
  const spoc = await user("spoc@h.com", "Spoc");
  const spoc2 = await user("spoc2@h.com", "Spoc Two");
  const spoc3 = await user("spoc3@h.com", "Spoc Three");
  const rev1 = await user("rev1@h.com", "Reviewer One");
  const rev2 = await user("rev2@h.com", "Reviewer Two");
  const brandA = await id("INSERT INTO brands (name) VALUES (?)", ["Glycomet"]);
  const brandB = await id("INSERT INTO brands (name) VALUES (?)", ["Cardiva"]);
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin, roleAdmin]);
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [spoc, roleSpoc]);
  // spoc2 only sees brand A documents.
  await t.run("INSERT INTO user_roles (user_id, role_id, scope_json) VALUES (?, ?, ?)", [spoc2, roleSpoc, JSON.stringify({ brand_ids: [brandA] })]);
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [spoc3, roleSpoc]);
  // spoc3 has switched email off in their profile.
  await t.run("UPDATE users SET email_notifications_enabled = 0 WHERE id = ?", [spoc3]);
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [rev1, roleReviewer]);
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [rev2, roleReviewer]);

  const objectTypeId = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES (?, ?, ?)", ["Promo Material", "promo", "HET"]);
  const lifecycleId = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, ?, ?, 1)", [objectTypeId, "Default", "default"]);
  const stageDraft = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lifecycleId, roleSpoc]);
  const stageReview = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Medical Review', 'medical-review', 1, ?)", [lifecycleId, roleReviewer]);
  const submitId = await id(
    "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, required_role_id) VALUES (?, ?, ?, 'Submit', ?)",
    [lifecycleId, stageDraft, stageReview, roleSpoc]);
  await id(
    "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id) VALUES (?, ?, ?, 'Send back', 'send_back', ?)",
    [lifecycleId, stageReview, stageDraft, roleReviewer]);
  const binderId = await id("INSERT INTO document_binders (name, created_by) VALUES (?, ?)", ["Q3 launch", admin]);
  return {
    objectTypeId, lifecycleId, stageDraft, stageReview, submitId, roleAdmin, roleSpoc, roleReviewer,
    admin, spoc, spoc2, spoc3, rev1, rev2, brandA, brandB, binderId,
  };
}

let docCounter = 0;
async function seedDocument(fx: Fixture, opts: { createdBy?: number; brandId?: number; stage?: number } = {}): Promise<number> {
  docCounter += 1;
  const t = tdb();
  const createdBy = opts.createdBy ?? fx.spoc;
  const documentId = Number((await t.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?)`,
    [fx.objectTypeId, fx.lifecycleId, `HET-2026-${String(docCounter).padStart(4, "0")}`, `Doc ${docCounter}`,
      opts.stage ?? fx.stageDraft, createdBy, opts.brandId ?? fx.brandA],
  )).lastInsertRowid);
  const versionId = Number((await t.run(
    `INSERT INTO document_versions (document_id, version_number, data_json, major_version, minor_version, created_by)
     VALUES (?, 1, '{}', 0, 1, ?)`, [documentId, createdBy],
  )).lastInsertRowid);
  await t.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  // Draft exit needs an asset and a linked claim.
  await t.run(
    `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, asset_version, is_locked, storage_provider, uploaded_by)
     VALUES (?, 'a.pdf', 'application/pdf', ?, 10, 1, 0, 'local', ?)`, [documentId, `${TENANT_ID}/${documentId}/a.pdf`, createdBy]);
  const claimId = Number((await t.run(
    "INSERT INTO claims (claim_text, claim_type, approval_status, version, created_by) VALUES (?, 'safety', 'approved', 1, ?)",
    ["Placeholder claim text for a test fixture.", createdBy],
  )).lastInsertRowid);
  await t.run("INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)", [documentId, claimId, createdBy]);
  return documentId;
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  docCounter = 0;
  const fx = await seedFixture();
  try { return await fn(fx); } finally { await resetDb(); }
}

interface Mail { event_type: string; subject: string; document_id: number | null; context_json: string }
const inApp = (userId: number) => tdb().all<{ type: string; message: string; doc_id: number | null; link_url: string | null }>(
  "SELECT type, message, doc_id, link_url FROM in_app_notifications WHERE user_id = ? ORDER BY id", [userId]);
const emails = (userId: number) => tdb().all<Mail>(
  "SELECT event_type, subject, document_id, context_json FROM email_log WHERE recipient_user_id = ? ORDER BY id", [userId]);
const listed = (m: Mail) => (JSON.parse(m.context_json) as { digest_items: Array<{ document_number: string }> })
  .digest_items.map((i) => i.document_number);

// HTTP harness for the single-document transition route.
let actor = { userId: 0 };
let server: http.Server;
let baseUrl = "";
before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: TENANT_ID, passwordChangedAt: null, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsBulkRouter);
  app.use("/api/documents", documentsRouter);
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

describe("bulk notification digest (M7)", () => {
  it("bulk transition forward: the assignee gets ONE in-app + ONE email listing every document (capped)", async () => {
    await withFixture(async (fx) => {
      const all: number[] = [];
      for (let i = 0; i < 23; i++) all.push(await seedDocument(fx));
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.spoc, {
        action: "transition", documentIds: all, params: { target_stage_id: fx.stageReview, assigned_user_id: fx.rev1 },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.succeeded, all.length, JSON.stringify(job.results.filter((r) => !r.ok)));

      const n1 = await inApp(fx.rev1);
      assert.equal(n1.length, 1);
      assert.equal(n1[0]!.type, "workflow");
      assert.equal(n1[0]!.link_url, "/app/tasks");
      assert.match(n1[0]!.message, /^Change state by Spoc: 23 documents moved to 'Medical Review' and are waiting on your review — HET-2026-0001, .* and 18 more\.$/);
      const m1 = await emails(fx.rev1);
      assert.deepEqual(m1.map((m) => m.event_type), ["bulk_documents_digest"]);
      assert.match(m1[0]!.subject, /Change state by Spoc — 23 of your documents/);
      assert.equal(listed(m1[0]!).length, DIGEST_LIST_CAP);
      assert.equal((JSON.parse(m1[0]!.context_json) as { digest_more: number }).digest_more, 23 - DIGEST_LIST_CAP);

      // The person who ran it gets the job-completion notice and nothing else.
      assert.deepEqual((await inApp(fx.spoc)).map((n) => n.type), ["bulk_jobs"]);
      assert.deepEqual((await emails(fx.spoc)).map((m) => m.event_type), ["bulk_job_completed"]);
      // No per-document stage email went out to anyone.
      assert.equal((await tdb().all("SELECT id FROM email_log WHERE event_type LIKE 'stage_transition_%'")).length, 0);
      // The digest is never part of the API projection.
      assert.equal("notification_digest" in bulkJobResponse(job), false);
    });
  });

  it("bulk send-back: each recipient gets one digest with only the documents they can read; email opt-out gets in-app only", async () => {
    await withFixture(async (fx) => {
      const docsA = [
        await seedDocument(fx, { brandId: fx.brandA, stage: fx.stageReview }),
        await seedDocument(fx, { brandId: fx.brandA, stage: fx.stageReview }),
      ];
      const docsB = [
        await seedDocument(fx, { brandId: fx.brandB, stage: fx.stageReview }),
        await seedDocument(fx, { brandId: fx.brandB, stage: fx.stageReview }),
        await seedDocument(fx, { brandId: fx.brandB, stage: fx.stageReview }),
      ];
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.rev1, {
        action: "transition", documentIds: [...docsA, ...docsB], params: { target_stage_id: fx.stageDraft, comment: "Fix the ISI" },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.succeeded, 5, JSON.stringify(job.results.filter((r) => !r.ok)));

      // spoc (creator, Draft owner role): all five.
      const n1 = await inApp(fx.spoc);
      assert.equal(n1.length, 1);
      assert.match(n1[0]!.message, /^Change state by Reviewer One: 5 documents were sent back to 'Draft' for revision — /);
      const m1 = await emails(fx.spoc);
      assert.equal(m1.length, 1);
      assert.equal(listed(m1[0]!).length, 5);

      // spoc2 is brand-scoped: only the two brand A documents, and no hint of the rest.
      const n2 = await inApp(fx.spoc2);
      assert.equal(n2.length, 1);
      assert.match(n2[0]!.message, /: 2 documents were sent back to 'Draft' for revision — HET-2026-0001, HET-2026-0002\.$/);
      const m2 = await emails(fx.spoc2);
      assert.equal(m2.length, 1);
      assert.deepEqual(listed(m2[0]!), ["HET-2026-0001", "HET-2026-0002"]);
      assert.equal((JSON.parse(m2[0]!.context_json) as { digest_count: number }).digest_count, 2);

      // spoc3 switched email off: in-app only.
      assert.equal((await inApp(fx.spoc3)).length, 1);
      assert.equal((await emails(fx.spoc3)).length, 0);

      // The actor is not sent a digest.
      assert.deepEqual((await inApp(fx.rev1)).map((n) => n.type), ["bulk_jobs"]);
    });
  });

  it("a single-document transition still notifies per document, immediately", async () => {
    await withFixture(async (fx) => {
      const doc = await seedDocument(fx);
      actor = { userId: fx.spoc };
      const r = await fetch(`${baseUrl}/api/documents/${doc}/transitions`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ transition_id: fx.submitId, assigned_user_id: fx.rev1 }),
      });
      assert.equal(r.status, 200, await r.text());
      let mail: Mail[] = [];
      for (let i = 0; i < 60 && mail.length === 0; i++) {
        await new Promise((res) => setTimeout(res, 50));
        mail = await emails(fx.rev1);
      }
      assert.deepEqual(mail.map((m) => [m.event_type, m.document_id]), [["stage_transition_forward", doc]]);
      assert.equal((await tdb().all("SELECT id FROM email_log WHERE event_type = 'bulk_documents_digest'")).length, 0);
    });
  });

  it("bulk add to binder: one digest per owner, with only that owner's documents; the actor is not sent one", async () => {
    await withFixture(async (fx) => {
      const spocDocs = [await seedDocument(fx), await seedDocument(fx), await seedDocument(fx)];
      const spoc2Docs = [await seedDocument(fx, { createdBy: fx.spoc2 }), await seedDocument(fx, { createdBy: fx.spoc2 })];
      const adminDoc = await seedDocument(fx, { createdBy: fx.admin });
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.admin, {
        action: "binder_add", documentIds: [...spocDocs, ...spoc2Docs, adminDoc], params: { binder_id: fx.binderId },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      assert.equal((await getBulkJob(appDb, TENANT_ID, jobId))!.succeeded, 6);

      const n = await inApp(fx.spoc);
      assert.equal(n.length, 1);
      assert.equal(n[0]!.type, "binders");
      assert.equal(n[0]!.link_url, `/app/binders/${fx.binderId}`);
      assert.equal(n[0]!.message, "Add to binder by Admin: 3 of your documents were filed into 'Q3 launch' — HET-2026-0001, HET-2026-0002, HET-2026-0003.");
      const m = await emails(fx.spoc);
      assert.deepEqual(m.map((x) => x.event_type), ["bulk_documents_digest"]);
      assert.deepEqual(listed(m[0]!), ["HET-2026-0001", "HET-2026-0002", "HET-2026-0003"]);

      assert.equal((await inApp(fx.spoc2)).length, 1);
      assert.deepEqual(listed((await emails(fx.spoc2))[0]!), ["HET-2026-0004", "HET-2026-0005"]);

      assert.deepEqual((await inApp(fx.admin)).map((x) => x.type), ["bulk_jobs"]);
      assert.equal((await tdb().all("SELECT id FROM email_log WHERE event_type LIKE 'binder_document_%'")).length, 0);
    });
  });

  it("bulk add to binder (L1): documents already in the binder are reported apart and never counted as filings", async () => {
    await withFixture(async (fx) => {
      const docs = [await seedDocument(fx), await seedDocument(fx), await seedDocument(fx)];
      const first = await createBulkJob(appDb, TENANT_ID, fx.admin, {
        action: "binder_add", documentIds: docs.slice(0, 2), params: { binder_id: fx.binderId },
      });
      await runBulkJob(appDb, TENANT_ID, first);
      await tdb().run("DELETE FROM in_app_notifications WHERE user_id IN (?, ?)", [fx.spoc, fx.admin]);
      await tdb().run("DELETE FROM email_log WHERE recipient_user_id IN (?, ?)", [fx.spoc, fx.admin]);

      const jobId = await createBulkJob(appDb, TENANT_ID, fx.admin, {
        action: "binder_add", documentIds: docs, params: { binder_id: fx.binderId },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.succeeded, 3);
      assert.equal(job.summary?.added, 1);
      assert.equal(job.summary?.already_present, 2);
      assert.deepEqual(job.results.map((r) => r.note ?? null), ["already_present", "already_present", null]);

      // The owner's digest lists only the document that was actually filed.
      const m = await emails(fx.spoc);
      assert.deepEqual(m.map((x) => x.event_type), ["bulk_documents_digest"]);
      assert.deepEqual(listed(m[0]!), ["HET-2026-0003"]);

      // The actor's completion notice tells the two apart.
      const n = await inApp(fx.admin);
      assert.deepEqual(n.map((x) => x.message), ["Add to binder finished: 1 added, 2 already in the binder, 0 failed (of 3)."]);
      const done = (await emails(fx.admin)).find((x) => x.event_type === "bulk_job_completed");
      assert.ok(done);
      assert.match(String(JSON.parse(done!.context_json).bulk_outcome_note), /2 of them were already in the binder/);
    });
  });

  it("bulk reassign: outgoing and incoming assignee each get one digest instead of one email per document", async () => {
    await withFixture(async (fx) => {
      const docs = [
        await seedDocument(fx, { stage: fx.stageReview }),
        await seedDocument(fx, { stage: fx.stageReview }),
        await seedDocument(fx, { stage: fx.stageReview }),
      ];
      for (const d of docs) await tdb().run("UPDATE documents SET assigned_user_id = ? WHERE id = ?", [fx.rev1, d]);
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.admin, {
        action: "reassign", documentIds: docs, params: { to_user_id: fx.rev2, reason: "Leave cover" },
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.succeeded, 3, JSON.stringify(job.results.filter((r) => !r.ok)));
      await new Promise((res) => setTimeout(res, 100)); // nothing per-document may arrive late either
      for (const u of [fx.rev1, fx.rev2]) {
        const n = await inApp(u);
        assert.equal(n.length, 1);
        assert.match(n[0]!.message, /^Reassign by Admin: 3 review tasks were reassigned at 'Medical Review' — /);
        const m = await emails(u);
        assert.deepEqual(m.map((x) => x.event_type), ["bulk_documents_digest"]);
        assert.equal(listed(m[0]!).length, 3);
      }
      assert.equal((await tdb().all("SELECT id FROM email_log WHERE event_type LIKE 'stage_transition_%'")).length, 0);
    });
  });

  it("a job interrupted by a restart still sends the digest for what it did", async () => {
    await withFixture(async (fx) => {
      const done = await seedDocument(fx);
      const notReached = await seedDocument(fx);
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.admin, {
        action: "binder_add", documentIds: [done, notReached], params: { binder_id: fx.binderId },
      });
      // As the runner leaves a job the process died in: one document processed,
      // its notice saved alongside its outcome.
      await appDb.run(
        `UPDATE bulk_jobs SET status = 'running', processed = 1, succeeded = 1, results = ?::jsonb, notification_digest = ?::jsonb WHERE id = ?`,
        [
          JSON.stringify([{ document_id: done, ok: true, document_number: "HET-2026-0001" }]),
          JSON.stringify([{
            kind: "binder_filed", document_id: done, document_number: "HET-2026-0001", title: "Doc 1",
            detail: "Q3 launch", link_url: `/app/binders/${fx.binderId}`, recipient_ids: [fx.spoc],
          }]),
          jobId,
        ],
      );
      assert.equal(await recoverOrphanedBulkJobs(appDb), 1);
      const n = await inApp(fx.spoc);
      assert.equal(n.length, 1);
      assert.match(n[0]!.message, /1 of your documents was filed into 'Q3 launch' — HET-2026-0001\.$/);
      assert.deepEqual(listed((await emails(fx.spoc))[0]!), ["HET-2026-0001"]);
    });
  });
});
