/**
 * The content type of a document is the one of the material type the author picked. A document type never changes
 * it, and its own promotional flag never hides it from the list.
 */
import "./helpers/loadTestEnv.js";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import documentsRouter from "../src/routes/documents.js";
import contentTypesRouter from "../src/routes/content-types.js";
import { contentTypeOfMaterial } from "../src/services/documentContentType.js";

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

describe("contentTypeOfMaterial", () => {
  it("is the material type's own flag, whatever else is chosen", () => {
    assert.equal(contentTypeOfMaterial("promotional"), "promotional");
    assert.equal(contentTypeOfMaterial("non_promotional"), "non_promotional");
    assert.equal(contentTypeOfMaterial("promotional", ["non_promotional"]), "promotional");
    assert.equal(contentTypeOfMaterial("non_promotional", ["promotional"]), "non_promotional");
  });

  it("is promotional for an unclassified material type, unless the author's role has non-promotional access only", () => {
    assert.equal(contentTypeOfMaterial(null), "promotional");
    assert.equal(contentTypeOfMaterial(undefined, null), "promotional");
    assert.equal(contentTypeOfMaterial(null, ["promotional", "non_promotional"]), "promotional");
    assert.equal(contentTypeOfMaterial(null, ["promotional"]), "promotional");
    assert.equal(contentTypeOfMaterial(null, ["non_promotional"]), "non_promotional");
    assert.equal(contentTypeOfMaterial(null, []), "promotional");
  });
});

interface Fixture {
  promoOt: number; nonPromoOt: number; unflaggedOt: number;
  dtPromo: number; dtNonPromo: number; dtNoFlag: number;
  both: number; promoOnly: number; nonPromoOnly: number;
}

async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; } catch (e) {
      if (attempt >= 40) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function seed(): Promise<Fixture> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[] = []) => Number((await tdb.run(sql, params)).lastInsertRowid);

  const user = async (access: string, n: string) => {
    const role = await id("INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES (?, ?, '', 0, ?)", [`R ${n}`, `r-${n}`, access]);
    const u = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [`${n}@h.com`, n]);
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, role]);
    return u;
  };
  const both = await user("both", "both");
  const promoOnly = await user("promotional", "promo");
  const nonPromoOnly = await user("non_promotional", "nonpromo");

  const ot = async (name: string, slug: string, flag: string | null) => {
    const o = await id("INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES (?, ?, ?, ?)", [name, slug, slug.slice(0, 3).toUpperCase(), flag]);
    const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active, version) VALUES (?, 'Default', 'default', 1, 1)", [o]);
    await id("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)", [lc]);
    return o;
  };
  const promoOt = await ot("Promotional Material", "promo", "promotional");
  const nonPromoOt = await ot("Non-Promotional Material", "nonpromo", "non_promotional");
  const unflaggedOt = await ot("Custom Material", "custom", null);

  const dt = (code: string, label: string, flag: string | null) =>
    id("INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, content_type_flag) VALUES (?, ?, 'Print', 1, 1, ?)", [code, label, flag]);
  const dtPromo = await dt("PRM", "Leaflet", "promotional");
  const dtNonPromo = await dt("NPR", "Photo", "non_promotional");
  const dtNoFlag = await dt("NOF", "Image", null);
  // The admin links every document type to every material type.
  for (const o of [promoOt, nonPromoOt, unflaggedOt]) {
    for (const d of [dtPromo, dtNonPromo, dtNoFlag]) await tdb.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [o, d]);
  }
  return { promoOt, nonPromoOt, unflaggedOt, dtPromo, dtNonPromo, dtNoFlag, both, promoOnly, nonPromoOnly };
}

let actor = 0;
let server: http.Server;
let baseUrl = "";
let fx: Fixture;

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  fx = await seed();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = { userType: "user", userId: actor, tenantId: TENANT_ID, passwordChangedAt: null, destroy: (cb: () => void) => cb() };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/content-types", contentTypesRouter);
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
const contentTypeOf = async (documentId: number) =>
  (await getTenantDb(appDb, TENANT_ID).get<{ content_type: string; document_type_id: number }>("SELECT content_type, document_type_id FROM documents WHERE id = ?", [documentId]))!;
