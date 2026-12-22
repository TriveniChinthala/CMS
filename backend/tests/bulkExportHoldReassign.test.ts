import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import pg from "pg";
import bcrypt from "bcryptjs";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import { requireUser } from "../src/middleware/auth.js";
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import legalHoldsRouter from "../src/routes/admin/legal-holds.js";
import { writeAudit } from "../src/services/audit.js";
import { localDiskDriver } from "../src/services/storageConfig.js";
import { extractArchive } from "../src/services/documentBulkUpload.js";
import {
  ExportTooLargeError,
  MAX_PATH_LENGTH,
  buildDocumentZip,
  capPath,
  sanitizeName,
} from "../src/services/documentExport.js";
import {
  createExportJob,
  getExportJob,
  openExportOutputStream,
  runDocumentZipExportJob,
} from "../src/services/dam/export-engine.js";
import { createBulkJob, getBulkJob, runBulkJob, waitForBulkJobsIdle } from "../src/services/bulkJobs.js";

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);
const written: string[] = [];
// M6: legal-hold removal re-verifies the caller's password.
const PASSWORD = "correct horse";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

interface Fx {
  ot: number; lc: number; draft: number; review: number;
  roleAdmin: number; roleSpoc: number; roleReviewer: number;
  admin: number; spoc: number; reviewer: number; reviewer2: number; outsider: number;
  brand: number;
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

async function seed(db: ReturnType<typeof makeDb>): Promise<Fx> {
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const roleAdmin = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Tenant Admin', 'tenant-admin', '', 0)");
  const roleSpoc = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('SPOC', 'spoc', '', 0)");
  const roleReviewer = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Reviewer', 'reviewer', '', 0)");
  const user = (email: string) => id("INSERT INTO users (email, password_hash, name, status) VALUES (?, ?, ?, 'active')", [email, PASSWORD_HASH, email]);
  const admin = await user("admin@h.com");
  const spoc = await user("spoc@h.com");
  const reviewer = await user("rev@h.com");
  const reviewer2 = await user("rev2@h.com");
  const outsider = await user("out@h.com");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [spoc, roleSpoc]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [reviewer, roleReviewer]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [reviewer2, roleReviewer]);
  const brand = await id("INSERT INTO brands (name) VALUES ('Glycomet')");
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'HET')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleSpoc]);
  const review = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Review', 'review', 1, ?)", [lc, roleReviewer]);
  return { ot, lc, draft, review, roleAdmin, roleSpoc, roleReviewer, admin, spoc, reviewer, reviewer2, outsider, brand };
}

