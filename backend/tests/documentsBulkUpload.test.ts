import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import zlib from "node:zlib";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import assetsRouter, { attachAssetToDocument } from "../src/routes/assets.js";
import documentsRouter from "../src/routes/documents.js";
import { createBinder } from "../src/services/documentBinder.js";
import { requireUser } from "../src/middleware/auth.js";
// Importing the router also registers the "upload" bulk-job executor with the
// genuine attach core — exactly what happens at server start.
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import {
  BULK_JOB_TEMP_ROOT,
  INTERRUPTED_MESSAGE,
  createBulkJob,
  createJobTempDir,
  removeJobTempDir,
  getBulkJob,
  recoverOrphanedBulkJobs,
  runBulkJob,
  waitForBulkJobsIdle,
} from "../src/services/bulkJobs.js";
import {
  MAX_BULK_UPLOAD_ROWS,
  BulkUploadRejectedError,
  bulkUploadDocuments,
  isUnsafeZipEntryName,
  openArchive,
  parseManifest,
} from "../src/services/documentBulkUpload.js";
import { parseCsv } from "../src/services/terminologyRules.js";

// Same rationale as documentsBulk.test.ts: createDocument opens its own
// transaction on the APP pool, so fixtures must be committed, not rolled back.
const TENANT_ID = 1;
const OTHER_TENANT_ID = 2;

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

// ---------------------------------------------------------------------------
// A minimal STORED-method ZIP writer.
//
// Built by hand rather than with `archiver` because these tests must control
// the entry name EXACTLY — an archiver that helpfully normalises "../../x.pdf"
// would test nothing at all, and the zip-slip case is the whole point.
// ---------------------------------------------------------------------------
function makeZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const crc = zlib.crc32(e.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4);         // version needed
    local.writeUInt16LE(0, 6);          // general purpose flags
    local.writeUInt16LE(0, 8);          // method 0 = stored
    local.writeUInt32LE(0, 10);         // mod time + date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18); // compressed size
    local.writeUInt32LE(e.data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);         // extra field length
    const localTotal = Buffer.concat([local, nameBuf, e.data]);
    locals.push(localTotal);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4);         // version made by
    central.writeUInt16LE(20, 6);         // version needed
    central.writeUInt16LE(0, 8);          // flags
    central.writeUInt16LE(0, 10);         // method
    central.writeUInt32LE(0, 12);         // mod time + date
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);         // extra
    central.writeUInt16LE(0, 32);         // comment
    central.writeUInt16LE(0, 34);         // disk number
    central.writeUInt16LE(0, 36);         // internal attrs
    central.writeUInt32LE(0, 38);         // external attrs
    central.writeUInt32LE(offset, 42);    // local header offset
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += localTotal.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** A byte-for-byte valid minimal PDF — the magic-byte sniff in the asset path
 *  is real, so a file claiming .pdf has to actually start with %PDF-. */
function pdfBytes(marker: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n`
    + `% ${marker}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    "latin1",
  );
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------
interface Fixture {
  objectTypePromo: number;
  objectTypeNonPromo: number;
  docTypeLeaveBehind: number;
  docTypeRetired: number;
  docTypeMedical: number;
  lifecycleId: number;
  roleAdmin: number;
  rolePromoOnly: number;
  roleViewOnly: number;
  userAdmin: number;
  userPromoOnly: number;
  userViewOnly: number;
  divisionA: number;
}

/**
 * Creating documents and assets through the REAL paths (which is the point of
 * these tests) kicks off best-effort BACKGROUND work on the app pool: the DAM
 * rendition/metadata pipeline and the regulatory-engine checklist refresh. Those
 * queries hold AccessShareLocks that race this TRUNCATE's AccessExclusiveLock,
 * so Postgres reports a deadlock rather than simply waiting. The background work
 * is short and self-terminating, so retry instead of failing the test on it.
 */
