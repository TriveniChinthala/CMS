import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import pg from "pg";
import cron from "node-cron";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import documentsRouter from "../src/routes/documents.js";
import { attachAssetToDocument } from "../src/routes/assets.js";
import { sweepAbandonedUploads } from "../src/services/abandonedUploads.js";
import { startAbandonedUploadCleanupScheduler, stopSchedulers } from "../src/services/scheduler.js";

// Tracker M12 — Upload multiple creates a document, then attaches its file in a
// second request. A cancelled / failed upload is discarded by the page
// (POST /api/documents/:id/discard); an abandoned one by the hourly sweep. Both
// may only ever remove an unused shell that Upload multiple marked.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);
const tdb = () => getTenantDb(appDb, TENANT_ID);

interface Fx { ot: number; lc: number; draft: number; review: number; tr: number; docType: number; creator: number; other: number; roleAuthor: number }

async function resetDb(): Promise<void> {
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
  const t = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await t.run(sql, p)).lastInsertRowid);
  const roleAuthor = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Author', 'author', '', 0)");
  const creator = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('c@h.com', 'x', 'Creator', 'active')");
  const other = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('o@h.com', 'x', 'Other', 'active')");
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [creator, roleAuthor]);
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [other, roleAuthor]);
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'HET')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleAuthor]);
  const review = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Review', 'review', 1, ?)", [lc, roleAuthor]);
  const tr = await id("INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label) VALUES (?, ?, ?, 'Submit')", [lc, draft, review]);
  const docType = await id(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag)
     VALUES ('LBH', 'Leave-behind', 'Print', 1, 1, 'promotional')`,
  );
  await t.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [ot, docType]);
  return { ot, lc, draft, review, tr, docType, creator, other, roleAuthor };
}

let fx: Fx;
/** The audit log outlives the truncate (and ids restart), so only rows after this count. */
let auditFloor = 0;
async function withFx(fn: () => Promise<void>): Promise<void> {
  await resetDb();
  fx = await seed();
  auditFloor = Number((await appDb.get<{ m: number | null }>("SELECT MAX(id) AS m FROM system_audit_log"))?.m ?? 0);
  try { await fn(); } finally { await settle(); await removeFiles(); await resetDb(); }
}

/** POST /api/documents fires document hooks (reuse suggestions, …) in the background. */
const settle = () => new Promise((r) => setTimeout(r, 150));

async function removeFiles(): Promise<void> {
  const rows = await appDb.all<{ file_path: string }>("SELECT file_path FROM assets WHERE tenant_id = ?", [TENANT_ID]);
  for (const r of rows) {
    if (!r.file_path) continue;
    const abs = path.join(UPLOADS_ROOT, r.file_path);
    try { fs.rmSync(abs, { force: true }); fs.rmdirSync(path.dirname(abs)); } catch { /* ignore */ }
  }
}

let actor = { userId: 0, tenantId: TENANT_ID };
let server: http.Server;
let baseUrl = "";
async function api(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}${p}`, {
    method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

async function create(opts: { pendingUpload?: boolean; as?: number } = {}): Promise<number> {
  actor = { userId: opts.as ?? fx.creator, tenantId: TENANT_ID };
  const r = await api("POST", "/api/documents", {
    object_type_id: fx.ot, title: "Leave-behind", data: {}, document_type_id: fx.docType,
    ...(opts.pendingUpload === undefined ? {} : { pending_upload: opts.pendingUpload }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await settle();
  return r.body.id as number;
}

async function discard(docId: number, as = fx.creator) {
  actor = { userId: as, tenantId: TENANT_ID };
  return api("POST", `/api/documents/${docId}/discard`);
}

const exists = async (docId: number) =>
  Boolean(await appDb.get("SELECT 1 FROM documents WHERE id = ?", [docId]));
const pendingFlag = async (docId: number) =>
  (await appDb.get<{ pending_upload: boolean }>("SELECT pending_upload FROM documents WHERE id = ?", [docId]))?.pending_upload;
const ageBy = (docId: number, hours: number) =>
  appDb.run(
    "UPDATE documents SET created_at = to_char((now() AT TIME ZONE 'utc') - (? * interval '1 hour'), 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?",
    [hours, docId],
  );
const discardAudits = (docId: number) =>
  appDb.all<{ actor_id: number | null; actor_type: string; reason: string | null }>(
    "SELECT actor_id, actor_type, reason FROM system_audit_log WHERE action = 'document.discard' AND entity_id = ? AND id > ?",
    [String(docId), auditFloor],
  );

function pdf(): Buffer {
  return Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1");
}
async function attachFile(docId: number): Promise<void> {
  const doc = await tdb().get("SELECT * FROM documents WHERE id = ?", [docId]);
  const bytes = pdf();
  await attachAssetToDocument({
    tenantId: TENANT_ID, tdb: tdb(), userId: fx.creator, userRoleIds: [fx.roleAuthor],
    ipAddress: "127.0.0.1", userAgent: "m12-test",
    log: { warn: () => undefined, error: () => undefined },
  }, doc as never, { originalname: "lb.pdf", mimetype: "application/pdf", size: bytes.length, buffer: bytes } as never);
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: actor.tenantId, passwordChangedAt: null,
      destroy: (cb: () => void) => cb(), id: `s-${Math.random()}`,
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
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

// ---------------------------------------------------------------------------
describe("M12 — the pending-upload mark", () => {
  it("is set only when the create request asks for it (Upload multiple)", async () => {
    await withFx(async () => {
      assert.equal(await pendingFlag(await create({ pendingUpload: true })), true);
      assert.equal(await pendingFlag(await create()), false, "the New Document wizard's create");
      assert.equal(await pendingFlag(await create({ pendingUpload: "yes" as never })), false, "only a literal true");
    });
  });

  it("is cleared when the file attaches", async () => {
    await withFx(async () => {
      const id = await create({ pendingUpload: true });
      await attachFile(id);
      assert.equal(await pendingFlag(id), false);
      const r = await discard(id);
      assert.equal(r.status, 409);
      assert.equal(r.body.reason, "not_pending_upload");
      assert.ok(await exists(id));
    });
  });
});

describe("M12 — POST /api/documents/:id/discard", () => {
  it("lets the creator discard their empty pending upload, audited", async () => {
    await withFx(async () => {
      const id = await create({ pendingUpload: true });
      const r = await discard(id);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(r.body, { discarded: true, document_id: id });
      assert.equal(await exists(id), false);
      const audits = await discardAudits(id);
      assert.equal(audits.length, 1);
      assert.equal(audits[0].actor_id, fx.creator);
      assert.equal(audits[0].actor_type, "user");
      assert.match(audits[0].reason ?? "", /Upload multiple/);
    });
  });

  it("refuses anyone but the creator (as not found)", async () => {
    await withFx(async () => {
      const id = await create({ pendingUpload: true });
      const r = await discard(id, fx.other);
      assert.equal(r.status, 404);
      assert.ok(await exists(id));
      assert.equal((await discardAudits(id)).length, 0);
    });
  });

  it("refuses a document created without a file on purpose", async () => {
    await withFx(async () => {
      const id = await create();
      const r = await discard(id);
      assert.equal(r.status, 409);
      assert.equal(r.body.reason, "not_pending_upload");
      assert.ok(await exists(id));
    });
  });

  it("refuses once a file, a new version, a transition, a binder or a comment exists", async () => {
    await withFx(async () => {
      const t = tdb();
      const cases: Array<[string, (id: number) => Promise<unknown>]> = [
        ["has_file", async (id) => {
          await attachFile(id);
          await appDb.run("UPDATE documents SET pending_upload = true WHERE id = ?", [id]); // even if the mark lingered
        }],
        ["has_versions", (id) => t.run(
          "INSERT INTO document_versions (document_id, version_number, major_version, minor_version, data_json, created_by, change_reason) VALUES (?, 2, 0, 2, '{}', ?, 'Edit')",
          [id, fx.creator],
        )],
        ["not_initial_stage", (id) => t.run("UPDATE documents SET current_stage_id = ? WHERE id = ?", [fx.review, id])],
        ["has_transitions", async (id) => {
          const d = await t.get<{ current_version_id: number }>("SELECT current_version_id FROM documents WHERE id = ?", [id]);
          await t.run(
            "INSERT INTO document_transitions (document_id, document_version_id, transition_id, from_stage_id, to_stage_id, performed_by) VALUES (?, ?, ?, ?, ?, ?)",
            [id, d!.current_version_id, fx.tr, fx.draft, fx.review, fx.creator],
          );
        }],
        ["in_binder", async (id) => {
          const b = Number((await t.run("INSERT INTO document_binders (name, created_by) VALUES ('B', ?)", [fx.creator])).lastInsertRowid);
          await t.run("INSERT INTO document_binder_members (binder_id, document_id, added_by) VALUES (?, ?, ?)", [b, id, fx.creator]);
        }],
        ["in_use", (id) => t.run("INSERT INTO document_comments (document_id, user_id, body) VALUES (?, ?, 'note')", [id, fx.other])],
        ["too_old", (id) => ageBy(id, 30)],
      ];
      for (const [reason, mutate] of cases) {
        const id = await create({ pendingUpload: true });
        await mutate(id);
        const r = await discard(id);
        assert.equal(r.status, 409, `${reason}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.reason, reason);
        assert.ok(await exists(id), `${reason}: the document is kept`);
        assert.equal((await discardAudits(id)).length, 0);
      }
    });
  });

  it("answers 404 for a document that does not exist", async () => {
    await withFx(async () => {
      assert.equal((await discard(9_999_999)).status, 404);
    });
  });
});

describe("M12 — abandoned-upload cleanup", () => {
  it("removes only marked, empty, old documents; keeps legitimate file-less drafts and recent uploads", async () => {
    await withFx(async () => {
      const abandoned = await create({ pendingUpload: true });
      await ageBy(abandoned, 25);
      const wizardDraft = await create(); // created without a file on purpose
      await ageBy(wizardDraft, 200);
      const recent = await create({ pendingUpload: true });
      await ageBy(recent, 2);
      const used = await create({ pendingUpload: true });
      await ageBy(used, 25);
      await tdb().run("INSERT INTO document_comments (document_id, user_id, body) VALUES (?, ?, 'keep me')", [used, fx.other]);

      const r = await sweepAbandonedUploads({ olderThanHours: 24 });
      assert.deepEqual(r, { examined: 2, discarded: 1, kept: 1 });
      assert.equal(await exists(abandoned), false);
      assert.ok(await exists(wizardDraft), "a draft created without a file on purpose is never touched");
      assert.ok(await exists(recent), "a recent upload may still be in progress");
      assert.ok(await exists(used), "a document someone has used is kept");
      assert.equal(await pendingFlag(used), false, "…and is no longer a candidate");
      assert.equal(await pendingFlag(recent), true);

      const audits = await discardAudits(abandoned);
      assert.equal(audits.length, 1);
      assert.equal(audits[0].actor_type, "system");
      assert.equal(audits[0].actor_id, null);
      assert.match(audits[0].reason ?? "", /Abandoned upload/);

      assert.deepEqual(await sweepAbandonedUploads({ olderThanHours: 24 }), { examined: 0, discarded: 0, kept: 0 },
        "nothing left to look at");
    });
  });

  it("is a cron task that stops on graceful shutdown (M8)", async () => {
    const before = new Set(cron.getTasks().keys());
    startAbandonedUploadCleanupScheduler();
    const added = [...cron.getTasks().entries()].filter(([k]) => !before.has(k));
    assert.equal(added.length, 1, "one hourly task is scheduled");
    assert.ok(await stopSchedulers() >= 1);
    assert.equal(added[0][1].getStatus(), "stopped");
  });
});