const create = (objectTypeId: number, documentTypeId: number, title: string) =>
  api("POST", "/api/documents", { object_type_id: objectTypeId, document_type_id: documentTypeId, title, data: {} });

describe("creating a document: the document type does not change the content type", () => {
  it("a promotional material with a document type flagged non-promotional stays promotional", async () => {
    actor = fx.both;
    const r = await create(fx.promoOt, fx.dtNonPromo, "Photo on promo");
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const row = await contentTypeOf(r.json.id);
    assert.equal(row.content_type, "promotional");
    assert.equal(row.document_type_id, fx.dtNonPromo, "the document type the author chose is kept");
  });

  it("a non-promotional material with a document type flagged promotional stays non-promotional", async () => {
    actor = fx.both;
    const r = await create(fx.nonPromoOt, fx.dtPromo, "Leaflet on non-promo");
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal((await contentTypeOf(r.json.id)).content_type, "non_promotional");
  });

  it("every document type gives the same content type under one material type", async () => {
    actor = fx.both;
    for (const dt of [fx.dtPromo, fx.dtNonPromo, fx.dtNoFlag]) {
      const r = await create(fx.promoOt, dt, `promo ${dt}`);
      assert.equal(r.status, 201, JSON.stringify(r.json));
      assert.equal((await contentTypeOf(r.json.id)).content_type, "promotional", `document type ${dt}`);
    }
  });

  it("a document type no admin linked to the material type is still refused", async () => {
    actor = fx.both;
    const extra = Number((await getTenantDb(appDb, TENANT_ID).run("INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active) VALUES ('UNL', 'Unlinked', 'Print', 1, 1)", [])).lastInsertRowid);
    const r = await create(fx.promoOt, extra, "unlinked");
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "document_type_not_allowed_for_content_type");
  });

  it("the role gate follows the material type: a promotional-only author cannot start a non-promotional document", async () => {
    actor = fx.promoOnly;
    const r = await create(fx.nonPromoOt, fx.dtPromo, "not allowed");
    assert.equal(r.status, 403);
    assert.equal(r.json.error, "content_type_not_permitted");
    const ok = await create(fx.promoOt, fx.dtNonPromo, "allowed");
    assert.equal(ok.status, 201, "a non-promotional-flagged document type no longer blocks a promotional author");
  });

  it("an unclassified material type follows the author's role, never the document type", async () => {
    actor = fx.nonPromoOnly;
    const r = await create(fx.unflaggedOt, fx.dtPromo, "custom, non-promo author");
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal((await contentTypeOf(r.json.id)).content_type, "non_promotional");
    actor = fx.both;
    const both = await create(fx.unflaggedOt, fx.dtNonPromo, "custom, any author");
    assert.equal((await contentTypeOf(both.json.id)).content_type, "promotional");
  });
});

describe("the Document Type list of the create form", () => {
  const labels = (rows: Array<{ type_label: string }>) => rows.map((r) => r.type_label).sort();

  it("offers every document type linked to the material type, whatever its flag", async () => {
    actor = fx.both;
    for (const ot of [fx.promoOt, fx.nonPromoOt, fx.unflaggedOt]) {
      const r = await api("GET", `/api/content-types?active=1&object_type_id=${ot}`);
      assert.equal(r.status, 200);
      assert.deepEqual(labels(r.json), ["Image", "Leaflet", "Photo"], `material type ${ot}`);
    }
  });

  it("the plain list is not narrowed by the flag either, for a restricted role", async () => {
    for (const user of [fx.promoOnly, fx.nonPromoOnly]) {
      actor = user;
      const r = await api("GET", "/api/content-types?active=1");
      for (const label of ["Image", "Leaflet", "Photo"]) assert.ok(labels(r.json).includes(label), `${label} for user ${user}`);
    }
  });

  it("is not narrowed by the flag for a restricted role either", async () => {
    for (const user of [fx.promoOnly, fx.nonPromoOnly]) {
      actor = user;
      const r = await api("GET", `/api/content-types?active=1&object_type_id=${fx.promoOt}`);
      assert.deepEqual(labels(r.json), ["Image", "Leaflet", "Photo"]);
    }
  });
});