async function resetDb(): Promise<void> {
  await waitForBulkJobsIdle();
  for (let attempt = 0; ; attempt++) {
    try {
      await truncateAllTenants(pool);
      return;
    } catch (e) {
      if (attempt >= 40) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/** Let the fire-and-forget background work started by a test drain before the
 *  next TRUNCATE, so retries are the exception rather than the rule. */
async function settleBackgroundWork(): Promise<void> {
  await new Promise((r) => setTimeout(r, 400));
}

async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wock', 'active')",
    [OTHER_TENANT_ID],
  );
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[]) =>
    Number((await tdb.run(sql, params)).lastInsertRowid);

  const roleAdmin = await id(
    "INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES (?, ?, '', 0, 'both')",
    ["Tenant Admin", "tenant-admin"],
  );
  // A non-admin authoring role restricted to promotional content — the axis the
  // content-type access gate is about.
  const rolePromoOnly = await id(
    "INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES (?, ?, '', 0, 'promotional')",
    ["Promo SPOC", "promo-spoc"],
  );
  const roleViewOnly = await id(
    "INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES (?, ?, '', 0, 'both')",
    ["Stakeholder", "stakeholder"],
  );

  const userAdmin = await id(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["admin@h.com", "Admin"],
  );
  const userPromoOnly = await id(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["promo@h.com", "Promo"],
  );
  const userViewOnly = await id(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["viewer@h.com", "Viewer"],
  );
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userPromoOnly, rolePromoOnly]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userViewOnly, roleViewOnly]);

  const objectTypePromo = await id(
    "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES (?, ?, ?, 'promotional')",
    ["Promo Material", "promo", "HET"],
  );
  const objectTypeNonPromo = await id(
    "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES (?, ?, ?, 'non_promotional')",
    ["Non-Promotional Material", "non-promo", "HNP"],
  );

  const lifecycleId = await id(
    "INSERT INTO lifecycles (object_type_id, name, slug, is_active, version) VALUES (?, ?, ?, 1, 1)",
    [objectTypePromo, "Default", "default"],
  );
  await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)",
    [lifecycleId],
  );
  const lifecycleNp = await id(
    "INSERT INTO lifecycles (object_type_id, name, slug, is_active, version) VALUES (?, ?, ?, 1, 1)",
    [objectTypeNonPromo, "Medical", "medical"],
  );
  await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)",
    [lifecycleNp],
  );

  const docTypeLeaveBehind = await id(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag)
     VALUES (?, ?, 'Print', 1, 1, 'promotional')`,
    ["LB", "Leave Behind"],
  );
  const docTypeRetired = await id(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag)
     VALUES (?, ?, 'Print', 2, 0, 'promotional')`,
    ["OLD", "Retired Brochure"],
  );
  const docTypeMedical = await id(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag)
     VALUES (?, ?, 'Medical', 3, 1, 'non_promotional')`,
    ["MSL", "Medical Slide Deck"],
  );

  // CMS-210 pairings. Note what is deliberately NOT paired: the promo object
  // type with the medical document type — that is the pairing-gate test.
  await tdb.run(
    "INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)",
    [objectTypePromo, docTypeLeaveBehind],
  );
  await tdb.run(
    "INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)",
    [objectTypePromo, docTypeRetired],
  );
  await tdb.run(
    "INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)",
    [objectTypeNonPromo, docTypeMedical],
  );

  const divisionA = await id(
    "INSERT INTO divisions (name, slug, status) VALUES (?, ?, 'active')", ["Alpha", "alpha"],
  );

  return {
    objectTypePromo, objectTypeNonPromo,
    docTypeLeaveBehind, docTypeRetired, docTypeMedical,
    lifecycleId, roleAdmin, rolePromoOnly, roleViewOnly,
    userAdmin, userPromoOnly, userViewOnly, divisionA,
  };
}

/**
 * Asset bytes land under the real UPLOADS_ROOT, which the database rollback
 * cannot undo.
 *
 * Cleanup removes exactly the files these tests caused to be written, by asking
 * the database for their paths — never a whole directory. `uploads/1` also
 * holds COMMITTED seed PDFs, and a recursive delete rooted there would take
 * those with it. The parent directory is removed with a non-recursive rmdir,
 * which refuses (harmlessly) if anything else is still in it.
 */
async function removeWrittenAssetFiles(): Promise<void> {
  let rows: { file_path: string }[] = [];
  try {
    rows = await getTenantDb(makeDb(pool), TENANT_ID)
      .all<{ file_path: string }>("SELECT file_path FROM assets");
  } catch { return; }
  for (const r of rows) {
    if (!r.file_path) continue;
    const abs = path.join(UPLOADS_ROOT, r.file_path);
    try { fs.rmSync(abs, { force: true }); } catch { /* ignore */ }
    try { fs.rmdirSync(path.dirname(abs)); } catch { /* not empty, or gone — fine */ }
  }
}

/**
 * The REAL attach core is used — the point of the refactor was that there is
 * only one asset-creation implementation, so the tests must exercise that one
 * and not a bulk-flavoured copy of it. Since M1 it takes an explicit context
 * instead of an Express request (the async job has none), so no stub request.
 */
function attachFor(tenantId: number, _userId: number, tdb: TenantDb) {
  return (doc: any, file: any, uid: number, roleIds: number[]) => // eslint-disable-line @typescript-eslint/no-explicit-any
    attachAssetToDocument({
      tenantId, tdb, userId: uid, userRoleIds: roleIds,
      ipAddress: "127.0.0.1", userAgent: "bulk-upload-test",
      log: { warn: () => undefined, error: () => undefined },
    }, doc, file);
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  const fx = await seedFixture(makeDb(pool));
  try {
    return await fn(fx);
  } finally {
    await settleBackgroundWork();
    // While the rows still exist — they name the files to remove.
    await removeWrittenAssetFiles();
    await resetDb();
  }
}

// ---------------------------------------------------------------------------
// HTTP harness — the REAL bulk router behind the REAL requireUser (as
// bulkJobs.test.ts does), for the async upload endpoint (M1).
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
  app.use("/api", assetsRouter);
  app.use("/api/documents", documentsBulkRouter);
  app.use("/api/documents", documentsRouter);
  app.use("/api/documents", requireUser, (_req, res) => { res.status(404).json({ error: "fallthrough" }); });
  return app;
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  server = http.createServer(buildApp());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  // Drain before the final reset so no background query is still in flight when
  // the NEXT test file seeds its own tenant.
  await settleBackgroundWork();
  await removeWrittenAssetFiles();
  await resetDb();
  await pool.end();
});

describe("upload wizard audit correlation", () => {
  it("shares one owned batch across document creation, a failed attempt, and confirmed binder uploads", async () => {
    await withFixture(async (fx) => {
      actor = { userId: fx.userAdmin, tenantId: TENANT_ID };
      const tdb = getTenantDb(appDb, TENANT_ID);
      const binder = await createBinder(tdb, { name: "Upload audit", parentBinderId: null, createdBy: fx.userAdmin });
      const section = await createBinder(tdb, {
        name: "Source files", parentBinderId: binder.id, createdBy: fx.userAdmin, sectionNumber: "1",
      });
      const request = (url: string, body: unknown) => fetch(baseUrl + url, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const batch = await request("/api/documents/upload-batches", {});
      assert.equal(batch.status, 201);
      const { upload_batch_id: batchId } = await batch.json() as { upload_batch_id: number };
      const create = (title: string) => request("/api/documents", {
        title, object_type_id: fx.objectTypePromo, document_type_id: fx.docTypeLeaveBehind,
        pending_upload: true, upload_batch_id: batchId,
      });
      actor.userId = fx.userPromoOnly;
      assert.equal((await create("Another user's batch")).status, 404);
      actor.userId = fx.userAdmin;

      const baseline = Number((await appDb.get<{ max: number }>("SELECT MAX(id) AS max FROM system_audit_log"))?.max ?? 0);
      for (const title of ["First upload", "Retried upload"]) {
        const created = await create(title);
        assert.equal(created.status, 201);
        const { id } = await created.json() as { id: number };
        const name = title + ".pdf";
        const bytes = pdfBytes(title);
        const upload = (destination: number) => {
          const body = new FormData();
          body.append("file", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), name);
          body.append("binder_id", String(destination));
          return fetch(baseUrl + `/api/documents/${id}/assets`, { method: "POST", body });
        };
        if (title === "Retried upload") {
          assert.equal((await upload(2147483647)).status, 404);
          assert.equal((await tdb.all("SELECT id FROM assets WHERE document_id = ?", [id])).length, 0);
        }
        const attached = await upload(section.id);
        assert.equal(attached.status, 201);
        const attachedBody = await attached.json() as { binderFilingError?: string };
        assert.equal(attachedBody.binderFilingError, undefined);
        await tdb.run("UPDATE documents SET title = ? WHERE id = ?", ["Changed title", id]);
        await settleBackgroundWork();
        const audit = await fetch(baseUrl + `/api/documents/${id}/audit-log`);
        assert.equal(audit.status, 200);
        const events = (await audit.json() as Array<{
          id: number; action: string; actor_id: number; actor_name: string; created_at: string; after_json: string;
        }>).filter((entry) => entry.id > baseline);
        assert.equal(events.filter((entry) => entry.action === "asset.upload").length, 1);
        const entry = events.find((event) => event.action === "asset.upload")!;
        assert.equal(entry.actor_id, fx.userAdmin);
        assert.ok(entry.actor_name);
        assert.match(entry.created_at, /Z$/);
        const payload = JSON.parse(entry.after_json);
        assert.deepEqual(
          [payload.file_name, payload.mime_type, payload.file_size, payload.upload_batch_id],
          [name, "application/pdf", bytes.length, batchId],
        );
        assert.deepEqual(
          [payload.binder_id, payload.binder_name, payload.binder_section_id, payload.binder_section_name, payload.binder_section_number],
          [binder.id, binder.name, section.id, section.name, "1"],
        );
        assert.equal(JSON.parse(events.find((event) => event.action === "document.create")!.after_json).upload_batch_id, batchId);
        assert.equal(events.filter((event) => event.action === "document.binder.add_document").length, 1);
      }
    });
  });
});

// A canonical two-row manifest + matching archive.
const HAPPY_CSV = [
  "title,object_type,document_type,filename,division,priority",
  "Glycomet leave-behind A,Promo Material,Leave Behind,a.pdf,Alpha,high",
  "Glycomet leave-behind B,Promo Material,Leave Behind,b.pdf,,",
].join("\n");

function happyZip(): Buffer {
  return makeZip([
    { name: "a.pdf", data: pdfBytes("a") },
    { name: "b.pdf", data: pdfBytes("b") },
  ]);
}

// ---------------------------------------------------------------------------
describe("bulk upload — manifest parsing", () => {
  it("addresses columns by header name, not position", () => {
    const rows = parseManifest([
      "document_type,filename,title,object_type",
      "Leave Behind,a.pdf,My Title,Promo Material",
    ].join("\n"));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.title, "My Title");
    assert.equal(rows[0]!.filename, "a.pdf");
    assert.equal(rows[0]!.objectType, "Promo Material");
    assert.equal(rows[0]!.documentType, "Leave Behind");
    assert.equal(rows[0]!.row, 2, "row numbers are 1-based and count the header");
  });

  it("rejects a manifest missing a required column", () => {
    assert.throws(
      () => parseManifest("title,object_type,document_type\nA,B,C"),
      (e: unknown) => e instanceof BulkUploadRejectedError && e.code === "missing_columns",
    );
  });

  it("rejects a request over the row cap without creating anything", () => {
    const body = Array.from(
      { length: MAX_BULK_UPLOAD_ROWS + 1 },
      (_, i) => `Doc ${i},Promo Material,Leave Behind,f${i}.pdf`,
    ).join("\n");
    assert.throws(
      () => parseManifest(`title,object_type,document_type,filename\n${body}`),
      (e: unknown) =>
        e instanceof BulkUploadRejectedError
        && e.code === "too_many_rows"
        && e.message.includes(String(MAX_BULK_UPLOAD_ROWS)),
    );
  });
});

// ---------------------------------------------------------------------------
describe("bulk upload — zip-slip defence", () => {
  const traversals = [
    "../../../etc/passwd.pdf",
    "..\\..\\windows\\system32\\evil.pdf",
    "/etc/shadow.pdf",
    "C:\\Windows\\evil.pdf",
    "nested/../../escape.pdf",
    "ok\u0000/../../evil.pdf",
  ];

  for (const name of traversals) {
    it(`flags ${JSON.stringify(name)} as unsafe`, () => {
      assert.equal(isUnsafeZipEntryName(name), true);
    });
  }

  it("accepts ordinary names, including ones inside a subdirectory", () => {
    assert.equal(isUnsafeZipEntryName("a.pdf"), false);
    assert.equal(isUnsafeZipEntryName("sub/dir/a.pdf"), false);
    assert.equal(isUnsafeZipEntryName("..dotted.pdf"), false);
  });

  it("refuses the whole archive when an entry tries to escape, and extracts nothing", async () => {
    const zip = makeZip([
      { name: "good.pdf", data: pdfBytes("good") },
      { name: "../../../tmp/pwned.pdf", data: pdfBytes("evil") },
    ]);
    await assert.rejects(
      () => openArchive(zip),
      (e: unknown) =>
        e instanceof BulkUploadRejectedError
        && e.code === "unsafe_archive_entry"
        && e.message.includes("pwned.pdf"),
    );
    // And nothing was written anywhere off the uploads root by the attempt.
    assert.equal(fs.existsSync("/tmp/pwned.pdf"), false);
  });

  it("keeps only the basename of an entry nested in a directory", async () => {
    const zip = makeZip([{ name: "deep/nested/dir/report.pdf", data: pdfBytes("r") }]);
    const out = await openArchive(zip);
    assert.deepEqual([...out.entries.keys()], ["report.pdf"]);
    out.close();
  });

  it("marks a basename appearing twice as ambiguous rather than picking one", async () => {
    const zip = makeZip([
      { name: "one/report.pdf", data: pdfBytes("1") },
      { name: "two/report.pdf", data: pdfBytes("2") },
    ]);
    const out = await openArchive(zip);
    assert.equal(out.duplicateBasenames.has("report.pdf"), true);
    out.close();
  });
});

// ---------------------------------------------------------------------------
describe("bulk upload — per-row creation", () => {
  it("creates a document and attaches its file for every good row", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: HAPPY_CSV,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });

      assert.equal(result.failed.length, 0, JSON.stringify(result.failed));
      assert.equal(result.created.length, 2);

      for (const row of result.created) {
        const doc = await tdb.get<{
          id: number; title: string; document_type_id: number; content_type: string;
          object_type_id: number; priority: string; division_id: number | null;
          document_number: string; current_stage_id: number;
        }>("SELECT * FROM documents WHERE id = ?", [row.document_id]);
        assert.ok(doc, "document row exists");
        assert.equal(doc!.document_type_id, fx.docTypeLeaveBehind);
        // Derived from the document type's flag, never from the CSV.
        assert.equal(doc!.content_type, "promotional");
        assert.equal(doc!.object_type_id, fx.objectTypePromo);
        assert.ok(doc!.document_number.startsWith("HET-"), doc!.document_number);
        assert.ok(doc!.current_stage_id, "placed on the lifecycle's first stage");

        // Exactly one asset, with bytes actually on disk at a path built from
        // ids — not from anything the archive supplied.
        const assets = await tdb.all<{ id: number; file_name: string; file_path: string; root_asset_id: number }>(
          "SELECT * FROM assets WHERE document_id = ?", [row.document_id],
        );
        assert.equal(assets.length, 1);
        assert.equal(assets[0]!.root_asset_id, assets[0]!.id, "v1 of its own family");
        assert.equal(assets[0]!.file_path, `${TENANT_ID}/${row.document_id}/${assets[0]!.id}.pdf`);
        assert.ok(fs.existsSync(path.join(UPLOADS_ROOT, assets[0]!.file_path)), "bytes written");
      }

      // Optional columns applied.
      const withOpts = await tdb.get<{ priority: string; division_id: number | null }>(
        "SELECT priority, division_id FROM documents WHERE title = ?", ["Glycomet leave-behind A"],
      );
      assert.equal(withOpts!.priority, "high");
      assert.equal(withOpts!.division_id, fx.divisionA);
    });
  });

  it("writes the same document.create and asset.upload audit entries the single-item paths write", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const before = Number((await appDb.get<{ max: string | null }>(
        "SELECT MAX(id) AS max FROM system_audit_log",
      ))?.max ?? 0);

      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: HAPPY_CSV,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.equal(result.created.length, 2);

      // writeAudit for asset.upload is fire-and-forget inside the attach core.
      await new Promise((r) => setTimeout(r, 250));

      const actions = (await appDb.all<{ action: string; target_id: number }>(
        "SELECT action, target_id FROM system_audit_log WHERE id > ? AND tenant_id = ?",
        [before, TENANT_ID],
      ));
      const creates = actions.filter((a) => a.action === "document.create").map((a) => a.target_id);
      const uploads = actions.filter((a) => a.action === "asset.upload");
      assert.deepEqual(
        creates.sort((a, b) => a - b),
        result.created.map((c) => c.document_id).sort((a, b) => a - b),
        "one document.create per created document",
      );
      assert.equal(uploads.length, 2, "one asset.upload per attached file");
      assert.equal(
        actions.filter((a) => a.action === "document.bulk_upload").length, 1,
        "one batch-level summary entry",
      );
    });
  });

  it("resolves object_type and document_type by numeric id as well as by name", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename",
        `By id,${fx.objectTypePromo},${fx.docTypeLeaveBehind},a.pdf`,
        "By name (case-insensitive),promo MATERIAL,leave behind,b.pdf",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.equal(result.failed.length, 0, JSON.stringify(result.failed));
      assert.equal(result.created.length, 2);
    });
  });
});

// ---------------------------------------------------------------------------
describe("bulk upload — per-row failures never abort the batch", () => {
  it("fails a row whose filename is not in the archive, and creates no document for it", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename",
        "Good row,Promo Material,Leave Behind,a.pdf",
        "Missing file,Promo Material,Leave Behind,nowhere.pdf",
        "Another good row,Promo Material,Leave Behind,b.pdf",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });

      assert.equal(result.created.length, 2, "the rows either side of the bad one still succeeded");
      assert.equal(result.failed.length, 1);
      assert.equal(result.failed[0]!.row, 3);
      assert.equal(result.failed[0]!.title, "Missing file");
      assert.match(result.failed[0]!.reason, /not in the uploaded archive/);

      // The decisive assertion: the failed row left NOTHING behind.
      const orphan = await tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM documents WHERE title = ?", ["Missing file"],
      );
      assert.equal(Number(orphan!.n), 0, "no document created for a row with no file");
    });
  });

  it("leaves no document assetless after a partial failure", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename",
        "Good row,Promo Material,Leave Behind,a.pdf",
        "Bad type,Promo Material,No Such Type,b.pdf",
        "Bad file,Promo Material,Leave Behind,missing.pdf",
        "Bad content,Promo Material,Leave Behind,fake.pdf",
      ].join("\n");
      // fake.pdf claims .pdf but holds PNG bytes — the magic-byte sniff must
      // reject it, and must do so BEFORE a document exists for that row.
      const zip = makeZip([
        { name: "a.pdf", data: pdfBytes("a") },
        { name: "b.pdf", data: pdfBytes("b") },
        { name: "fake.pdf", data: Buffer.from("\x89PNG\r\n\x1a\n" + "x".repeat(64), "latin1") },
      ]);
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: zip,
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });

      assert.equal(result.created.length, 1);
      assert.equal(result.failed.length, 3);
      assert.match(
        result.failed.find((f) => f.title === "Bad content")!.reason,
        /does not match its extension/,
      );

      // THE invariant: every document in the tenant has exactly one asset.
      const assetless = await tdb.all<{ id: number; title: string }>(
        `SELECT d.id, d.title FROM documents d
          WHERE NOT EXISTS (SELECT 1 FROM assets a WHERE a.document_id = d.id)`,
      );
      assert.deepEqual(assetless, [], "no assetless documents survive a partial failure");
    });
  });

  it("fails a row naming an unknown or inactive object_type / document_type", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename",
        "Unknown object type,No Such Content Type,Leave Behind,a.pdf",
        "Unknown doc type,Promo Material,No Such Doc Type,a.pdf",
        `Inactive doc type by id,Promo Material,${fx.docTypeRetired},a.pdf`,
        "Inactive doc type by name,Promo Material,Retired Brochure,a.pdf",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });

      assert.equal(result.created.length, 0);
      assert.equal(result.failed.length, 4);
      assert.match(result.failed[0]!.reason, /object_type .* does not exist/);
      assert.match(result.failed[1]!.reason, /document_type .* does not exist/);
      assert.match(result.failed[2]!.reason, /is inactive/);
      // By NAME, an inactive type is simply not found — the name lookup only
      // considers active rows, so a retired label can never shadow a live one.
      assert.match(result.failed[3]!.reason, /does not exist/);

      const count = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 0);
    });
  });

  it("fails a row whose object-type / document-type pairing is not configured", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      // Both sides exist and are active; the CMS-210 pairing row does not.
      const csv = [
        "title,object_type,document_type,filename",
        "Unpaired,Promo Material,Medical Slide Deck,a.pdf",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.equal(result.created.length, 0);
      assert.equal(result.failed.length, 1);
      assert.match(result.failed[0]!.reason, /is not configured for content type/);
      const count = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 0);
    });
  });

  it("fails a row the caller's content-type access does not admit", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      // userPromoOnly holds a promotional-only role. The non-promotional object
      // type + medical document type pair is correctly configured, so the ONLY
      // thing that can stop this row is the content-type access gate.
      const csv = [
        "title,object_type,document_type,filename",
        "Promotional is fine,Promo Material,Leave Behind,a.pdf",
        "Medical is not,Non-Promotional Material,Medical Slide Deck,b.pdf",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userPromoOnly, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userPromoOnly, tdb),
      });

      assert.equal(result.created.length, 1);
      assert.equal(result.failed.length, 1);
      assert.equal(result.failed[0]!.title, "Medical is not");
      assert.match(result.failed[0]!.reason, /not permitted to create documents of this content type/);

      const leaked = await tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM documents WHERE content_type = 'non_promotional'",
      );
      assert.equal(Number(leaked!.n), 0, "the gate is not weakened just because it is bulk");
    });
  });

  it("refuses the whole request for a view-only role, exactly as POST /api/documents does", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      await assert.rejects(
        () => bulkUploadDocuments(appDb, TENANT_ID, fx.userViewOnly, {
          manifestCsv: HAPPY_CSV,
          archive: happyZip(),
          attachAsset: attachFor(TENANT_ID, fx.userViewOnly, tdb),
        }),
        (e: unknown) =>
          e instanceof BulkUploadRejectedError && e.code === "view_only_role" && e.status === 403,
      );
      const count = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 0);
    });
  });

  it("fails a row naming a division that does not exist or is inactive", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename,division",
        "Bad division,Promo Material,Leave Behind,a.pdf,Nowhere",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.equal(result.failed.length, 1);
      assert.match(result.failed[0]!.reason, /division .* does not exist or is inactive/);
      const count = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 0);
    });
  });
});

// ---------------------------------------------------------------------------
// Optional metadata columns (Veeva "Uploading Multiple Documents" parity).
//
// The columns populate the document's dynamic `data` payload — the same one
// the single-document wizard submits — so createDocument's own denormalisation
// and relational-reference validation run on it. These tests pin: values land
// in data + the denormalised columns, a bad value fails ONLY its row, an
// unknown column is never silently dropped, and the relational gate is not
// bypassed.
// ---------------------------------------------------------------------------
interface MetaFixture {
  brandA: number;
  brandB: number;
  moleculeA: number;
  moleculeB: number;
  therapyA: number;
}

async function seedMetadataFields(fx: Fixture): Promise<MetaFixture> {
  const tdb = getTenantDb(makeDb(pool), TENANT_ID);
  const id = async (sql: string, params: unknown[]) =>
    Number((await tdb.run(sql, params)).lastInsertRowid);
  const therapyA = await id("INSERT INTO therapy_areas (name) VALUES (?)", ["Cardiology"]);
  const moleculeA = await id(
    "INSERT INTO molecules (inn_name, atc_code, therapy_area_id) VALUES (?, ?, ?)",
    ["Atorvastatin", "C10AA05", therapyA],
  );
  const moleculeB = await id(
    "INSERT INTO molecules (inn_name, atc_code, therapy_area_id) VALUES (?, ?, ?)",
    ["Rosuvastatin", "C10AA07", therapyA],
  );
  const brandA = await id("INSERT INTO brands (name, molecule_id) VALUES (?, ?)", ["Heterostat", moleculeA]);
  const brandB = await id("INSERT INTO brands (name, molecule_id) VALUES (?, ?)", ["Rosuva", moleculeB]);
  await tdb.run("INSERT INTO countries_in_scope (country_code, country_name) VALUES ('IN', 'India'), ('VN', 'Vietnam')", []);

  const field = async (slug: string, name: string, type: string, order: number, config = "{}") =>
    tdb.run(
      `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
      [fx.objectTypePromo, name, slug, type, order, config],
    );
  await field("therapy_area", "Therapy Area", "therapy_area_picker", 1);
  await field("molecule", "Molecule", "molecule_picker", 2);
  await field("brand", "Brand", "brand_picker", 3);
  await field("countries", "Countries", "country_multi_picker", 4);
  await field("campaign_code", "Campaign code", "text", 5);
  await field("audience", "Audience", "single_select", 6, JSON.stringify({ options: ["HCP", "Patient"] }));
  return { brandA, brandB, moleculeA, moleculeB, therapyA };
}

