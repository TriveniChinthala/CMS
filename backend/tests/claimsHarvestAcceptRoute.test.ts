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

// CMS-278 (D278-1, D278-2): POST /api/documents/:id/harvest-claims/accept must
// not store another tenant's brand / molecule / indication, nor an indication
// of a different molecule, and must apply the PI-section-same-brand rule the
// manual and batch create paths apply. Same 400 messages as the Claims Library.

const T1 = 1;
const T2 = 2;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fx {
  med: number; doc: number; inconsistentDoc: number; brand: number; brand2: number; molecule: number;
  indication: number; indicationOtherMolecule: number;
  otherBrand: number; otherMolecule: number; otherIndication: number;
  piSection: number; piSectionOtherBrand: number;
}
let fx: Fx;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status, harvest_claims_enabled) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active', true)", [T1]);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Acme', 'acme', 'active')", [T2]);
  const t1 = getTenantDb(db, T1);
  const t2 = getTenantDb(db, T2);
  const id1 = async (sql: string, p: unknown[] = []) => Number((await t1.run(sql, p)).lastInsertRowid);
  const id2 = async (sql: string, p: unknown[] = []) => Number((await t2.run(sql, p)).lastInsertRowid);

  const roleMed = await id1("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const med = await id1("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')");
  await t1.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [med, roleMed]);

  const molecule = await id1("INSERT INTO molecules (inn_name) VALUES ('verixaban')");
  const molecule2 = await id1("INSERT INTO molecules (inn_name) VALUES ('placebomycin')");
  const brand = await id1("INSERT INTO brands (name, molecule_id) VALUES ('Verix', ?)", [molecule]);
  const brand2 = await id1("INSERT INTO brands (name, molecule_id) VALUES ('Placebo', ?)", [molecule2]);
  const indication = await id1("INSERT INTO indications (molecule_id, code, label) VALUES (?, 'AF', 'Atrial fibrillation')", [molecule]);
  const indicationOtherMolecule = await id1("INSERT INTO indications (molecule_id, code, label) VALUES (?, 'PX', 'Other')", [molecule2]);

  const otherMolecule = await id2("INSERT INTO molecules (inn_name) VALUES ('othertenantine')");
  const otherBrand = await id2("INSERT INTO brands (name, molecule_id) VALUES ('Acme brand', ?)", [otherMolecule]);
  const otherIndication = await id2("INSERT INTO indications (molecule_id, code, label) VALUES (?, 'OT', 'Other tenant')", [otherMolecule]);

  const pi = await id1("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand]);
  const piSection = await id1("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'Warnings')", [pi]);
  const pi2 = await id1("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand2]);
  const piSectionOtherBrand = await id1("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'Warnings')", [pi2]);

  const ot = await id1("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id1("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id1("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleMed]);
  const doc = Number((await getTenantDb(appDb, T1).run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id, molecule_id)
     VALUES (?, ?, 'WCK-2026-0001', 'Verix leave piece', ?, ?, 'promotional', ?, ?)`,
    [ot, lc, draft, med, brand, molecule],
  )).lastInsertRowid);
  // A legacy document whose stored brand is of another molecule; the batch
  // path takes its scope from the document, so it must be refused per item.
  const inconsistentDoc = Number((await getTenantDb(appDb, T1).run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id, molecule_id)
     VALUES (?, ?, 'WCK-2026-0002', 'Legacy piece', ?, ?, 'promotional', ?, ?)`,
    [ot, lc, draft, med, brand2, molecule],
  )).lastInsertRowid);

  return {
    med, doc, inconsistentDoc, brand, brand2, molecule, indication, indicationOtherMolecule,
    otherBrand, otherMolecule, otherIndication, piSection, piSectionOtherBrand,
  };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: fx.med, tenantId: T1, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsRouter);
  return app;
}

async function accept(body: Record<string, unknown>): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/documents/${fx.doc}/harvest-claims/accept`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function batch(docId: number, body: Record<string, unknown>): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/documents/${docId}/harvest-claims/create-batch`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const claimCount = async () => Number((await pool.query("SELECT COUNT(*) n FROM claims")).rows[0].n);

describe("POST /api/documents/:id/harvest-claims/accept validates scope ids (CMS-278)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    fx = await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("refuses another tenant's indication", async () => {
    const before = await claimCount();
    const r = await accept({ claim_text: "cross-tenant indication", claim_type: "efficacy", indication_id: fx.otherIndication });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "Please select a valid Indication.");
    assert.equal(await claimCount(), before);
  });

  it("refuses an indication of a different molecule", async () => {
    const before = await claimCount();
    const r = await accept({ claim_text: "wrong molecule indication", claim_type: "efficacy", indication_id: fx.indicationOtherMolecule });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "The selected Indication does not belong to the selected Molecule.");
    assert.equal(await claimCount(), before);
  });

  it("refuses another tenant's brand and molecule", async () => {
    const before = await claimCount();
    let r = await accept({ claim_text: "cross-tenant brand", claim_type: "safety", brand_id: fx.otherBrand, molecule_id: fx.otherMolecule });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "Please select a valid Brand.");
    r = await accept({ claim_text: "cross-tenant molecule", claim_type: "safety", molecule_id: fx.otherMolecule });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "Please select a valid Molecule.");
    r = await accept({ claim_text: "brand of other molecule", claim_type: "safety", brand_id: fx.brand2, molecule_id: fx.molecule });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "The selected Brand does not belong to the selected Molecule.");
    assert.equal(await claimCount(), before);
  });

  it("batch create applies the same scope check per item", async () => {
    const item = { client_id: "a", claim_text: "Batch safety.", claim_type: "safety", pi_section_links: [] };
    const bad = await batch(fx.inconsistentDoc, { items: [item], confirm_count: 1 });
    assert.equal(bad.status, 200);
    assert.equal(bad.body.created, 0);
    assert.equal(bad.body.results[0].error, "The selected Brand does not belong to the selected Molecule.");
    const good = await batch(fx.doc, { items: [item], confirm_count: 1 });
    assert.equal(good.status, 201);
    assert.equal(good.body.created, 1);
  });

  it("refuses a PI section of a different brand (D278-2)", async () => {
    const before = await claimCount();
    const r = await accept({
      claim_text: "other brand PI", claim_type: "safety",
      pi_section_links: [{ pi_section_id: fx.piSectionOtherBrand }],
    });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, `pi_section_id ${fx.piSectionOtherBrand} belongs to a different brand`);
    assert.equal(await claimCount(), before);
  });

  it("still accepts a legitimate proposal, defaulting scope to the document", async () => {
    let r = await accept({
      claim_text: "Verix lowers stroke risk in AF.", claim_type: "efficacy", indication_id: fx.indication,
      pi_section_links: [{ pi_section_id: fx.piSection }],
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.approval_status, "draft");
    assert.equal(r.body.brand_id, fx.brand);
    assert.equal(r.body.molecule_id, fx.molecule);
    assert.equal(r.body.indication_id, fx.indication);
    r = await accept({ claim_text: "Verix once daily.", claim_type: "mechanism", brand_id: fx.brand, molecule_id: fx.molecule });
    assert.equal(r.status, 201);
  });
});