let n = 0;
async function doc(fx: Fx, o: { title?: string; stage?: number; files?: Array<{ bytes: Buffer; version?: number; locked?: boolean; watermarked?: Buffer }>; country?: string } = {}): Promise<number> {
  n += 1;
  const tdb = getTenantDb(appDb, TENANT_ID);
  const d = Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id, target_country)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?, ?)`,
    [fx.ot, fx.lc, `HET-2026-${String(n).padStart(4, "0")}`, o.title ?? `Doc ${n}`, o.stage ?? fx.draft, fx.spoc, fx.brand, o.country ?? null],
  )).lastInsertRowid);
  const v = Number((await tdb.run(
    "INSERT INTO document_versions (document_id, version_number, data_json, major_version, minor_version, created_by, change_reason) VALUES (?, 1, '{}', 0, 1, ?, 'Initial')",
    [d, fx.spoc],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [v, d]);
  let root: number | null = null;
  for (const [i, f] of (o.files ?? []).entries()) {
    const rel = `${TENANT_ID}/${d}/f${i}.pdf`;
    fs.mkdirSync(path.join(UPLOADS_ROOT, `${TENANT_ID}/${d}`), { recursive: true });
    fs.writeFileSync(path.join(UPLOADS_ROOT, rel), f.bytes);
    written.push(path.join(UPLOADS_ROOT, rel));
    let wm: string | null = null;
    if (f.watermarked) {
      wm = `${TENANT_ID}/${d}/wm${i}.pdf`;
      fs.writeFileSync(path.join(UPLOADS_ROOT, wm), f.watermarked);
      written.push(path.join(UPLOADS_ROOT, wm));
    }
    const a = Number((await tdb.run(
      `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, asset_version, version_major, version_minor,
                           is_locked, watermarked_file_path, storage_provider, uploaded_by, root_asset_id)
       VALUES (?, 'leave-behind.pdf', 'application/pdf', ?, ?, ?, 0, ?, ?, ?, 'local', ?, ?)`,
      [d, rel, f.bytes.length, f.version ?? 1, f.version ?? 1, f.locked ? 1 : 0, wm, fx.spoc, root],
    )).lastInsertRowid);
    if (root === null) { root = a; await tdb.run("UPDATE assets SET root_asset_id = ? WHERE id = ?", [a, a]); }
  }
  return d;
}

async function zipEntries(result: { zipPath: string; cleanup: () => void }): Promise<Map<string, Buffer>> {
  // extractArchive keys by basename; read raw names too for folder checks.
  const buf = fs.readFileSync(result.zipPath);
  result.cleanup();
  const byBase = (await extractArchive(buf)).files;
  const names = buf.toString("latin1").match(/[\w .()\-/]+\.(pdf|csv)/g) ?? [];
  const out = new Map<string, Buffer>();
  for (const nm of new Set(names)) {
    const base = nm.split("/").pop()!;
    if (byBase.has(base)) out.set(nm, byBase.get(base)!);
  }
  return out;
}

async function withFx<T>(fn: (fx: Fx) => Promise<T>): Promise<T> {
  await resetDb();
  n = 0;
  const fx = await seed(makeDb(pool));
  try { return await fn(fx); } finally { await resetDb(); }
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

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: actor.tenantId, passwordChangedAt: null, destroy: (cb: () => void) => cb(),
      id: `s-${Math.random()}`, // keeps the 5/min/session re-auth throttle out of the way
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
  for (const f of written) { try { fs.rmSync(f, { force: true }); fs.rmdirSync(path.dirname(f)); } catch { /* ignore */ } }
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

// ---------------------------------------------------------------------------
describe("export naming helpers", () => {
  it("strips illegal characters and caps the path length", () => {
    assert.equal(sanitizeName('a<b>c:d"e/f\\g|h?i*j\u0001k. '), "abcdefghijk");
    const long = "x".repeat(400);
    const p = capPath("documents/binder", long, "_v1.2.pdf");
    assert.ok(p.length <= MAX_PATH_LENGTH, `${p.length}`);
    assert.ok(p.endsWith("_v1.2.pdf"), "the extension survives truncation");
    const deep = capPath(Array.from({ length: 12 }, () => "f".repeat(60)).join("/"), "name", ".pdf");
    assert.ok(deep.length <= MAX_PATH_LENGTH && deep.endsWith(".pdf"));
  });
});

describe("export artifact options", () => {
  it("source-only vs viewable-only vs both, never the clean original of an approved document", async () => {
    await withFx(async (fx) => {
      const draftDoc = await doc(fx, { files: [{ bytes: Buffer.from("%PDF draft-src") }] });
      const approved = await doc(fx, { files: [{ bytes: Buffer.from("%PDF CLEAN"), locked: true, watermarked: Buffer.from("%PDF WM") }] });
      const both = await buildDocumentZip(appDb, TENANT_ID, [draftDoc, approved], {
        artifacts: { viewable: true, source: true, metadataCsv: false }, requestedBy: fx.spoc,
      });
      const entries = await zipEntries(both);
      const names = [...entries.keys()];
      assert.ok(names.includes("documents/HET-2026-0001_viewable.pdf"), names.join(","));
      assert.ok(names.includes("documents/HET-2026-0001_source.pdf"));
      const bodies = [...entries.entries()].filter(([k]) => k.endsWith(".pdf")).map(([, v]) => v.toString("latin1"));
      assert.ok(bodies.includes("%PDF WM"));
      assert.ok(!bodies.some((b) => b.includes("CLEAN")), "approved: watermarked only, even for 'source'");
      assert.ok(names.includes("export-summary.csv"));

      const viewOnly = await buildDocumentZip(appDb, TENANT_ID, [draftDoc], { artifacts: { viewable: true } });
      const v = await zipEntries(viewOnly);
      assert.ok([...v.keys()].includes("documents/HET-2026-0001.pdf"));
      assert.ok(![...v.keys()].includes("metadata.csv"), "metadata only when asked for");
    });
  });

  it("restrict-source is honoured: someone else's draft source needs an approved request", async () => {
    await withFx(async (fx) => {
      await appDb.run(
        `INSERT INTO tenant_settings (tenant_id, restrict_source_download) VALUES (?, 1)
         ON CONFLICT (tenant_id) DO UPDATE SET restrict_source_download = 1`, [TENANT_ID],
      );
      const d = await doc(fx, { files: [{ bytes: Buffer.from("%PDF theirs") }] });
      const r = await buildDocumentZip(appDb, TENANT_ID, [d], { artifacts: { source: true }, requestedBy: fx.reviewer });
      assert.deepEqual(r.skipped, [{ document_id: d, reason: "source_download_approval_required" }]);
      r.cleanup();
      await appDb.run("DELETE FROM tenant_settings WHERE tenant_id = ?", [TENANT_ID]);
    });
  });

  it("all versions: every asset version plus versions.csv", async () => {
    await withFx(async (fx) => {
      const d = await doc(fx, { files: [{ bytes: Buffer.from("%PDF v1"), version: 1 }, { bytes: Buffer.from("%PDF v2"), version: 2 }] });
      const latest = await zipEntries(await buildDocumentZip(appDb, TENANT_ID, [d], { artifacts: { viewable: true } }));
      assert.equal([...latest.keys()].filter((k) => k.endsWith(".pdf")).length, 1);
      assert.equal(latest.get("documents/HET-2026-0001.pdf")!.toString(), "%PDF v2");
      const all = await zipEntries(await buildDocumentZip(appDb, TENANT_ID, [d], { artifacts: { viewable: true }, versions: "all" }));
      const pdfs = [...all.keys()].filter((k) => k.endsWith(".pdf")).sort();
      assert.deepEqual(pdfs, ["documents/HET-2026-0001_v0.1.pdf", "documents/HET-2026-0001_v0.2.pdf"]);
      assert.ok(all.has("versions.csv"));
    });
  });

  it("audit trail as CSV and PDF, per document and combined", async () => {
    await withFx(async (fx) => {
      const d = await doc(fx);
      await writeAudit(appDb, {
        actorId: fx.spoc, actorType: "user", action: "document.data_edit", tenantId: TENANT_ID, module: "documents",
        targetType: "document", targetId: d, after: { document_number: "HET-2026-0001" }, source: "api",
      });
      const per = await zipEntries(await buildDocumentZip(appDb, TENANT_ID, [d], {
        artifacts: { auditCsv: true, auditPdf: true }, requestedBy: fx.admin,
      }));
      const csvText = per.get("audit-trail/HET-2026-0001_audit.csv")!.toString();
      assert.match(csvText, /document\.data_edit/);
      assert.equal(per.get("audit-trail/HET-2026-0001_audit.pdf")!.subarray(0, 4).toString(), "%PDF");
      const combined = await zipEntries(await buildDocumentZip(appDb, TENANT_ID, [d], {
        artifacts: { auditCsv: true, auditCombined: true }, requestedBy: fx.admin,
      }));
      assert.match(combined.get("audit-trail.csv")!.toString(), /HET-2026-0001,.*document\.data_edit/);
    });
  });

  it("naming rule: title with illegal characters, falling back to the number when blank", async () => {
    await withFx(async (fx) => {
      const a = await doc(fx, { title: 'Leave <behind>: "Q3"/v2?', files: [{ bytes: Buffer.from("%PDF a") }] });
      const b = await doc(fx, { files: [{ bytes: Buffer.from("%PDF b") }] });
      const byTitle = await zipEntries(await buildDocumentZip(appDb, TENANT_ID, [a], { artifacts: { viewable: true }, naming: "title" }));
      assert.ok(byTitle.has("documents/Leave behind Q3v2.pdf"), [...byTitle.keys()].join(","));
      const byCountry = await zipEntries(await buildDocumentZip(appDb, TENANT_ID, [b], { artifacts: { viewable: true }, naming: "country" }));
      assert.ok(byCountry.has("documents/HET-2026-0002.pdf"), "blank country falls back to the document number");
    });
  });

  it("mirrors the binder hierarchy when exporting from a binder", async () => {
    await withFx(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const parent = Number((await tdb.run("INSERT INTO document_binders (name, created_by) VALUES ('Launch: Q3', ?)", [fx.admin])).lastInsertRowid);
      const child = Number((await tdb.run("INSERT INTO document_binders (name, parent_binder_id, created_by) VALUES ('Print', ?, ?)", [parent, fx.admin])).lastInsertRowid);
      const d1 = await doc(fx, { files: [{ bytes: Buffer.from("%PDF 1") }] });
      const d2 = await doc(fx, { files: [{ bytes: Buffer.from("%PDF 2") }] });
      await tdb.run("INSERT INTO document_binder_members (binder_id, document_id, added_by) VALUES (?, ?, ?)", [parent, d1, fx.admin]);
      await tdb.run("INSERT INTO document_binder_members (binder_id, document_id, added_by) VALUES (?, ?, ?)", [child, d2, fx.admin]);
      const r = await zipEntries(await buildDocumentZip(appDb, TENANT_ID, [d1, d2], { artifacts: { viewable: true }, binderId: parent }));
      const keys = [...r.keys()].filter((k) => k.endsWith(".pdf")).sort();
      assert.deepEqual(keys, ["Launch Q3/HET-2026-0001.pdf", "Launch Q3/Print/HET-2026-0002.pdf"]);
    });
  });

  it("refuses an export over the byte or artifact cap before writing anything", async () => {
    await withFx(async (fx) => {
      const d = await doc(fx, { files: [{ bytes: Buffer.alloc(2048, 1) }] });
      await assert.rejects(
        () => buildDocumentZip(appDb, TENANT_ID, [d], { artifacts: { viewable: true }, maxBytes: 1024 }),
        (e: unknown) => e instanceof ExportTooLargeError && /Export too large — narrow the selection/.test((e as Error).message),
      );
      await assert.rejects(
        () => buildDocumentZip(appDb, TENANT_ID, [d], { artifacts: { viewable: true, metadataCsv: true }, maxArtifacts: 2 }),
        (e: unknown) => e instanceof ExportTooLargeError,
      );
    });
  });

  it("streams: the job never buffers files or the ZIP, stores it from disk, notifies, and serves a stream", async () => {
    await withFx(async (fx) => {
      const big = Buffer.alloc(3 * 1024 * 1024, 7);
      const d = await doc(fx, { files: [{ bytes: big }] });
      const jobId = await createExportJob(appDb, TENANT_ID, {
        exportType: "document_zip",
        parameters: { document_ids: [d], artifacts: { viewable: true, metadata_csv: true }, naming: "document_number" },
        totalItems: 1, requestedBy: fx.spoc,
      });
      // Any whole-file read through the buffer API fails the test.
      const originalRead = localDiskDriver.read;
      localDiskDriver.read = async () => { throw new Error("buffered read used"); };
      try {
        await runDocumentZipExportJob(appDb, TENANT_ID, jobId);
      } finally {
        localDiskDriver.read = originalRead;
      }
      const job = (await getExportJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.status, "complete", job.error_message ?? "");
      written.push(path.join(UPLOADS_ROOT, job.output_file_path!));
      const { stream, size } = await openExportOutputStream(appDb, TENANT_ID, job);
      const chunks: Buffer[] = [];
      for await (const c of stream as AsyncIterable<Buffer>) chunks.push(c);
      assert.equal(Buffer.concat(chunks).length, size);
      const files = (await extractArchive(Buffer.concat(chunks))).files;
      assert.equal(files.get("HET-2026-0001.pdf")!.length, big.length);
      const note = await getTenantDb(appDb, TENANT_ID).get<{ link_url: string }>(
        "SELECT link_url FROM in_app_notifications WHERE user_id = ? AND type = 'bulk_jobs'", [fx.spoc],
      );
      assert.equal(note!.link_url, `/app/exports/${jobId}`);
    });
  });
});

// ---------------------------------------------------------------------------
describe("bulk legal hold", () => {
  it("adds with cascade (reporting how many related documents it pulled in) and removes, admin only", async () => {
    await withFx(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const src = await doc(fx);
      const translation = await doc(fx);
      const other = await doc(fx);
      await tdb.run(
        `INSERT INTO document_translations (source_document_id, translated_document_id, target_language_code, target_language_label, target_country_code)
         VALUES (?, ?, 'vi', 'Vietnamese', 'VN')`, [src, translation],
      );
      const holdId = Number((await tdb.run(
        "INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Matter 7', 'litigation', 'active', ?)", [fx.admin],
      )).lastInsertRowid);

      actor = { userId: fx.spoc, tenantId: TENANT_ID };
      const denied = await api("POST", "/api/documents/bulk/legal-hold", { document_ids: [src], hold_id: holdId });
      assert.equal(denied.status, 403, "non-admins cannot place holds");
      // Even a job recorded directly refuses to run for a non-admin.
      const rogue = await createBulkJob(appDb, TENANT_ID, fx.spoc, { action: "legal_hold", documentIds: [src], params: { hold_id: holdId } });
      await runBulkJob(appDb, TENANT_ID, rogue);
      assert.equal((await getBulkJob(appDb, TENANT_ID, rogue))!.status, "failed");

      actor = { userId: fx.admin, tenantId: TENANT_ID };
      const queued = await api("POST", "/api/documents/bulk/legal-hold", { document_ids: [src, other], hold_id: holdId, mode: "add" });
      assert.equal(queued.status, 202);
      await waitForBulkJobsIdle();
      const job = (await getBulkJob(appDb, TENANT_ID, queued.body.job_id))!;
      assert.equal(job.status, "completed");
      assert.equal(job.summary!.cascade_added, 1, "the translation was added by cascade");
      const held = await tdb.all<{ item_id: number }>("SELECT item_id FROM legal_hold_items WHERE legal_hold_id = ? ORDER BY item_id", [holdId]);
      assert.deepEqual(held.map((h) => h.item_id), [src, translation, other].sort((a, b) => a - b));

      // system_audit_log is append-only and survives the TRUNCATE between
      // tests (ids restart), so only count rows written from here on.
      const mark = Number((await appDb.get<{ max: string | null }>("SELECT MAX(id) AS max FROM system_audit_log"))?.max ?? 0);
      const removed = await api("POST", "/api/documents/bulk/legal-hold", {
        document_ids: [other, src], hold_id: holdId, mode: "remove", reason: "Matter settled", password: PASSWORD,
      });
      assert.equal(removed.status, 202);
      await waitForBulkJobsIdle();
      // M6: the translation was only there because of src's cascade, so it is
      // released with src.
      const left = await tdb.all<{ item_id: number }>("SELECT item_id FROM legal_hold_items WHERE legal_hold_id = ?", [holdId]);
      assert.deepEqual(left.map((h) => h.item_id), []);
      const removeJob = (await getBulkJob(appDb, TENANT_ID, removed.body.job_id))!;
      assert.equal(removeJob.summary!.cascade_released, 1);
      const audits = await appDb.all<{ action: string }>(
        "SELECT action FROM system_audit_log WHERE id > ? AND tenant_id = ? AND action = 'legal_hold.remove_item' AND target_id = ?", [mark, TENANT_ID, holdId],
      );
      assert.equal(audits.length, 3, "each removal (including the cascade release) is audited");

      // The admin screen's new bulk-remove endpoint.
      await api("POST", `/api/admin/legal-holds/${holdId}/items?cascade=0`, { item_type: "document", item_id: translation });
      const bulkRemove = await api("POST", `/api/admin/legal-holds/${holdId}/items/bulk-remove`, {
        items: [{ item_type: "document", item_id: translation }, { item_type: "document", item_id: 999999 }],
        reason: "Matter settled", password: PASSWORD,
      });
      assert.equal(bulkRemove.status, 200);
      assert.equal(bulkRemove.body.removed, 1);
      assert.equal(bulkRemove.body.not_in_hold, 1);
    });
  });
});

// ---------------------------------------------------------------------------
describe("bulk reassign", () => {
  it("reassigns per document with the single path's authorisation and eligibility", async () => {
    await withFx(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const a = await doc(fx, { stage: fx.review });
      const b = await doc(fx, { stage: fx.review });
      const inDraft = await doc(fx); // stage owned by SPOC — the reviewer is not eligible there
      const held = await doc(fx, { stage: fx.review });
      const holdId = Number((await tdb.run(
        "INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('M', 'r', 'active', ?)", [fx.admin],
      )).lastInsertRowid);
      await tdb.run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [holdId, held]);

      actor = { userId: fx.spoc, tenantId: TENANT_ID };
      const denied = await api("POST", "/api/documents/bulk/reassign", { document_ids: [a], to_user_id: fx.reviewer2 });
      assert.equal(denied.status, 403);

      actor = { userId: fx.admin, tenantId: TENANT_ID };
      const opts = await api("POST", "/api/documents/bulk/reassign-options", { document_ids: [a, b] });
      assert.equal(opts.body.shared, true);
      assert.deepEqual(opts.body.candidates.map((c: { id: number }) => c.id).sort(), [fx.reviewer, fx.reviewer2].sort());

      const queued = await api("POST", "/api/documents/bulk/reassign", {
        document_ids: [a, b, inDraft, held], to_user_id: fx.reviewer2, reason: "Workload balancing",
      });
      assert.equal(queued.status, 202);
      await waitForBulkJobsIdle();
      const job = (await getBulkJob(appDb, TENANT_ID, queued.body.job_id))!;
      const byId = new Map(job.results.map((r) => [r.document_id, r]));
      assert.equal(byId.get(a)!.ok, true);
      assert.equal(byId.get(b)!.ok, true);
      assert.equal(byId.get(inDraft)!.error, "reassign_invalid");
      assert.equal(byId.get(held)!.error, "legal_hold");
      const rows = await tdb.all<{ id: number; assigned_user_id: number | null }>(
        "SELECT id, assigned_user_id FROM documents WHERE id IN (?, ?, ?)", [a, b, held],
      );
      const assigned = Object.fromEntries(rows.map((r) => [r.id, r.assigned_user_id]));
      assert.equal(assigned[a], fx.reviewer2);
      assert.equal(assigned[b], fx.reviewer2);
      assert.equal(assigned[held], null, "a held document is not touched");
      const trail = await tdb.all("SELECT id FROM task_reassignments WHERE document_id IN (?, ?)", [a, b]);
      assert.equal(trail.length, 2, "the single path's reassignment record, per document");
    });
  });
});