describe("bulk upload — optional metadata columns", () => {
  it("parses friendly metadata columns and field:<slug> columns, keeping only non-empty cells", () => {
    const rows = parseManifest([
      "title,object_type,document_type,filename,brand,country,field:campaign_code,mystery",
      "A,Promo Material,Leave Behind,a.pdf,Heterostat,IN;VN,Q3-24,",
      "B,Promo Material,Leave Behind,b.pdf,,,,oops",
    ].join("\n"));
    assert.deepEqual(rows[0]!.metadata, { brand: "Heterostat", country: "IN;VN", "field:campaign_code": "Q3-24" });
    assert.deepEqual(rows[0]!.unknownColumns, [], "an empty cell under an unknown column carries nothing to lose");
    assert.deepEqual(rows[1]!.metadata, {});
    assert.deepEqual(rows[1]!.unknownColumns, ["mystery"]);
  });

  it("populates data + the denormalised columns through createDocument, by name, code or id", async () => {
    await withFixture(async (fx) => {
      const meta = await seedMetadataFields(fx);
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename,therapy_area,molecule,brand,country,field:campaign_code,field:audience",
        // Molecule by bare INN (label is "Atorvastatin (C10AA05)"), brand by name,
        // multi-country by code and by name.
        "Row A,Promo Material,Leave Behind,a.pdf,cardiology,Atorvastatin,heterostat,IN;Vietnam,CMP-1,HCP",
        // Brand by numeric id, molecule by full label.
        `Row B,Promo Material,Leave Behind,b.pdf,,Rosuvastatin (C10AA07),${meta.brandB},VN,,`,
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.equal(result.failed.length, 0, JSON.stringify(result.failed));
      assert.equal(result.created.length, 2);

      const a = await tdb.get<{ brand_id: number; molecule_id: number; therapy_area_id: number; target_country: string; countries_json: string; current_version_id: number }>(
        "SELECT * FROM documents WHERE title = ?", ["Row A"],
      );
      assert.equal(a!.brand_id, meta.brandA);
      assert.equal(a!.molecule_id, meta.moleculeA);
      assert.equal(a!.therapy_area_id, meta.therapyA);
      // M13 — country values are stored canonical (alpha-3).
      assert.equal(a!.target_country, "IND");
      assert.deepEqual(JSON.parse(a!.countries_json), ["IND", "VNM"]);
      const v = await tdb.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?", [a!.current_version_id],
      );
      assert.deepEqual(JSON.parse(v!.data_json), {
        therapy_area: meta.therapyA,
        molecule: meta.moleculeA,
        brand: meta.brandA,
        countries: ["IND", "VNM"],
        campaign_code: "CMP-1",
        audience: "HCP",
      });

      const b = await tdb.get<{ brand_id: number; molecule_id: number }>(
        "SELECT brand_id, molecule_id FROM documents WHERE title = ?", ["Row B"],
      );
      assert.equal(b!.brand_id, meta.brandB);
      assert.equal(b!.molecule_id, meta.moleculeB);
    });
  });

  it("fails only the bad rows — unknown value, unknown column, missing field, relational mismatch — and never aborts", async () => {
    await withFixture(async (fx) => {
      await seedMetadataFields(fx);
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename,brand,molecule,field:nope,colour",
        "Good,Promo Material,Leave Behind,a.pdf,Heterostat,Atorvastatin,,",
        "Unknown brand,Promo Material,Leave Behind,b.pdf,NoSuchBrand,,,",
        "Unknown column value,Promo Material,Leave Behind,b.pdf,,,,blue",
        "Missing field,Promo Material,Leave Behind,b.pdf,,,x,",
        // Rosuva belongs to Rosuvastatin, not Atorvastatin: createDocument's own
        // relational validation must reject it (the gate is not bypassed).
        "Mismatch,Promo Material,Leave Behind,b.pdf,Rosuva,Atorvastatin,,",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.equal(result.created.length, 1, JSON.stringify(result.failed));
      assert.equal(result.created[0]!.title, "Good");
      const reasons = Object.fromEntries(result.failed.map((f) => [f.title, f.reason]));
      assert.match(reasons["Unknown brand"]!, /"NoSuchBrand" is not an active Brand option/);
      assert.match(reasons["Unknown column value"]!, /unknown column "colour"/);
      assert.match(reasons["Missing field"]!, /has no field "nope"/);
      assert.match(reasons["Mismatch"]!, /does not belong to the selected Molecule/);
      const count = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 1, "no document was created for any failed row");
    });
  });

  it("fails a row whose SKU belongs to another brand, or that has a SKU but no brand (Beta #4)", async () => {
    await withFixture(async (fx) => {
      const meta = await seedMetadataFields(fx);
      const tdb = getTenantDb(appDb, TENANT_ID);
      await tdb.run(
        `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
         VALUES (?, 'SKU', 'sku', 'sku_picker', 0, 7, '{}')`,
        [fx.objectTypePromo],
      );
      const sku = Number((await tdb.run(
        "INSERT INTO skus (brand_id, code, label) VALUES (?, ?, ?)", [meta.brandA, "HST-10", "Heterostat 10 mg"],
      )).lastInsertRowid);
      const csv = [
        "title,object_type,document_type,filename,brand,field:sku",
        `Match,Promo Material,Leave Behind,a.pdf,Heterostat,${sku}`,
        `Other brand,Promo Material,Leave Behind,b.pdf,Rosuva,${sku}`,
        `No brand,Promo Material,Leave Behind,b.pdf,,${sku}`,
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.deepEqual(result.created.map((c) => c.title), ["Match"], JSON.stringify(result.failed));
      const reasons = Object.fromEntries(result.failed.map((f) => [f.title, f.reason]));
      assert.match(reasons["Other brand"]!, /SKU HST-10 does not belong to the selected Brand/);
      assert.match(reasons["No brand"]!, /Select the Brand that SKU HST-10 belongs to/);
    });
  });

  it("fails a friendly column when the content type has no such field, rather than dropping it", async () => {
    await withFixture(async (fx) => {
      // No field definitions seeded at all for this test.
      const tdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename,brand",
        "No brand field,Promo Material,Leave Behind,a.pdf,Anything",
        "Blank brand is fine,Promo Material,Leave Behind,b.pdf,",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, tdb),
      });
      assert.equal(result.created.length, 1);
      assert.equal(result.failed.length, 1);
      assert.match(result.failed[0]!.reason, /has no brand field/);
    });
  });
});

