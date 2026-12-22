import "./helpers/loadTestEnv.js";
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import { DEFAULT_MAX_UPLOAD_MB, getMaxUploadMb, tierForExt } from "../src/services/assetStorage.js";
import { createJobTempDir, getBulkJob, waitForBulkJobsIdle, withKeyedLock } from "../src/services/bulkJobs.js";
import { WebCaptureError } from "../src/services/webCapture/egress.js";
import { beginShutdown, resetShutdownForTests } from "../src/lib/shutdown.js";
// Importing the router also registers the "web_capture" bulk-job executor.
import webCaptureRouter, { PDF_FAILED_NOTE, setCapturerForTests, setPdfPrinterForTests } from "../src/routes/web-capture.js";
import assetsRouter from "../src/routes/assets.js";
import { PDFDocument } from "pdf-lib";
import { watermarkDocumentAssets } from "../src/services/assetWatermarkRunner.js";
import { resolveExportFile } from "../src/services/documentExport.js";
import { resolveScanPdfPath } from "../src/services/claimScan.js";

// The capturer is stubbed (no Chrome). The URL is an IP literal of a public
// address, so assertCapturableUrl passes without any DNS lookup or network
// access — which is also why the expected file name starts with that IP.
const TENANT_ID = 1;
const PUBLIC_URL = "https://93.184.216.34/";
const FILE_NAME = /^93\.184\.216\.34-\d{8}-\d{4}\.html$/;

const FAKE_PDF = Buffer.from("%PDF-1.4 fake\n%%EOF\n");

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);
const tdb = () => getTenantDb(appDb, TENANT_ID);

interface Fixture {
  lifecycleId: number;
  objectTypeId: number;
  stageDraft: number;
  stageReview: number;
  userSpoc: number;
  userSpoc2: number;
}

async function resetDb(): Promise<void> {
  await waitForBulkJobsIdle();
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; } catch (e) {
      if (attempt >= 40) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function seedFixture(): Promise<Fixture> {
  const db = makeDb(pool);
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  const t = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[]) => Number((await t.run(sql, params)).lastInsertRowid);
  const roleSpoc = await id("INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", ["Country SPOC", "country-spoc"]);
  const user = (email: string) =>
    id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
  const userSpoc = await user("spoc@h.com");
  const userSpoc2 = await user("spoc2@h.com");
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userSpoc, roleSpoc]);
  await t.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userSpoc2, roleSpoc]);
  const objectTypeId = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES (?, ?, ?)", ["Promo", "promo", "HET"]);
  const lifecycleId = await id(
    "INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, ?, ?, 1)", [objectTypeId, "Default", "default"],
  );
  const stageDraft = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)",
    [lifecycleId, roleSpoc],
  );
  const stageReview = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Review', 'review', 1)", [lifecycleId],
  );
  // SPOCs may view Review but have no transition out of it: read yes, write no.
  await t.run("INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'view', 1)", [stageReview, roleSpoc]);
  return { lifecycleId, objectTypeId, stageDraft, stageReview, userSpoc, userSpoc2 };
}

let docCounter = 0;
async function seedDocument(fx: Fixture, opts: { stage?: number; withAsset?: boolean } = {}): Promise<number> {
  docCounter += 1;
  const documentId = Number((await tdb().run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional')`,
    [fx.objectTypeId, fx.lifecycleId, `HET-2026-${String(docCounter).padStart(4, "0")}`, `Doc ${docCounter}`,
      opts.stage ?? fx.stageDraft, fx.userSpoc],
  )).lastInsertRowid);
  const versionId = Number((await tdb().run(
    `INSERT INTO document_versions (document_id, version_number, data_json, major_version, minor_version, created_by)
     VALUES (?, 1, '{}', 0, 1, ?)`,
    [documentId, fx.userSpoc],
  )).lastInsertRowid);
  await tdb().run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  if (opts.withAsset) await insertAsset(fx, documentId);
  return documentId;
}

