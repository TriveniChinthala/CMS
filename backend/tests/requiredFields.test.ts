/**
 * Blocker 5 — required document metadata is enforced in the BACKEND by one
 * shared validator (services/requiredFields.ts), on every write path:
 *
 *   - POST /api/documents (single wizard, Upload multiple, drag-and-drop)
 *   - PATCH /api/documents/:id and the bulk update job, both via
 *     updateDocumentData, under the NO-WORSENING rule: a required value that
 *     is present cannot be emptied; one that is already missing (legacy data)
 *     may stay missing so the document's other fields remain editable.
 *   - the ZIP+CSV bulk upload (tests in documentsBulkUpload.test.ts).
 */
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
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import { createDocument, updateDocumentData } from "../src/services/document.js";
import { bulkUpdateMetadata, prepareBulkUpdate, BulkUpdateRejectedError } from "../src/services/documentBulk.js";
import { editableFields } from "../src/services/bulkSelection.js";
import {
  RequiredFieldsMissingError,
  isEmptyFieldValue,
  missingRequiredFields,
} from "../src/services/requiredFields.js";

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fixture {
  objectTypeId: number;
  otherObjectTypeId: number;
  lifecycleId: number;
  stageDraft: number;
  docTypeId: number;
  userAuthor: number;
  brandId: number;
}

/** Background work started by the real create path (analytics hooks) can race
 *  TRUNCATE; retry, as documentsBulkUpload.test.ts does. */