// ---------------------------------------------------------------------------
// Blocker 5 — the object type's REQUIRED fields are enforced per row by the
// shared validator (services/requiredFields.ts). A row missing any fails with
// the display names and the CSV column to fill; the other rows proceed.
// ---------------------------------------------------------------------------
describe("bulk upload — required metadata (Blocker 5)", () => {
  async function markRequired(fx: Fixture, slugs: string[]): Promise<void> {
    const tdb = getTenantDb(makeDb(pool), TENANT_ID);
    for (const slug of slugs) {
      await tdb.run("UPDATE field_definitions SET required = 1 WHERE object_type_id = ? AND slug = ?", [fx.objectTypePromo, slug]);
    }
  }

  it("fails a row missing required fields, naming each field and its column; complete rows are created", async () => {
    await withFixture(async (fx) => {
      await seedMetadataFields(fx);
      const tdb = getTenantDb(makeDb(pool), TENANT_ID);
      // A required DATE field has no friendly column — the hint is field:<slug>.
      await tdb.run(
        `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
         VALUES (?, 'Start Date', 'start_date', 'date', 1, 0, '{}')`,
        [fx.objectTypePromo],
      );
      // A required field no form can fill is not enforced (it would block everything).
      await tdb.run(
        `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
         VALUES (?, 'Attachment', 'attachment', 'file_upload', 1, 9, '{}')`,
        [fx.objectTypePromo],
      );
      await markRequired(fx, ["brand", "countries"]);

      const appTdb = getTenantDb(appDb, TENANT_ID);
      const csv = [
        "title,object_type,document_type,filename,brand,country,field:start_date",
        "Complete,Promo Material,Leave Behind,a.pdf,Heterostat,IN,2026-10-01",
        "Incomplete,Promo Material,Leave Behind,b.pdf,,,2026-10-01",
        "No date,Promo Material,Leave Behind,b.pdf,Heterostat,VN,",
      ].join("\n");
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: csv,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, appTdb),
      });
      assert.deepEqual(result.created.map((c) => c.title), ["Complete"], JSON.stringify(result.failed));
      const reasons = Object.fromEntries(result.failed.map((f) => [f.title, f.reason]));
      assert.equal(
        reasons["Incomplete"],
        "Missing required: Brand (column 'brand'), Countries (column 'country')",
      );
      assert.equal(reasons["No date"], "Missing required: Start Date (column 'field:start_date')");
      const count = await appTdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 1, "nothing is created for a row missing required metadata");
    });
  });

  it("a manifest with no metadata columns fails every row when the content type has required fields", async () => {
    await withFixture(async (fx) => {
      await seedMetadataFields(fx);
      await markRequired(fx, ["brand"]);
      const appTdb = getTenantDb(appDb, TENANT_ID);
      const result = await bulkUploadDocuments(appDb, TENANT_ID, fx.userAdmin, {
        manifestCsv: HAPPY_CSV,
        archive: happyZip(),
        attachAsset: attachFor(TENANT_ID, fx.userAdmin, appTdb),
      });
      assert.equal(result.created.length, 0);
      assert.equal(result.failed.length, 2);
      for (const f of result.failed) assert.equal(f.reason, "Missing required: Brand (column 'brand')");
    });
  });
});