async function insertAsset(fx: Fixture, documentId: number): Promise<void> {
  await tdb().run(
    `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, asset_version, is_locked, storage_provider, uploaded_by)
     VALUES (?, 'a.pdf', 'application/pdf', ?, 10, 1, 0, 'local', ?)`,
    [documentId, `${TENANT_ID}/${documentId}/a.pdf`, fx.userSpoc],
  );
}

/** Removes the asset bytes these tests wrote under UPLOADS_ROOT (never a whole directory). */
async function removeWrittenAssetFiles(): Promise<void> {
  const rows = await tdb().all<{ file_path: string }>("SELECT file_path FROM assets").catch(() => []);
  for (const r of rows) {
    if (!r.file_path) continue;
    const abs = path.join(UPLOADS_ROOT, r.file_path);
    try { fs.rmSync(abs, { force: true }); } catch { /* ignore */ }
    try { fs.rmdirSync(path.dirname(abs)); } catch { /* not empty, or gone */ }
  }
}

async function placeHold(fx: Fixture, documentId: number): Promise<void> {
  const holdId = Number((await tdb().run(
    "INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Matter', 'preserve', 'active', ?)", [fx.userSpoc],
  )).lastInsertRowid);
  await tdb().run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [holdId, documentId]);
}

const assetCount = async (documentId: number) =>
  Number((await tdb().get<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE document_id = ?", [documentId]))?.n ?? 0);

/** POST a capture for a fresh document and wait for its job. */
async function captureAndWait(fx: Fixture, url = PUBLIC_URL) {
  const doc = await seedDocument(fx);
  const res = await api("POST", `/api/documents/${doc}/web-capture`, { url });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await waitForBulkJobsIdle();
  const job = (await getBulkJob(appDb, TENANT_ID, res.body.job_id))!;
  return { doc, res, job };
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  docCounter = 0;
  const fx = await seedFixture();
  try { return await fn(fx); } finally {
    await waitForBulkJobsIdle();
    await new Promise((r) => setTimeout(r, 400)); // let fire-and-forget DAM work drain
    await removeWrittenAssetFiles();
    await resetDb();
  }
}

/** A capturer stub that writes a small HTML file into a fresh job temp dir. */
function stubCapturer(onCapture?: () => Promise<void>, reportedBytes?: number) {
  const seen: { tempDir?: string; url?: string } = {};
  const fn = async (url: string) => {
    const tempDir = await createJobTempDir("web-capture-test-");
    const filePath = path.join(tempDir, "page.html");
    const html = "<!DOCTYPE html><html><head><title>t</title></head><body>captured</body></html>";
    await fs.promises.writeFile(filePath, html);
    seen.tempDir = tempDir;
    seen.url = url;
    if (onCapture) await onCapture();
    return { filePath, tempDir, bytes: reportedBytes ?? Buffer.byteLength(html) };
  };
  return { fn, seen };
}

let actorUserId = 0;
let server: http.Server;
let baseUrl = "";

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actorUserId, tenantId: TENANT_ID, passwordChangedAt: null,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api", webCaptureRouter);
  app.use("/api", assetsRouter);
  return app;
}

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const jobCount = async () => Number((await tdb().get<{ n: number }>("SELECT COUNT(*) AS n FROM bulk_jobs"))?.n ?? 0);

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  server = http.createServer(buildApp());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(() => {
  setCapturerForTests(null);
  setPdfPrinterForTests(null);
});

after(async () => {
  await resetDb().catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
});

describe("web capture — feature switch", () => {
  it("status says disabled when no Chrome is configured", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn, null);
      assert.deepEqual((await api("GET", "/api/web-capture/status")).body, { enabled: false });
      setCapturerForTests(stubCapturer().fn);
      assert.deepEqual((await api("GET", "/api/web-capture/status")).body, { enabled: true });
    });
  });

  it("POST answers 503 when disabled", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn, null);
      const doc = await seedDocument(fx);
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 503);
      assert.equal(res.body.error, "web_capture_unavailable");
      assert.equal(await jobCount(), 0);
    });
  });
});