async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; } catch (e) {
      if (attempt >= 40) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[]) => Number((await tdb.run(sql, params)).lastInsertRowid);

  const roleAuthor = await id(
    "INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES (?, ?, '', 0, 'both')",
    ["Author", "author"],
  );
  const userAuthor = await id(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", ["author@h.com", "Author"],
  );
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAuthor, roleAuthor]);

  const brandId = await id("INSERT INTO brands (name) VALUES (?)", ["Glycomet"]);

  const objectTypeId = await id(
    "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES (?, ?, ?, 'promotional')",
    ["Promotional Material", "promo", "HET"],
  );
  const otherObjectTypeId = await id(
    "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES (?, ?, ?, 'promotional')",
    ["Leaflet", "leaflet", "LEA"],
  );
  const lifecycleId = await id(
    "INSERT INTO lifecycles (object_type_id, name, slug, is_active, version) VALUES (?, ?, ?, 1, 1)",
    [objectTypeId, "Default", "default"],
  );
  const stageDraft = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)", [lifecycleId],
  );
  const docTypeId = await id(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag)
     VALUES ('LB', 'Leave Behind', 'Print', 1, 1, 'promotional')`,
    [],
  );
  await tdb.run(
    "INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [objectTypeId, docTypeId],
  );

  const field = (ot: number, slug: string, name: string, type: string, required: 0 | 1, order: number) =>
    tdb.run(
      `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
       VALUES (?, ?, ?, ?, ?, ?, '{}')`,
      [ot, name, slug, type, required, order],
    );
  await field(objectTypeId, "brand", "Brand", "brand_picker", 1, 1);
  await field(objectTypeId, "start_date", "Start Date", "date", 1, 2);
  await field(objectTypeId, "notes", "Notes", "text", 0, 3);
  await field(objectTypeId, "claim_ref", "Claim", "claim_reference", 1, 4); // unfillable: never enforced
  // Same slug + type on another content type, NOT required there.
  await field(otherObjectTypeId, "notes", "Notes", "text", 1, 1);
  await field(otherObjectTypeId, "brand", "Brand", "brand_picker", 0, 2);

  return { objectTypeId, otherObjectTypeId, lifecycleId, stageDraft, docTypeId, userAuthor, brandId };
}

let docCounter = 0;
/** A Draft document created directly — e.g. a legacy Beta row that predates
 *  enforcement and may lack required values. */
async function seedDocument(fx: Fixture, data: Record<string, unknown>, objectTypeId = fx.objectTypeId): Promise<number> {
  docCounter += 1;
  const tdb = getTenantDb(appDb, TENANT_ID);
  const documentId = Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional')`,
    [objectTypeId, fx.lifecycleId, `HET-2026-${String(docCounter).padStart(4, "0")}`, `Doc ${docCounter}`, fx.stageDraft, fx.userAuthor],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions (document_id, version_number, data_json, major_version, minor_version, created_by)
     VALUES (?, 1, ?, 0, 1, ?)`,
    [documentId, JSON.stringify(data), fx.userAuthor],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  return documentId;
}

async function currentData(documentId: number): Promise<Record<string, unknown>> {
  const row = await getTenantDb(appDb, TENANT_ID).get<{ data_json: string }>(
    "SELECT v.data_json FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = ?",
    [documentId],
  );
  return JSON.parse(row!.data_json);
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  docCounter = 0;
  const fx = await seedFixture(makeDb(pool));
  try { return await fn(fx); } finally {
    await new Promise((r) => setTimeout(r, 300));
    await resetDb();
  }
}

// --- HTTP harness: the REAL documents + bulk routers behind requireUser -----
let actor = { userId: 0 };
let server: http.Server;
let baseUrl = "";

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: TENANT_ID, passwordChangedAt: null,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsBulkRouter);
  app.use("/api/documents", documentsRouter);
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
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await resetDb().catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

// ---------------------------------------------------------------------------
describe("requiredFields — the rule", () => {
  it("treats undefined, null, blank strings and empty arrays as empty; false and 0 are values", () => {
    for (const v of [undefined, null, "", "   ", []]) assert.equal(isEmptyFieldValue(v), true, JSON.stringify(v));
    for (const v of [0, false, "x", [1], { a: 1 }]) assert.equal(isEmptyFieldValue(v), false, JSON.stringify(v));
  });

  it("missingRequiredFields lists only empty required fields, in order", () => {
    const req = [
      { slug: "brand", name: "Brand", field_type: "brand_picker" },
      { slug: "lang", name: "Language", field_type: "language_picker" },
    ];
    assert.deepEqual(missingRequiredFields(req, { brand: 3, lang: [] }).map((f) => f.slug), ["lang"]);
    assert.deepEqual(missingRequiredFields(req, { brand: 3, lang: ["en"] }), []);
  });
});

describe("create — POST /api/documents and createDocument", () => {
  it("POST refuses a document missing required fields, naming them; nothing is created", async () => {
    await withFixture(async (fx) => {
      actor = { userId: fx.userAuthor };
      const res = await api("POST", "/api/documents", {
        object_type_id: fx.objectTypeId, document_type_id: fx.docTypeId, title: "No metadata",
        data: { brand: fx.brandId, notes: "hi" },
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, "required_fields_missing");
      assert.equal(res.body.message, "Missing required: Start Date");
      assert.deepEqual(res.body.missing_fields, [{ slug: "start_date", name: "Start Date" }]);
      const n = await getTenantDb(appDb, TENANT_ID).get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(n!.n), 0);
    });
  });

  it("POST creates the document when every fillable required field has a value (unfillable types are not enforced)", async () => {
    await withFixture(async (fx) => {
      actor = { userId: fx.userAuthor };
      const res = await api("POST", "/api/documents", {
        object_type_id: fx.objectTypeId, document_type_id: fx.docTypeId, title: "Complete",
        data: { brand: fx.brandId, start_date: "2026-10-01" },
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.brand_id, fx.brandId);
    });
  });

  it("createDocument enforces only when asked — derived creations (copy, translation, AI) keep their behaviour", async () => {
    await withFixture(async (fx) => {
      await assert.rejects(
        createDocument(appDb, TENANT_ID, fx.userAuthor, {
          objectTypeId: fx.objectTypeId, title: "x", data: {}, enforceRequiredFields: true,
        }),
        (e: Error) => e instanceof RequiredFieldsMissingError && /Brand, Start Date/.test(e.message),
      );
      const derived = await createDocument(appDb, TENANT_ID, fx.userAuthor, { objectTypeId: fx.objectTypeId, title: "y" });
      assert.ok(derived.documentId > 0);
    });
  });
});

describe("edit — PATCH /api/documents/:id (no-worsening rule)", () => {
  it("refuses to clear a required field that has a value", async () => {
    await withFixture(async (fx) => {
      actor = { userId: fx.userAuthor };
      const docId = await seedDocument(fx, { brand: fx.brandId, start_date: "2026-10-01" });
      const res = await api("PATCH", `/api/documents/${docId}`, {
        data: { start_date: "2026-10-01" }, change_reason: "drop brand",
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, "required_fields_missing");
      assert.equal(res.body.message, "Cannot clear required field(s): Brand");
      assert.deepEqual(await currentData(docId), { brand: fx.brandId, start_date: "2026-10-01" }, "no new version");
    });
  });

  it("keeps a legacy document that already lacks required values editable", async () => {
    await withFixture(async (fx) => {
      actor = { userId: fx.userAuthor };
      const legacy = await seedDocument(fx, { brand: fx.brandId });
      const res = await api("PATCH", `/api/documents/${legacy}`, {
        data: { brand: fx.brandId, notes: "added later" }, change_reason: "add notes",
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(await currentData(legacy), { brand: fx.brandId, notes: "added later" });
    });
  });

  it("updateDocumentData — the shared funnel — applies the same rule (blank string counts as empty)", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { brand: fx.brandId, start_date: "2026-10-01" });
      await assert.rejects(
        updateDocumentData(appDb, TENANT_ID, fx.userAuthor, docId, { brand: fx.brandId, start_date: "  " }, "blank"),
        (e: Error) => e instanceof RequiredFieldsMissingError && e.missing.map((f) => f.slug).join() === "start_date",
      );
    });
  });
});

describe("bulk edit — data_patch / data via the bulk update path", () => {
  it("a clear of a required field fails per document; legacy-incomplete documents still accept other edits", async () => {
    await withFixture(async (fx) => {
      const complete = await seedDocument(fx, { brand: fx.brandId, start_date: "2026-10-01" });
      const legacy = await seedDocument(fx, { start_date: "2026-10-01" }); // already missing Brand

      // Clearing brand: refused where it has a value; a no-op where it was already empty.
      const clear = await bulkUpdateMetadata(appDb, TENANT_ID, fx.userAuthor, {
        documentIds: [complete, legacy],
        updates: { data_patch: { clear: ["brand"] }, change_reason: "clear brand" },
      });
      assert.equal(clear.failed, 1);
      assert.equal(clear.errors[0].document_id, complete);
      assert.equal(clear.errors[0].error, "required_fields_missing");
      assert.equal(clear.errors[0].message, "Cannot clear required field(s): Brand");
      assert.equal((await currentData(complete)).brand, fx.brandId);

      // Setting another field works on BOTH, including the legacy one.
      const set = await bulkUpdateMetadata(appDb, TENANT_ID, fx.userAuthor, {
        documentIds: [complete, legacy],
        updates: { data_patch: { set: { notes: "n" } }, change_reason: "notes" },
      });
      assert.equal(set.succeeded, 2, JSON.stringify(set.errors));
      assert.deepEqual(await currentData(legacy), { start_date: "2026-10-01", notes: "n" });
    });
  });

  it("a data replace that drops a required field fails that document", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { brand: fx.brandId, start_date: "2026-10-01" });
      const r = await bulkUpdateMetadata(appDb, TENANT_ID, fx.userAuthor, {
        documentIds: [docId], updates: { data: { notes: "only" }, change_reason: "replace" },
      });
      assert.equal(r.failed, 1);
      assert.equal(r.errors[0].message, "Cannot clear required field(s): Brand, Start Date");
    });
  });

  it("a missing change_reason is change_reason_required, not unsupported_fields", async () => {
    await withFixture(async (fx) => {
      await assert.rejects(
        prepareBulkUpdate(getTenantDb(appDb, TENANT_ID), { data_patch: { set: { notes: "x" } } }),
        (e: Error) => e instanceof BulkUpdateRejectedError && e.message === "change_reason_required",
      );
      actor = { userId: fx.userAuthor };
      const docId = await seedDocument(fx, { brand: fx.brandId, start_date: "2026-10-01" });
      const res = await api("POST", "/api/documents/bulk/update", {
        document_ids: [docId], updates: { data_patch: { set: { notes: "x" } } },
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, "change_reason_required");
      assert.deepEqual(res.body.fields, ["change_reason"]);
      assert.equal(res.body.message, "A change reason is required when editing document data.");

      // L2: the reason sent under another name is still "change reason
      // required", not "unsupported field".
      const misnamed = await api("POST", "/api/documents/bulk/update", {
        document_ids: [docId], updates: { data_patch: { set: { notes: "x" } }, reason: "typo" },
      });
      assert.equal(misnamed.status, 400);
      assert.equal(misnamed.body.error, "change_reason_required");
      assert.deepEqual(misnamed.body.fields, ["change_reason"]);

      // L2: the single-document PATCH says the same, with a message.
      const single = await api("PATCH", `/api/documents/${docId}`, { data: { brand: fx.brandId, start_date: "2026-10-01", notes: "x" } });
      assert.equal(single.status, 400);
      assert.equal(single.body.error, "change_reason_required");
      assert.deepEqual(single.body.fields, ["change_reason"]);
      assert.equal(single.body.message, "A change reason is required when editing document data.");
      const blank = await api("PATCH", `/api/documents/${docId}`, { data: { notes: "x" }, change_reason: "   " });
      assert.equal(blank.body.error, "change_reason_required");
    });
  });

  it("editable-fields reports a shared field as required when ANY selected content type requires it", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx, {});
      const b = await seedDocument(fx, {}, fx.otherObjectTypeId);
      const report = await editableFields(appDb, TENANT_ID, fx.userAuthor, [a, b]);
      const bySlug = Object.fromEntries(report.fields.map((f) => [f.slug, f.required]));
      assert.equal(bySlug.notes, true, "required on Leaflet");
      assert.equal(bySlug.brand, true, "required on Promotional Material");
    });
  });
});