// ---------------------------------------------------------------------------
// M1 — the upload is an asynchronous bulk job, and re-uploading the same
// manifest does not silently create the documents twice.
// ---------------------------------------------------------------------------
async function postUpload(
  userId: number,
  csv: string,
  zip: Buffer,
  fields: Record<string, string> = {},
): Promise<{ status: number; body: any; ms: number }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  actor = { userId, tenantId: TENANT_ID };
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append("manifest", new Blob([csv], { type: "text/csv" }), "manifest.csv");
  fd.append("archive", new Blob([zip], { type: "application/zip" }), "files.zip");
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/api/documents/bulk/upload`, { method: "POST", body: fd });
  const ms = Date.now() - t0;
  const text = await res.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, ms };
}

/** Upload, wait for the job, and return the finished job row. */
async function uploadAndWait(userId: number, csv: string, zip: Buffer, fields: Record<string, string> = {}) {
  const res = await postUpload(userId, csv, zip, fields);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await waitForBulkJobsIdle();
  const job = (await getBulkJob(appDb, TENANT_ID, res.body.job_id))!;
  return { res, job };
}

async function jobTempDir(jobId: number): Promise<string> {
  const row = await appDb.get<{ params: Record<string, unknown> }>("SELECT params FROM bulk_jobs WHERE id = ?", [jobId]);
  return String(row!.params._temp_dir);
}

function listTempRoot(): string[] {
  try { return fs.readdirSync(BULK_JOB_TEMP_ROOT).sort(); } catch { return []; }
}

describe("bulk upload — asynchronous job (M1)", () => {
  it("answers 202 with a queued job, and the job records the same per-row report", async () => {
    await withFixture(async (fx) => {
      const res = await postUpload(fx.userAdmin, HAPPY_CSV, happyZip());
      assert.equal(res.status, 202, JSON.stringify(res.body));
      assert.equal(res.body.status, "queued");
      assert.equal(res.body.total, 2);
      assert.equal(res.body.on_duplicate, "skip");
      assert.equal(res.body.status_url, `/api/documents/bulk/jobs/${res.body.job_id}`);

      await waitForBulkJobsIdle();
      const job = (await getBulkJob(appDb, TENANT_ID, res.body.job_id))!;
      assert.equal(job.action, "upload");
      assert.equal(job.status, "completed", job.error_message ?? "");
      assert.equal(job.total, 2);
      assert.equal(job.processed, 2);
      assert.equal(job.succeeded, 2);
      assert.deepEqual(job.results.map((r) => [r.row, r.outcome, r.title]), [
        [2, "created", "Glycomet leave-behind A"],
        [3, "created", "Glycomet leave-behind B"],
      ]);
      for (const r of job.results) {
        assert.ok(r.document_id > 0);
        assert.match(String(r.document_number), /^HET-/);
        assert.ok(r.asset_id && r.file_name);
      }
      assert.equal(job.summary?.created, 2);
      assert.equal(job.summary?.skipped_duplicates, 0);

      // The API projection never exposes the server-side scratch path.
      actor = { userId: fx.userAdmin, tenantId: TENANT_ID };
      const api = await (await fetch(`${baseUrl}/api/documents/bulk/jobs/${job.id}`)).json();
      assert.equal(api.params._temp_dir, undefined);
      assert.equal(api.params._actor, undefined);
      assert.equal(api.params.on_duplicate, "skip");
      assert.equal(api.results.length, 2);

      // Documents really exist, each with its file.
      const tdb = getTenantDb(appDb, TENANT_ID);
      const n = await tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM documents d WHERE EXISTS (SELECT 1 FROM assets a WHERE a.document_id = d.id)",
      );
      assert.equal(Number(n!.n), 2);
    });
  });

  it("a 500-row manifest does not hold the request: 202 first, rows processed by the job", async () => {
    await withFixture(async (fx) => {
      const body = Array.from({ length: 500 }, (_, i) => `Doc ${i},Promo Material,Leave Behind,missing-${i}.pdf`);
      const csv = ["title,object_type,document_type,filename", ...body].join("\n");
      const res = await postUpload(fx.userAdmin, csv, happyZip());
      assert.equal(res.status, 202, JSON.stringify(res.body));
      assert.equal(res.body.total, 500);
      const atResponse = (await getBulkJob(appDb, TENANT_ID, res.body.job_id))!;
      assert.ok(atResponse.processed < 500, `the request returned before the rows were processed (${atResponse.processed})`);
      await waitForBulkJobsIdle();
      const job = (await getBulkJob(appDb, TENANT_ID, res.body.job_id))!;
      assert.equal(job.processed, 500);
      assert.equal(job.failed, 500);
      assert.match(job.results[0]!.message!, /not in the uploaded archive/);
    });
  });

  it("rejects a bad request synchronously and leaves no scratch files behind", async () => {
    await withFixture(async (fx) => {
      const before = listTempRoot();
      const notZip = await postUpload(fx.userAdmin, HAPPY_CSV, Buffer.from("not a zip at all"));
      assert.equal(notZip.status, 400);
      assert.equal(notZip.body.error, "invalid_archive");
      const badCsv = await postUpload(fx.userAdmin, "title,filename\nA,a.pdf", happyZip());
      assert.equal(badCsv.status, 400);
      assert.equal(badCsv.body.error, "missing_columns");
      const viewOnly = await postUpload(fx.userViewOnly, HAPPY_CSV, happyZip());
      assert.equal(viewOnly.status, 403);
      assert.equal(viewOnly.body.error, "view_only_role");
      const badOpt = await postUpload(fx.userAdmin, HAPPY_CSV, happyZip(), { on_duplicate: "maybe" });
      assert.equal(badOpt.status, 400);
      assert.equal(badOpt.body.error, "invalid_on_duplicate");
      await new Promise((r) => setTimeout(r, 100)); // res "close" cleanup is async
      assert.deepEqual(listTempRoot(), before, "every rejected request removed its scratch directory");
      const jobs = await appDb.get<{ n: number }>("SELECT COUNT(*) AS n FROM bulk_jobs");
      assert.equal(Number(jobs!.n), 0, "no job is created for a rejected request");
    });
  });

  it("still reports Blocker 5 required-field rejections per row", async () => {
    await withFixture(async (fx) => {
      await seedMetadataFields(fx);
      await getTenantDb(makeDb(pool), TENANT_ID).run(
        "UPDATE field_definitions SET required = 1 WHERE object_type_id = ? AND slug = 'brand'", [fx.objectTypePromo],
      );
      const { job } = await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      assert.equal(job.status, "completed_with_errors");
      assert.equal(job.succeeded, 0);
      assert.deepEqual(job.results.map((r) => [r.row, r.outcome, r.message]), [
        [2, "failed", "Missing required: Brand (column 'brand')"],
        [3, "failed", "Missing required: Brand (column 'brand')"],
      ]);
    });
  });

  it("removes the job's scratch files after success", async () => {
    await withFixture(async (fx) => {
      const { job } = await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      assert.equal(job.status, "completed");
      const dir = await jobTempDir(job.id);
      assert.ok(dir.startsWith(BULK_JOB_TEMP_ROOT), dir);
      assert.equal(fs.existsSync(dir), false, "scratch directory removed");
    });
  });

  it("removes the job's scratch files after a job-level failure", async () => {
    await withFixture(async (fx) => {
      // A job whose archive turns out unreadable when the runner opens it.
      const dir = await createJobTempDir("upload-");
      fs.writeFileSync(path.join(dir, "manifest.csv"), HAPPY_CSV);
      fs.writeFileSync(path.join(dir, "archive.zip"), "garbage");
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userAdmin, {
        action: "upload", documentIds: [], total: 2, params: { on_duplicate: "skip" }, tempDir: dir,
      });
      await runBulkJob(appDb, TENANT_ID, jobId);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.status, "failed");
      assert.match(job.error_message ?? "", /not a readable ZIP/);
      assert.equal(fs.existsSync(dir), false, "scratch directory removed on failure");
    });
  });

  it("an interrupted job is marked failed at boot recovery and its scratch files removed", async () => {
    await withFixture(async (fx) => {
      const dir = await createJobTempDir("upload-");
      fs.writeFileSync(path.join(dir, "manifest.csv"), HAPPY_CSV);
      fs.writeFileSync(path.join(dir, "archive.zip"), happyZip());
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userAdmin, {
        action: "upload", documentIds: [], total: 2, params: { on_duplicate: "skip" }, tempDir: dir,
      });
      // The previous process died mid-job.
      await appDb.run("UPDATE bulk_jobs SET status = 'running', started_at = now() WHERE id = ?", [jobId]);
      const n = await recoverOrphanedBulkJobs(appDb);
      assert.equal(n, 1);
      const job = (await getBulkJob(appDb, TENANT_ID, jobId))!;
      assert.equal(job.status, "failed");
      assert.equal(job.error_message, INTERRUPTED_MESSAGE);
      assert.equal(fs.existsSync(dir), false, "scratch directory removed by recovery");
    });
  });

  it("refuses to record a scratch directory outside the bulk-job temp root", async () => {
    await withFixture(async (fx) => {
      await assert.rejects(
        () => createBulkJob(appDb, TENANT_ID, fx.userAdmin, {
          action: "upload", documentIds: [], params: {}, tempDir: "/etc",
        }),
        (e: unknown) => (e as { code?: string }).code === "invalid_temp_dir",
      );
    });
  });

  it("drops runner bookkeeping keys a caller passes in params, so they cannot name a directory", async () => {
    await withFixture(async (fx) => {
      // Another job's live scratch directory, under the temp root.
      const victim = await createJobTempDir("upload-");
      fs.writeFileSync(path.join(victim, "manifest.csv"), HAPPY_CSV);
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.userAdmin, {
        action: "upload", documentIds: [], params: { on_duplicate: "skip", _temp_dir: victim, _job_id: 999 },
      });
      const row = await appDb.get<{ params: Record<string, unknown> }>("SELECT params FROM bulk_jobs WHERE id = ?", [jobId]);
      assert.equal(row!.params._temp_dir, undefined);
      assert.equal(row!.params._job_id, undefined);
      assert.equal(row!.params.on_duplicate, "skip");
      await appDb.run("UPDATE bulk_jobs SET status = 'running', started_at = now() WHERE id = ?", [jobId]);
      await recoverOrphanedBulkJobs(appDb);
      assert.equal(fs.existsSync(victim), true, "another job's scratch directory is untouched");
      await removeJobTempDir(victim);
    });
  });
});

describe("bulk upload — duplicate detection (M1)", () => {
  it("re-uploading the same manifest creates nothing and names the existing documents", async () => {
    await withFixture(async (fx) => {
      const first = await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      assert.equal(first.job.succeeded, 2);
      const numbers = first.job.results.map((r) => r.document_number);

      const second = await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      assert.equal(second.job.status, "completed_with_errors");
      assert.equal(second.job.succeeded, 0);
      assert.equal(second.job.summary?.created, 0);
      assert.equal(second.job.summary?.skipped_duplicates, 2);
      assert.match(String(second.job.summary?.notification_message), /0 created, 2 skipped as duplicates, 0 failed/);
      second.job.results.forEach((r, i) => {
        assert.equal(r.outcome, "skipped_duplicate");
        assert.equal(r.error, "skipped_duplicate");
        assert.equal(r.document_id, 0);
        assert.deepEqual(r.duplicate_of?.map((d) => d.document_number), [numbers[i]]);
        assert.equal(r.duplicate_hidden, 0);
        assert.ok(r.message!.includes(String(numbers[i])), r.message);
      });
      const count = await getTenantDb(appDb, TENANT_ID).get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 2, "no second copy");

      // Case and surrounding whitespace in the title do not defeat the check.
      const shouty = HAPPY_CSV.replace("Glycomet leave-behind A", "  GLYCOMET LEAVE-BEHIND a ");
      const third = await uploadAndWait(fx.userAdmin, shouty, happyZip());
      assert.equal(third.job.results[0]!.outcome, "skipped_duplicate");
    });
  });

  it("skips the second of two identical rows inside one manifest", async () => {
    await withFixture(async (fx) => {
      const csv = [
        "title,object_type,document_type,filename",
        "Same doc,Promo Material,Leave Behind,a.pdf",
        "Same doc,Promo Material,Leave Behind,a.pdf",
      ].join("\n");
      const { job } = await uploadAndWait(fx.userAdmin, csv, happyZip());
      assert.deepEqual(job.results.map((r) => r.outcome), ["created", "skipped_duplicate"]);
      assert.match(job.results[1]!.message!, /same title and same file as row 2 of this manifest/);
      assert.equal(job.results[1]!.duplicate_of![0]!.document_id, job.results[0]!.document_id);
    });
  });

  it("on_duplicate=create creates them anyway, and records that choice", async () => {
    await withFixture(async (fx) => {
      await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      const before = Number((await appDb.get<{ max: string | null }>("SELECT MAX(id) AS max FROM system_audit_log"))?.max ?? 0);
      const { res, job } = await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip(), { on_duplicate: "create" });
      assert.equal(res.body.on_duplicate, "create");
      assert.equal(job.params.on_duplicate, "create");
      assert.equal(job.status, "completed");
      assert.equal(job.succeeded, 2);
      for (const r of job.results) {
        assert.equal(r.outcome, "created");
        assert.equal(r.note, "duplicate_created");
        assert.equal(r.duplicate_of?.length, 1);
      }
      const count = await getTenantDb(appDb, TENANT_ID).get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(count!.n), 4);

      await new Promise((r) => setTimeout(r, 250)); // job-created audit is fire-and-forget
      const audits = (await appDb.all<{ action: string; after_json: string | null }>(
        "SELECT action, after_json FROM system_audit_log WHERE id > ? AND tenant_id = ? ORDER BY id", [before, TENANT_ID],
      )).map((a) => ({ action: a.action, after: JSON.parse(a.after_json ?? "{}") as Record<string, unknown> }));
      const created = audits.find((a) => a.action === "document.bulk_job.created");
      assert.equal(created?.after.on_duplicate, "create", "the choice is in the job-created audit");
      const docCreates = audits.filter((a) => a.action === "document.create");
      assert.equal(docCreates.length, 2);
      for (const a of docCreates) assert.equal(a.after.duplicate_created, true);
      const batch = audits.find((a) => a.action === "document.bulk_upload");
      assert.equal(batch?.after.on_duplicate, "create");
      assert.equal(batch?.after.duplicates_created, 2);
      assert.equal(batch?.after.bulk_job_id, job.id);
      // Beta #9: each per-document entry names the job as well, not just the summary.
      const uploads = audits.filter((a) => a.action === "asset.upload");
      assert.equal(uploads.length, 2);
      for (const a of [...docCreates, ...uploads]) assert.equal(a.after.bulk_job_id, job.id, `${a.action} names its job`);
    });
  });

  it("same title with a different file is not a duplicate; same file with a different title is not either", async () => {
    await withFixture(async (fx) => {
      await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      const csv = [
        "title,object_type,document_type,filename",
        "Glycomet leave-behind A,Promo Material,Leave Behind,changed.pdf",
        "A brand-new title,Promo Material,Leave Behind,a.pdf",
      ].join("\n");
      const zip = makeZip([
        { name: "changed.pdf", data: pdfBytes("a-revised") },
        { name: "a.pdf", data: pdfBytes("a") },
      ]);
      const { job } = await uploadAndWait(fx.userAdmin, csv, zip);
      assert.deepEqual(job.results.map((r) => r.outcome), ["created", "created"], JSON.stringify(job.results));
    });
  });

  it("an archived document is not a duplicate", async () => {
    await withFixture(async (fx) => {
      const first = await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      await getTenantDb(appDb, TENANT_ID).run(
        "UPDATE documents SET is_disabled = 1 WHERE id = ?", [first.job.results[0]!.document_id],
      );
      const { job } = await uploadAndWait(fx.userAdmin, HAPPY_CSV, happyZip());
      assert.deepEqual(job.results.map((r) => r.outcome), ["created", "skipped_duplicate"]);
    });
  });

  it("does not reveal a matching document the uploader cannot read", async () => {
    await withFixture(async (fx) => {
      // The admin creates a NON-promotional document; the promotional-only
      // user cannot read it (content-type access).
      const medical = [
        "title,object_type,document_type,filename",
        "Shared title,Non-Promotional Material,Medical Slide Deck,a.pdf",
      ].join("\n");
      const first = await uploadAndWait(fx.userAdmin, medical, happyZip());
      assert.equal(first.job.succeeded, 1, JSON.stringify(first.job.results));
      const hiddenNumber = String(first.job.results[0]!.document_number);

      const promo = [
        "title,object_type,document_type,filename",
        "Shared title,Promo Material,Leave Behind,a.pdf",
      ].join("\n");
      const { job } = await uploadAndWait(fx.userPromoOnly, promo, happyZip());
      const r = job.results[0]!;
      assert.equal(r.outcome, "skipped_duplicate");
      assert.deepEqual(r.duplicate_of, []);
      assert.equal(r.duplicate_hidden, 1);
      assert.match(r.message!, /matches an existing document you cannot view/);
      assert.ok(!JSON.stringify(job).includes(hiddenNumber), "the unreadable document number is not disclosed");
      assert.ok(!JSON.stringify(job.results).includes(`"document_id":${first.job.results[0]!.document_id}`));
    });
  });
});

// ---------------------------------------------------------------------------
// M2 — the manifest accepts what the UI SHOWS (e.g. the "Content Type" label
// "Promotional") as well as the stored names it always accepted; ambiguous
// values fail naming the candidates; unknown values name the valid options;
// and the dialog can download a template + list the valid values.
// ---------------------------------------------------------------------------
async function runUpload(fx: Fixture, csv: string, userId = fx.userAdmin, zip = happyZip()) {
  return bulkUploadDocuments(appDb, TENANT_ID, userId, {
    manifestCsv: csv,
    archive: zip,
    attachAsset: attachFor(TENANT_ID, userId, getTenantDb(appDb, TENANT_ID)),
  });
}

async function getAs(userId: number, url: string, tenantId = TENANT_ID) {
  actor = { userId, tenantId };
  const res = await fetch(`${baseUrl}${url}`);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

describe("bulk upload — UI labels accepted (M2)", () => {
  it("object_type accepts the UI label, the slug and the stored name, case-insensitively and trimmed", async () => {
    await withFixture(async (fx) => {
      const csv = [
        "title,object_type,document_type,filename",
        "By UI label,Promotional,Leave Behind,a.pdf",
        "By UI label lower-case,  promotional ,leave behind,b.pdf",
        "By slug,promo,Leave Behind,a.pdf",
        "By stored name,PROMO MATERIAL,Leave Behind,b.pdf",
        "Non-promo by UI label,Non-Promotional,Medical Slide Deck,a.pdf",
      ].join("\n");
      const zip = makeZip([{ name: "a.pdf", data: pdfBytes("a") }, { name: "b.pdf", data: pdfBytes("b") }]);
      const result = await runUpload(fx, csv, fx.userAdmin, zip);
      // Same title+file combinations are distinct titles, so none are duplicates.
      assert.equal(result.failed.length, 0, JSON.stringify(result.failed));
      assert.equal(result.created.length, 5);
      const tdb = getTenantDb(appDb, TENANT_ID);
      const rows = await tdb.all<{ title: string; object_type_id: number }>("SELECT title, object_type_id FROM documents ORDER BY id");
      const byTitle = Object.fromEntries(rows.map((r) => [r.title, r.object_type_id]));
      assert.equal(byTitle["By UI label"], fx.objectTypePromo);
      assert.equal(byTitle["By UI label lower-case"], fx.objectTypePromo);
      assert.equal(byTitle["By slug"], fx.objectTypePromo);
      assert.equal(byTitle["By stored name"], fx.objectTypePromo);
      assert.equal(byTitle["Non-promo by UI label"], fx.objectTypeNonPromo);
    });
  });

  it("the UI label is ambiguous when two content types share it: the row fails naming both", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(makeDb(pool), TENANT_ID);
      await tdb.run(
        "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES ('Promo Leaflets', 'leaflets', 'HPL', 'promotional')", [],
      );
      const result = await runUpload(fx, [
        "title,object_type,document_type,filename",
        "Ambiguous,Promotional,Leave Behind,a.pdf",
      ].join("\n"));
      assert.equal(result.created.length, 0);
      const reason = result.failed[0]!.reason;
      assert.match(reason, /object_type "Promotional" matches more than one content type/);
      assert.match(reason, /"Promo Material" \(id \d+\)/);
      assert.match(reason, /"Promo Leaflets" \(id \d+\)/);
      const n = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(n!.n), 0, "nothing is guessed");
    });
  });

  it("an exact stored name still wins over a UI label (backward compatible)", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(makeDb(pool), TENANT_ID);
      // A content type literally named "Promotional" (unclassified flag).
      const named = Number((await tdb.run(
        "INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promotional', 'promotional-named', 'HPN')", [],
      )).lastInsertRowid);
      const lc = Number((await tdb.run(
        "INSERT INTO lifecycles (object_type_id, name, slug, is_active, version) VALUES (?, 'Default', 'default', 1, 1)", [named],
      )).lastInsertRowid);
      await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)", [lc]);
      await tdb.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [named, fx.docTypeLeaveBehind]);
      const result = await runUpload(fx, [
        "title,object_type,document_type,filename",
        "Named,Promotional,Leave Behind,a.pdf",
      ].join("\n"));
      assert.equal(result.failed.length, 0, JSON.stringify(result.failed));
      const doc = await tdb.get<{ object_type_id: number }>("SELECT object_type_id FROM documents WHERE id = ?", [result.created[0]!.document_id]);
      assert.equal(doc!.object_type_id, named);
    });
  });

  it("an unknown object_type names the valid values — only those the caller may use", async () => {
    await withFixture(async (fx) => {
      const csv = ["title,object_type,document_type,filename", "Nope,Brochures,Leave Behind,a.pdf"].join("\n");
      const admin = await runUpload(fx, csv);
      assert.match(admin.failed[0]!.reason, /object_type "Brochures" does not exist — valid values: "Non-Promotional Material", "Promo Material"/);
      const promo = await runUpload(fx, csv, fx.userPromoOnly);
      assert.match(promo.failed[0]!.reason, /valid values: "Promo Material"$/);
      assert.ok(!promo.failed[0]!.reason.includes("Non-Promotional"), "an out-of-scope content type is not named");
    });
  });

  it("document_type accepts its code as well as its label; unknown and ambiguous values are explained", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(makeDb(pool), TENANT_ID);
      // Two active document types sharing a label: the label is ambiguous.
      for (const [code, label, order] of [["D1", "Dup", 10], ["D2", "Dup", 11]] as const) {
        const id = Number((await tdb.run(
          `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag)
           VALUES (?, ?, 'Print', ?, 1, 'promotional')`, [code, label, order],
        )).lastInsertRowid);
        await tdb.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [fx.objectTypePromo, id]);
      }
      const result = await runUpload(fx, [
        "title,object_type,document_type,filename",
        "By code,Promotional,lb,a.pdf",
        "Unknown,Promo Material,Poster,b.pdf",
        "Ambiguous label,Promo Material,dup,b.pdf",
      ].join("\n"));
      assert.deepEqual(result.created.map((c) => c.title), ["By code"], JSON.stringify(result.failed));
      const doc = await tdb.get<{ document_type_id: number }>("SELECT document_type_id FROM documents WHERE id = ?", [result.created[0]!.document_id]);
      assert.equal(doc!.document_type_id, fx.docTypeLeaveBehind);
      const reasons = Object.fromEntries(result.failed.map((f) => [f.title, f.reason]));
      assert.match(reasons["Unknown"]!, /document_type "Poster" does not exist — valid values for "Promo Material": "Leave Behind", "Dup"/);
      assert.ok(!reasons["Unknown"]!.includes("Retired Brochure"), "inactive types are not offered");
      assert.match(reasons["Ambiguous label"]!, /matches more than one document type: "Dup" \(code D1, id \d+\), "Dup" \(code D2, id \d+\)/);
    });
  });

  it("division by slug, priority in any case and lifecycle_id by workflow name are accepted", async () => {
    await withFixture(async (fx) => {
      const result = await runUpload(fx, [
        "title,object_type,document_type,filename,division,priority,lifecycle_id",
        "Labels,Promotional,Leave Behind,a.pdf,alpha,High,default",
        "Ids,Promo Material,Leave Behind,b.pdf,Alpha,urgent," + fx.lifecycleId,
        "Bad workflow,Promo Material,Leave Behind,b.pdf,,,Fast Track",
        "Bad division,Promo Material,Leave Behind,b.pdf,Omega,,",
      ].join("\n"));
      assert.deepEqual(result.created.map((c) => c.title).sort(), ["Ids", "Labels"], JSON.stringify(result.failed));
      const tdb = getTenantDb(appDb, TENANT_ID);
      const d = await tdb.get<{ priority: string; division_id: number; lifecycle_id: number }>(
        "SELECT d.priority, d.division_id, s.lifecycle_id FROM documents d JOIN stages s ON s.id = d.current_stage_id WHERE d.title = 'Labels'",
      );
      assert.equal(d!.priority, "high");
      assert.equal(d!.division_id, fx.divisionA);
      assert.equal(d!.lifecycle_id, fx.lifecycleId);
      const reasons = Object.fromEntries(result.failed.map((f) => [f.title, f.reason]));
      assert.match(reasons["Bad workflow"]!, /lifecycle_id "Fast Track" is not an active workflow of "Promo Material" — valid values: "Default"/);
      assert.match(reasons["Bad division"]!, /division "Omega" does not exist or is inactive — valid values: "Alpha"/);
    });
  });

  it("picker columns: label or stored value accepted, ambiguity names the candidates, unknown names valid options (capped)", async () => {
    await withFixture(async (fx) => {
      const meta = await seedMetadataFields(fx);
      const tdb = getTenantDb(makeDb(pool), TENANT_ID);
      // A second brand with the same display name as Heterostat.
      const twin = Number((await tdb.run("INSERT INTO brands (name, molecule_id) VALUES ('Heterostat', ?)", [meta.moleculeA])).lastInsertRowid);
      // Many therapy areas, so the unknown-value list is capped.
      for (let i = 0; i < 20; i++) await tdb.run("INSERT INTO therapy_areas (name) VALUES (?)", [`Area ${String(i).padStart(2, "0")}`]);
      const result = await runUpload(fx, [
        "title,object_type,document_type,filename,brand,molecule,therapy_area,country",
        `By id and ATC code,Promotional,Leave Behind,a.pdf,${meta.brandA},c10aa05,Cardiology,india`,
        "Ambiguous brand,Promotional,Leave Behind,b.pdf,heterostat,,,",
        "Unknown area,Promotional,Leave Behind,b.pdf,,,Oncology,",
        "Unknown country,Promotional,Leave Behind,b.pdf,,,,Atlantis",
      ].join("\n"));
      assert.deepEqual(result.created.map((c) => c.title), ["By id and ATC code"], JSON.stringify(result.failed));
      const doc = await tdb.get<{ molecule_id: number; target_country: string }>("SELECT molecule_id, target_country FROM documents WHERE id = ?", [result.created[0]!.document_id]);
      assert.equal(doc!.molecule_id, meta.moleculeA);
      assert.equal(doc!.target_country, "IND"); // M13 — stored canonical
      const reasons = Object.fromEntries(result.failed.map((f) => [f.title, f.reason]));
      assert.match(reasons["Ambiguous brand"]!, /"heterostat" matches more than one Brand option: /);
      assert.ok(reasons["Ambiguous brand"]!.includes(`"Heterostat" (${meta.brandA})`));
      assert.ok(reasons["Ambiguous brand"]!.includes(`"Heterostat" (${twin})`));
      assert.match(reasons["Unknown area"]!, /"Oncology" is not an active Therapy Area option — valid values: "Area 00",.* … and \d+ more$/);
      assert.match(reasons["Unknown country"]!, /"Atlantis" is not an active Countries option — valid values: "India", "Vietnam"$/);
    });
  });
});

describe("bulk upload — template and valid values (M2)", () => {
  it("the template has the content type's headers, required markers and one realistic example row — and uploads as-is", async () => {
    await withFixture(async (fx) => {
      await seedMetadataFields(fx);
      const tdb = getTenantDb(makeDb(pool), TENANT_ID);
      await tdb.run("UPDATE field_definitions SET required = 1 WHERE object_type_id = ? AND slug IN ('brand', 'molecule')", [fx.objectTypePromo]);
      // An unfillable field has no column.
      await tdb.run(
        `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
         VALUES (?, 'Attachment', 'attachment', 'file_upload', 1, 9, '{}')`, [fx.objectTypePromo],
      );
      const res = await getAs(fx.userAdmin, `/api/documents/bulk/upload/template?object_type_id=${fx.objectTypePromo}`);
      assert.equal(res.status, 200, res.text);
      assert.match(res.headers.get("content-type") ?? "", /^text\/csv/);
      assert.match(res.headers.get("content-disposition") ?? "", /attachment; filename="bulk-upload-template-promo\.csv"/);
      const rows = parseCsv(res.text);
      assert.equal(rows.length, 2, "header + exactly one example row");
      assert.deepEqual(rows[0], [
        "title*", "object_type*", "document_type*", "filename*", "lifecycle_id", "division", "priority",
        "therapy_area", "molecule*", "brand*", "country", "field:campaign_code", "field:audience",
      ]);
      const ex = Object.fromEntries(rows[0]!.map((h, i) => [h, rows[1]![i]]));
      assert.equal(ex["object_type*"], "Promo Material");
      assert.equal(ex["document_type*"], "Leave Behind");
      assert.equal(ex["filename*"], "example-document.pdf");
      assert.equal(ex["priority"], "medium");
      // Relationally consistent: the brand's own molecule and its therapy area.
      assert.equal(ex["brand*"], "Heterostat");
      assert.equal(ex["molecule*"], "Atorvastatin (C10AA05)");
      assert.equal(ex["therapy_area"], "Cardiology");
      assert.equal(ex["country"], "India");
      assert.equal(ex["field:audience"], "HCP");

      // The downloaded template is a manifest the importer accepts unchanged.
      const result = await runUpload(fx, res.text, fx.userAdmin,
        makeZip([{ name: "example-document.pdf", data: pdfBytes("example") }]));
      assert.equal(result.failed.length, 0, JSON.stringify(result.failed));
      assert.equal(result.created.length, 1);
    });
  });

  it("respects tenant and content-type scope, and validates object_type_id", async () => {
    await withFixture(async (fx) => {
      const other = getTenantDb(makeDb(pool), OTHER_TENANT_ID);
      const foreign = Number((await other.run(
        "INSERT INTO object_types (name, slug, id_prefix) VALUES ('Foreign Type', 'foreign', 'WCK')", [],
      )).lastInsertRowid);
      for (const kind of ["template", "valid-values"]) {
        assert.equal((await getAs(fx.userAdmin, `/api/documents/bulk/upload/${kind}?object_type_id=${foreign}`)).status, 404, kind);
        // A promotional-only author cannot get the non-promotional type's template.
        assert.equal((await getAs(fx.userPromoOnly, `/api/documents/bulk/upload/${kind}?object_type_id=${fx.objectTypeNonPromo}`)).status, 404, kind);
        assert.equal((await getAs(fx.userPromoOnly, `/api/documents/bulk/upload/${kind}?object_type_id=${fx.objectTypePromo}`)).status, 200, kind);
        assert.equal((await getAs(fx.userAdmin, `/api/documents/bulk/upload/${kind}`)).status, 400, kind);
        assert.equal((await getAs(fx.userAdmin, `/api/documents/bulk/upload/${kind}?object_type_id=abc`)).status, 400, kind);
      }
    });
  });

  it("neutralises formula-like master data in the template", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(makeDb(pool), TENANT_ID);
      await tdb.run("UPDATE object_types SET name = '=HYPERLINK(\"http://x\",\"x\")' WHERE id = ?", [fx.objectTypePromo]);
      await tdb.run(
        `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
         VALUES (?, 'Audience', 'audience', 'single_select', 0, 1, ?)`,
        [fx.objectTypePromo, JSON.stringify({ options: ["@SUM(A1)", "HCP"] })],
      );
      const res = await getAs(fx.userAdmin, `/api/documents/bulk/upload/template?object_type_id=${fx.objectTypePromo}`);
      assert.equal(res.status, 200, res.text);
      const rows = parseCsv(res.text);
      const ex = Object.fromEntries(rows[0]!.map((h, i) => [h, rows[1]![i]]));
      assert.equal(ex["object_type*"], `'=HYPERLINK("http://x","x")`);
      assert.equal(ex["field:audience"], "'@SUM(A1)");
      assert.ok(!/(^|,)[=@+]/m.test(res.text.replace(/^﻿/, "")), "no cell starts with a formula trigger");
    });
  });

  it("valid values list each column's accepted values, scoped to the caller", async () => {
    await withFixture(async (fx) => {
      await seedMetadataFields(fx);
      const res = await getAs(fx.userAdmin, `/api/documents/bulk/upload/valid-values?object_type_id=${fx.objectTypePromo}`);
      assert.equal(res.status, 200, res.text);
      const body = JSON.parse(res.text) as { object_type: { id: number }; columns: Array<{ column: string; required: boolean; multi: boolean; values?: Array<{ value: string; also?: string[] }> }> };
      assert.equal(body.object_type.id, fx.objectTypePromo);
      const col = (c: string) => body.columns.find((x) => x.column === c)!;
      const promo = col("object_type").values!.find((v) => v.value === "Promo Material")!;
      assert.ok(promo.also!.includes("Promotional"), "the UI label is listed as accepted");
      assert.deepEqual(col("document_type").values!.map((v) => v.value), ["Leave Behind"]);
      assert.ok(col("document_type").values![0]!.also!.includes("LB"));
      assert.deepEqual(col("brand").values!.map((v) => v.value), ["Heterostat", "Rosuva"]);
      assert.equal(col("country").multi, true);
      assert.deepEqual(col("country").values!.map((v) => [v.value, v.also]), [["India", ["IND", "IN"]], ["Vietnam", ["VNM", "VN"]]]);
      assert.deepEqual(col("priority").values!.map((v) => v.value), ["urgent", "high", "medium", "low"]);
      assert.equal(col("title").required, true);

      const scoped = JSON.parse((await getAs(fx.userPromoOnly, `/api/documents/bulk/upload/valid-values?object_type_id=${fx.objectTypePromo}`)).text);
      const otValues = scoped.columns.find((x: { column: string }) => x.column === "object_type").values.map((v: { value: string }) => v.value);
      assert.deepEqual(otValues, ["Promo Material"]);
    });
  });
});