describe("web capture — request gates", () => {
  it("rejects an internal URL up front", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn);
      const doc = await seedDocument(fx);
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: "http://127.0.0.1/" });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, "blocked_address");
      assert.ok(res.body.message);
      assert.equal(await jobCount(), 0);
    });
  });

  it("refuses a document that already has an asset", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn);
      const doc = await seedDocument(fx, { withAsset: true });
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 409);
      assert.equal(res.body.error, "one_asset_limit");
      assert.equal(await jobCount(), 0);
    });
  });

  it("refuses a user without write rights on the current stage", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc2;
      setCapturerForTests(stubCapturer().fn);
      const doc = await seedDocument(fx, { stage: fx.stageReview });
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 403);
      assert.equal(res.body.error, "no_write_permission_on_current_stage");
      assert.equal(await jobCount(), 0);
    });
  });
});

describe("web capture — job", () => {
  it("captures, attaches and audits", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      const stub = stubCapturer();
      setCapturerForTests(stub.fn);
      const printed: string[] = [];
      setPdfPrinterForTests(async (htmlPath) => {
        printed.push(await fs.promises.readFile(htmlPath, "utf8"));
        return FAKE_PDF;
      });
      const doc = await seedDocument(fx);
      // The audit log is append-only (not truncated between tests).
      const auditBefore = Number((await appDb.get<{ max: string | null }>("SELECT MAX(id) AS max FROM system_audit_log"))?.max ?? 0);
      // Stored (and captured) as the parsed, normalised href.
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: "HTTPS://93.184.216.34" });
      assert.equal(res.status, 202);
      assert.equal(res.body.status, "queued");
      assert.equal(res.body.status_url, `/api/documents/bulk/jobs/${res.body.job_id}`);
      await waitForBulkJobsIdle();

      const job = await getBulkJob(appDb, TENANT_ID, res.body.job_id);
      assert.equal(job?.action, "web_capture");
      assert.equal(job?.params.url, PUBLIC_URL);
      assert.equal(job?.status, "completed", JSON.stringify(job?.results));
      assert.equal(stub.seen.url, PUBLIC_URL);

      const assets = await tdb().all<{ id: number; document_id: number; file_name: string; mime_type: string; file_size: number }>(
        "SELECT id, document_id, file_name, mime_type, file_size FROM assets",
      );
      assert.equal(assets.length, 1);
      assert.equal(assets[0].document_id, doc);
      assert.match(assets[0].file_name, FILE_NAME);
      assert.equal(assets[0].mime_type, "text/html");
      assert.equal(tierForExt("html"), "tier_html");
      assert.equal(job?.results[0].note, assets[0].file_name);

      await new Promise((r) => setTimeout(r, 250)); // audit writes are fire-and-forget
      const audits = await appDb.all<{ action: string; target_id: number; after_json: string }>(
        "SELECT action, target_id, after_json FROM system_audit_log WHERE id > ? AND tenant_id = ? AND action IN ('asset.upload', 'asset.web_capture')",
        [auditBefore, TENANT_ID],
      );
      const upload = audits.find((a) => a.action === "asset.upload");
      const capture = audits.find((a) => a.action === "asset.web_capture");
      assert.equal(JSON.parse(upload!.after_json).bulk_job_id, res.body.job_id);
      assert.equal(Number(capture!.target_id), assets[0].id);
      const after = JSON.parse(capture!.after_json);
      assert.equal(after.url, PUBLIC_URL);
      assert.equal(after.document_id, doc);
      assert.equal(after.file_name, assets[0].file_name);
      assert.equal(after.file_size, Number(assets[0].file_size));
      assert.ok(after.file_size > 0);
      assert.equal(after.bulk_job_id, res.body.job_id);
      assert.equal(after.pdf, "completed");

      // The PDF for MLR: printed from the saved page, stored as the asset's converted PDF.
      assert.equal(printed.length, 1);
      assert.ok(printed[0].includes("captured"));
      const row = (await tdb().get<{ converted_pdf_path: string; conversion_status: string }>(
        "SELECT converted_pdf_path, conversion_status FROM assets WHERE id = ?", [assets[0].id],
      ))!;
      assert.equal(row.conversion_status, "completed");
      assert.equal(row.converted_pdf_path, `${TENANT_ID}/${doc}/${assets[0].id}_converted.pdf`);
      assert.deepEqual(fs.readFileSync(path.join(UPLOADS_ROOT, row.converted_pdf_path)), FAKE_PDF);
      fs.rmSync(path.join(UPLOADS_ROOT, row.converted_pdf_path), { force: true });

      assert.equal(fs.existsSync(stub.seen.tempDir!), false, "temp dir removed");
    });
  });

  it("the viewer keeps showing the HTML of a captured page that has its PDF", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn);
      setPdfPrinterForTests(async () => FAKE_PDF);
      const { doc, job } = await captureAndWait(fx);
      assert.equal(job.status, "completed");
      const asset = (await tdb().get<{ id: number; converted_pdf_path: string }>(
        "SELECT id, converted_pdf_path FROM assets WHERE document_id = ?", [doc],
      ))!;
      assert.ok(asset.converted_pdf_path);
      const res = await fetch(`${baseUrl}/api/assets/${asset.id}/file`);
      assert.equal(res.status, 200, await res.clone().text());
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
      assert.ok((await res.text()).includes("captured"));
      fs.rmSync(path.join(UPLOADS_ROOT, asset.converted_pdf_path), { force: true });
    });
  });

  it("on approval the PDF is watermarked and becomes what the export and the claim scan read; the viewer stays HTML", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn);
      const pdf = await PDFDocument.create();
      pdf.addPage([595, 842]);
      const realPdf = Buffer.from(await pdf.save());
      setPdfPrinterForTests(async () => realPdf);
      const { doc } = await captureAndWait(fx);
      const result = await watermarkDocumentAssets(TENANT_ID, doc, {
        approvalCode: "HET-0001", issuedAt: "2026-11-10T00:00:00.000Z", expiryDate: "2027-11-10",
      });
      assert.equal(result.stamped, 1, JSON.stringify(result));
      await new Promise((r) => setTimeout(r, 250)); // the runner's row updates are fire-and-forget
      const asset = (await tdb().get<{ id: number; file_name: string; file_path: string; mime_type: string; storage_provider: string;
        is_locked: number; watermarked_file_path: string; converted_pdf_path: string; conversion_status: string }>(
        "SELECT * FROM assets WHERE document_id = ?", [doc],
      ))!;
      assert.equal(asset.is_locked, 1);
      assert.equal(asset.watermarked_file_path, `${TENANT_ID}/${doc}/${asset.id}_converted_watermarked.pdf`);
      const exported = resolveExportFile(asset);
      assert.ok("relPath" in exported && exported.relPath === asset.watermarked_file_path && exported.entryName.endsWith(".pdf"));
      assert.equal(resolveScanPdfPath({ ...asset, watermarked_file_path: asset.watermarked_file_path }), asset.watermarked_file_path);
      const res = await fetch(`${baseUrl}/api/assets/${asset.id}/file`);
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
      for (const rel of [asset.converted_pdf_path, asset.watermarked_file_path]) fs.rmSync(path.join(UPLOADS_ROOT, rel), { force: true });
    });
  });

  it("a document approved while its PDF prints gets the PDF watermarked once it lands", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      await tdb().run("UPDATE stages SET applies_watermark = 1 WHERE id = ?", [fx.stageDraft]);
      const templateId = Number((await tdb().run(
        "INSERT INTO approval_code_templates (object_type_id, name, template_string) VALUES (?, 'T', 'HET-{seq}')", [fx.objectTypeId],
      )).lastInsertRowid);
      setCapturerForTests(stubCapturer().fn);
      const pdf = await PDFDocument.create();
      pdf.addPage([595, 842]);
      const realPdf = Buffer.from(await pdf.save());
      // Approval lands mid-print: the watermark runner finds no PDF yet and only locks the page (its html branch).
      setPdfPrinterForTests(async () => {
        const doc = Number((await tdb().get<{ document_id: number }>("SELECT document_id FROM assets ORDER BY id DESC LIMIT 1"))!.document_id);
        await tdb().run("INSERT INTO approval_codes (document_id, template_id, code) VALUES (?, ?, 'HET-0002')", [doc, templateId]);
        await watermarkDocumentAssets(TENANT_ID, doc, { approvalCode: "HET-0002", issuedAt: "2026-11-10T00:00:00.000Z", expiryDate: null });
        await new Promise((r) => setTimeout(r, 250)); // the runner's row updates are fire-and-forget
        return realPdf;
      });
      const { doc, job } = await captureAndWait(fx);
      assert.equal(job.status, "completed");
      await new Promise((r) => setTimeout(r, 250));
      const asset = (await tdb().get<{ id: number; is_locked: number; watermarked_file_path: string | null; converted_pdf_path: string }>(
        "SELECT id, is_locked, watermarked_file_path, converted_pdf_path FROM assets WHERE document_id = ?", [doc],
      ))!;
      assert.equal(asset.is_locked, 1);
      assert.equal(asset.watermarked_file_path, `${TENANT_ID}/${doc}/${asset.id}_converted_watermarked.pdf`);
      for (const rel of [asset.converted_pdf_path, asset.watermarked_file_path]) fs.rmSync(path.join(UPLOADS_ROOT, rel), { force: true });
    });
  });

  it("a PDF larger than the tenant upload limit is not stored", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      // The fixture creates no tenant_settings row, so an UPDATE alone changes nothing on a clean database.
      await appDb.run(
        "INSERT INTO tenant_settings (tenant_id, max_upload_mb) VALUES (?, 1) ON CONFLICT (tenant_id) DO UPDATE SET max_upload_mb = 1",
        [TENANT_ID],
      );
      assert.equal(await getMaxUploadMb(tdb()), 1);
      setCapturerForTests(stubCapturer().fn);
      setPdfPrinterForTests(async () => Buffer.alloc(1024 * 1024 + 1));
      const { doc, job } = await captureAndWait(fx);
      assert.equal(job.status, "completed");
      const asset = (await tdb().get<{ id: number; file_name: string; converted_pdf_path: string | null; conversion_status: string }>(
        "SELECT id, file_name, converted_pdf_path, conversion_status FROM assets WHERE document_id = ?", [doc],
      ))!;
      assert.equal(asset.conversion_status, "failed");
      assert.equal(asset.converted_pdf_path, null);
      assert.equal(fs.existsSync(path.join(UPLOADS_ROOT, `${TENANT_ID}/${doc}/${asset.id}_converted.pdf`)), false);
      assert.equal(job.results[0].note, asset.file_name + PDF_FAILED_NOTE);
    });
  });

  it("a failed PDF leaves the page attached, records the failure and says so in the job", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn);
      setPdfPrinterForTests(async () => { throw new Error("printer exploded"); });
      const auditBefore = Number((await appDb.get<{ max: string | null }>("SELECT MAX(id) AS max FROM system_audit_log"))?.max ?? 0);
      const { doc, job } = await captureAndWait(fx);
      assert.equal(job.status, "completed", JSON.stringify(job.results));
      assert.equal(job.succeeded, 1);
      const asset = (await tdb().get<{ id: number; file_name: string; converted_pdf_path: string | null; conversion_status: string; conversion_error: string }>(
        "SELECT id, file_name, converted_pdf_path, conversion_status, conversion_error FROM assets WHERE document_id = ?", [doc],
      ))!;
      assert.equal(asset.conversion_status, "failed");
      assert.equal(asset.converted_pdf_path, null);
      assert.ok(!asset.conversion_error.includes("exploded"), "raw error text is not shown");
      assert.equal(job.results[0].note, asset.file_name + PDF_FAILED_NOTE);
      assert.match(String(job.summary?.notification_message), /PDF for review could not be made/);
      await new Promise((r) => setTimeout(r, 250));
      const audit = await appDb.get<{ after_json: string }>(
        "SELECT after_json FROM system_audit_log WHERE id > ? AND tenant_id = ? AND action = 'asset.web_capture'",
        [auditBefore, TENANT_ID],
      );
      assert.equal(JSON.parse(audit!.after_json).pdf, "failed");
    });
  });

  it("fails cleanly when the document already got an asset", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      let doc = 0;
      // Simulates someone uploading a file while the capture runs.
      const stub = stubCapturer(() => insertAsset(fx, doc));
      setCapturerForTests(stub.fn);
      doc = await seedDocument(fx);
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 202);
      await waitForBulkJobsIdle();

      const job = await getBulkJob(appDb, TENANT_ID, res.body.job_id);
      assert.ok(job?.status === "completed_with_errors" || job?.status === "failed", job?.status);
      assert.equal(job?.results[0].error, "one_asset_limit");
      assert.ok(job?.results[0].message);
      assert.equal(fs.existsSync(stub.seen.tempDir!), false, "temp dir removed");
      const n = await tdb().get<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE document_id = ?", [doc]);
      assert.equal(Number(n?.n), 1);
    });
  });

  it("fails with capture_timeout when the capturer times out", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(async () => { throw new WebCaptureError("capture_timeout", "The page took too long to capture.", 504); });
      const doc = await seedDocument(fx);
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 202);
      await waitForBulkJobsIdle();
      const job = await getBulkJob(appDb, TENANT_ID, res.body.job_id);
      assert.equal(job?.status, "completed_with_errors");
      assert.equal(job?.results[0].error, "capture_timeout");
      assert.equal(job?.results[0].message, "The page took too long to capture.");
    });
  });

  it("re-checks the gates before attaching: a legal hold placed during the capture stops it", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      let doc = 0;
      const stub = stubCapturer(() => placeHold(fx, doc));
      setCapturerForTests(stub.fn);
      doc = await seedDocument(fx);
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 202);
      await waitForBulkJobsIdle();
      const job = await getBulkJob(appDb, TENANT_ID, res.body.job_id);
      assert.equal(job?.status, "completed_with_errors");
      assert.equal(job?.results[0].error, "legal_hold");
      assert.ok(job?.results[0].message);
      assert.equal(await assetCount(doc), 0, "nothing attached");
      assert.equal(fs.existsSync(stub.seen.tempDir!), false, "temp dir removed");
    });
  });

  it("re-checks the gates before starting Chrome: a hold placed while the job is queued", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      let called = false;
      setCapturerForTests(async () => { called = true; throw new Error("must not run"); });
      const doc = await seedDocument(fx);
      // Occupy the capture lock (as a running capture would) so the job waits
      // in the queue while the hold is placed.
      let release!: () => void;
      const busy = withKeyedLock("web-capture", () => new Promise<void>((r) => { release = r; }));
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 202);
      await placeHold(fx, doc);
      release();
      await busy;
      await waitForBulkJobsIdle();
      const job = await getBulkJob(appDb, TENANT_ID, res.body.job_id);
      assert.equal(job?.results[0].error, "legal_hold");
      assert.equal(called, false, "Chrome was never started");
      assert.equal(await assetCount(doc), 0);
    });
  });

  it("fails one_asset_limit before starting Chrome when an asset arrived while queued", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      let called = false;
      setCapturerForTests(async () => { called = true; throw new Error("must not run"); });
      const doc = await seedDocument(fx);
      let release!: () => void;
      const busy = withKeyedLock("web-capture", () => new Promise<void>((r) => { release = r; }));
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 202);
      await insertAsset(fx, doc);
      release();
      await busy;
      await waitForBulkJobsIdle();
      const job = await getBulkJob(appDb, TENANT_ID, res.body.job_id);
      assert.equal(job?.results[0].error, "one_asset_limit");
      assert.equal(job?.results[0].message, "The document already has a file, so the captured page was not attached.");
      assert.equal(called, false, "Chrome was never started");
    });
  });

  it("a shutdown aborts the running capture and fails the job with capture_aborted", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      let started!: () => void;
      const running = new Promise<void>((r) => { started = r; });
      // Stands in for captureWithChrome: rejects the way it does when its signal aborts.
      setCapturerForTests((_url, opts) => new Promise((_, reject) => {
        opts.signal!.addEventListener("abort", () =>
          reject(new WebCaptureError("capture_aborted", "The capture was stopped because the server restarted.", 503)));
        started();
      }));
      const doc = await seedDocument(fx);
      const res = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(res.status, 202);
      await running;
      try {
        beginShutdown();
        await waitForBulkJobsIdle();
      } finally {
        resetShutdownForTests();
      }
      const job = await getBulkJob(appDb, TENANT_ID, res.body.job_id);
      assert.equal(job?.results[0].error, "capture_aborted");
      assert.equal(job?.results[0].message, "The capture was stopped because the server restarted.");
    });
  });

  it("refuses a capture larger than the tenant upload limit", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      const stub = stubCapturer(undefined, (DEFAULT_MAX_UPLOAD_MB + 1) * 1024 * 1024);
      setCapturerForTests(stub.fn);
      const { doc, job } = await captureAndWait(fx);
      assert.equal(job.results[0].error, "file_too_large");
      assert.equal(await assetCount(doc), 0);
      assert.equal(fs.existsSync(stub.seen.tempDir!), false, "temp dir removed");
    });
  });

  it("reports capture_failed when the capturer throws something unexpected", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(async () => { throw new Error("boom"); });
      const { doc, job } = await captureAndWait(fx);
      assert.equal(job.status, "completed_with_errors");
      assert.equal(job.results[0].error, "capture_failed");
      assert.equal(job.results[0].message, "The page could not be captured.");
      assert.equal(await assetCount(doc), 0);
    });
  });
});

