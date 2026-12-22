/**
 * A material type's classification (promotional / non-promotional) is set by an admin and decides the content type of
 * the documents created under it, whichever document type is chosen. Before, no admin screen could set it, so a
 * material type an admin created ("Non promotional material") stayed unclassified and its documents came out promotional.
 */
import "./helpers/loadTestEnv.js";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import documentsRouter from "../src/routes/documents.js";
import adminObjectTypesRouter from "../src/routes/admin/object-types.js";

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; } catch (e) {
      if (attempt >= 40) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

let actor = 0;
let server: http.Server;
let baseUrl = "";
let author = 0;
let dtPhoto = 0;
let dtLeaflet = 0;

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[] = []) => Number((await tdb.run(sql, params)).lastInsertRowid);
  const role = await id("INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES ('Author', 'author', '', 0, 'both')");
  author = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('a@h.com', 'x', 'A', 'active')");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [author, role]);
  // Photo has no flag at all, Leaflet is flagged promotional: neither may change what the material type says.
  dtPhoto = await id("INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active) VALUES ('PHO', 'Photo', 'Component', 1, 1)");
  dtLeaflet = await id("INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag) VALUES ('LEA', 'Leaflet', 'Material', 2, 1, 'promotional')");

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = { userType: "user", userId: actor, tenantId: TENANT_ID, passwordChangedAt: null, destroy: (cb: () => void) => cb() };
    (req as unknown as { tenantDb: unknown }).tenantDb = getTenantDb(appDb, TENANT_ID);
    (req as unknown as { tenantId: number }).tenantId = TENANT_ID;
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/object-types", adminObjectTypesRouter);
  app.use("/api/documents", documentsRouter);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise((r) => setTimeout(r, 300));
  await resetDb().catch(() => undefined);
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