describe("web capture — one capture per document at a time", () => {
  /** Holds the capture lock (as a running capture would) so a job stays queued/running. */
  function holdCaptureLock() {
    let release!: () => void;
    const busy = withKeyedLock("web-capture", () => new Promise<void>((r) => { release = r; }));
    return async () => { release(); await busy; await waitForBulkJobsIdle(); };
  }

  it("refuses a second capture while the first is queued or running", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn);
      const doc = await seedDocument(fx);
      const done = holdCaptureLock();
      const first = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(first.status, 202);
      const second = await api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL });
      assert.equal(second.status, 409);
      assert.deepEqual(second.body, {
        error: "web_capture_in_progress",
        message: "A capture of a page is already running for this document.",
      });
      // Another document is not blocked.
      const other = await seedDocument(fx);
      assert.equal((await api("POST", `/api/documents/${other}/web-capture`, { url: PUBLIC_URL })).status, 202);
      await done();
      assert.equal(await jobCount(), 2);
    });
  });

  it("two simultaneous requests queue exactly one capture", async () => {
    await withFixture(async (fx) => {
      actorUserId = fx.userSpoc;
      setCapturerForTests(stubCapturer().fn);
      const doc = await seedDocument(fx);
      const done = holdCaptureLock();
      const results = await Promise.all([
        api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL }),
        api("POST", `/api/documents/${doc}/web-capture`, { url: PUBLIC_URL }),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [202, 409]);
      await done();
      assert.equal(await jobCount(), 1);
    });
  });
});