async function api(method: string, p: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${p}`, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}

/** A material type made the way an admin makes one, with the lifecycle a document needs. */
async function makeMaterial(name: string, prefix: string, flag?: string | null) {
  actor = author;
  const created = await api("POST", "/api/admin/object-types", { name, id_prefix: prefix, document_type_ids: [dtPhoto, dtLeaflet], ...(flag === undefined ? {} : { content_type_flag: flag }) });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const tdb = getTenantDb(appDb, TENANT_ID);
  const lc = Number((await tdb.run("INSERT INTO lifecycles (object_type_id, name, slug, is_active, version) VALUES (?, 'Default', 'default', 1, 1)", [created.json.id])).lastInsertRowid);
  await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)", [lc]);
  return created.json as { id: number; content_type_flag: string | null };
}
const createDoc = (objectTypeId: number, documentTypeId: number, title: string) =>
  api("POST", "/api/documents", { object_type_id: objectTypeId, document_type_id: documentTypeId, title, data: {} });
const savedContentType = async (documentId: number) =>
  (await getTenantDb(appDb, TENANT_ID).get<{ content_type: string; document_type_id: number }>("SELECT content_type, document_type_id FROM documents WHERE id = ?", [documentId]))!;

describe("the admin sets a material type's classification", () => {
  it("saves it on create, returns it, and an update that does not mention it keeps it", async () => {
    const m = await makeMaterial("Non promotional material", "NPM", "non_promotional");
    assert.equal(m.content_type_flag, "non_promotional");
    const upd = await api("PUT", `/api/admin/object-types/${m.id}`, { name: "Non promotional material", id_prefix: "NPM" });
    assert.equal(upd.status, 200, JSON.stringify(upd.json));
    assert.equal(upd.json.content_type_flag, "non_promotional", "not sent, so unchanged");
    const list = await api("GET", "/api/admin/object-types");
    assert.equal(list.json.find((o: { id: number }) => o.id === m.id).content_type_flag, "non_promotional");
  });

  it("can change it, clear it, and refuses anything else", async () => {
    const m = await makeMaterial("Switchable", "SWI", "promotional");
    assert.equal((await api("PUT", `/api/admin/object-types/${m.id}`, { name: "Switchable", id_prefix: "SWI", content_type_flag: "non_promotional" })).json.content_type_flag, "non_promotional");
    assert.equal((await api("PUT", `/api/admin/object-types/${m.id}`, { name: "Switchable", id_prefix: "SWI", content_type_flag: "" })).json.content_type_flag, null);
    const bad = await api("PUT", `/api/admin/object-types/${m.id}`, { name: "Switchable", id_prefix: "SWI", content_type_flag: "maybe" });
    assert.equal(bad.status, 400);
    assert.equal((await api("POST", "/api/admin/object-types", { name: "Bad", id_prefix: "BAD", content_type_flag: "x" })).status, 400);
  });
});

describe("a document takes the classification of its material type, whatever document type is chosen", () => {
  it("a material type an admin classified non-promotional gives non-promotional documents, with Photo or Leaflet", async () => {
    const m = await makeMaterial("Non promotional material (admin)", "NPA", "non_promotional");
    for (const dt of [dtPhoto, dtLeaflet]) {
      const r = await createDoc(m.id, dt, `doc ${dt}`);
      assert.equal(r.status, 201, JSON.stringify(r.json));
      const row = await savedContentType(r.json.id);
      assert.equal(row.content_type, "non_promotional", `document type ${dt}`);
      assert.equal(row.document_type_id, dt, "the document type the author chose is kept");
    }
  });

  it("a promotional material type gives promotional documents", async () => {
    const m = await makeMaterial("Promotional material (admin)", "PRA", "promotional");
    const r = await createDoc(m.id, dtPhoto, "promo photo");
    assert.equal((await savedContentType(r.json.id)).content_type, "promotional");
  });

  it("a material type nobody classified counts as promotional (so the admin screen shows it as not classified)", async () => {
    const m = await makeMaterial("Unclassified", "UNC");
    assert.equal(m.content_type_flag, null);
    const r = await createDoc(m.id, dtPhoto, "unclassified");
    assert.equal((await savedContentType(r.json.id)).content_type, "promotional");
  });
});

describe("migration 152 classifies the material types that were never classified", () => {
  const sql = fs.readFileSync(path.resolve(import.meta.dirname, "../src/db/pg-migrations/152_classify_object_types.sql"), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
    .split(";").map((s) => s.trim()).filter(Boolean);

  const insert = (db: ReturnType<typeof makeDb>, tenantId: number, name: string, slug: string, flag: string | null) =>
    db.run("INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter, content_type_flag) VALUES (?, ?, ?, 'OT', 24, 0, ?)", [tenantId, name, slug, flag]);

  it("fills the plainly named ones from their name or slug, and leaves the rest and the already classified alone", async () => {
    await withRollback(pool, async (_c, db) => {
      const rid = Math.random().toString(36).slice(2, 8);
      const tenantId = 9152;
      await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, 'active')", [tenantId, `M ${rid}`, `m-${rid}`]);
      const rows: Array<[string, string, string | null, string | null]> = [
        ["Non promotional material", "non-promotional-material-copy", null, "non_promotional"],
        ["Non-Promotional Material", "np-1", null, "non_promotional"],
        ["NonPromo leaflet", "np-2", null, "non_promotional"],
        ["Medical reference", "non_promotional_ref", null, "non_promotional"],
        ["Promotional Material", "pm-1", null, "promotional"],
        ["Promo leaflets", "pm-2", null, "promotional"],
        ["Training deck", "training", null, null],
        ["Corrected by an admin: non promotional", "kept", "promotional", "promotional"],
      ];
      const ids: number[] = [];
      for (const [name, slug, flag] of rows) ids.push(Number((await insert(db, tenantId, name, `${slug}-${rid}`, flag)).lastInsertRowid));
      for (const statement of sql) await db.run(statement);
      for (const [i, [name, , , expected]] of rows.entries()) {
        const got = (await db.get<{ content_type_flag: string | null }>("SELECT content_type_flag FROM object_types WHERE id = ?", [ids[i]]))!.content_type_flag;
        assert.equal(got, expected, name);
      }
    });
  });
});
