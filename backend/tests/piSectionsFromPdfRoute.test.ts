import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import pg from "pg";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import piRouter from "../src/routes/admin/reference/pi-documents.js";

// POST /:id/sections/propose and /:id/sections/import on a PI document:
// who may call them, that propose writes nothing, that import is append-only
// and guarded by confirm_count, and that existing sections (which claims may be
// linked to) are never touched.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fx { medical: number; stakeholder: number; piWithPdf: number; piNoPdf: number; existingSection: number }
let fx: Fx;
let actor = { userId: 0 };
let server: http.Server;
let baseUrl = "";
const written: string[] = [];

async function pdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  const lines = [
    "1 INDICATIONS AND USAGE",
    "Emrok is indicated for adults with type 2 diabetes mellitus as an adjunct to diet and exercise.",
    "4 CONTRAINDICATIONS",
    "Known hypersensitivity to emrokinib or to any excipient of the product, as listed in the label.",
    "6 ADVERSE REACTIONS",
    "The most common adverse reactions were genital mycotic infections and urinary tract infections.",
  ];
  let y = 780;
  for (const l of lines) { page.drawText(l, { x: 50, y, size: 11, font }); y -= 16; }
  return doc.save();
}

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const roleMed = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const roleView = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Stakeholder', 'stakeholder', '', 0)");
  const medical = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', 'x', 'Med', 'active')");
  const stakeholder = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('stk@w.com', 'x', 'Stk', 'active')");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [medical, roleMed]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [stakeholder, roleView]);
  const brand = await id("INSERT INTO brands (name) VALUES ('Brand-X')");
  const piWithPdf = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand]);
  const piNoPdf = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '2.0', 'active')", [brand]);
  const existingSection = await id(
    "INSERT INTO pi_sections (pi_document_id, section_name, section_code, content, ordinal) VALUES (?, 'Contraindications', '4', 'EXISTING HAND-TYPED TEXT', 0)",
    [piWithPdf],
  );
  // Attach a real PDF where the local storage driver will read it.
  const rel = `pi-attachments/${TENANT_ID}/${randomUUID()}.pdf`;
  const abs = path.join(UPLOADS_ROOT, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, await pdfBytes());
  written.push(abs);
  await tdb.run("UPDATE pi_documents SET file_path = ?, file_name = 'pi.pdf', file_size = 1000, storage_provider = 'local' WHERE id = ?", [rel, piWithPdf]);
  return { medical, stakeholder, piWithPdf, piNoPdf, existingSection };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const r = req as unknown as Record<string, unknown>;
    r.session = { userType: "user", userId: actor.userId, tenantId: TENANT_ID, passwordChangedAt: null, id: `s-${Math.random()}`, destroy: (cb: () => void) => cb() };
    r.tenantId = TENANT_ID;
    r.tenantDb = getTenantDb(appDb, TENANT_ID);
    r.log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/reference/pi-documents", piRouter);
  return app;
}

async function call(pathSuffix: string, body: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/admin/reference/pi-documents/${pathSuffix}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const count = async (piId: number) => Number((await pool.query("SELECT COUNT(*) n FROM pi_sections WHERE pi_document_id = $1", [piId])).rows[0].n);

describe("PI sections from PDF (routes)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    fx = await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(async () => {
    for (const f of written) fs.rmSync(f, { force: true });
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("refuses a view-only user on both routes", async () => {
    actor = { userId: fx.stakeholder };
    assert.equal((await call(`${fx.piWithPdf}/sections/propose`, {})).status, 403);
    assert.equal((await call(`${fx.piWithPdf}/sections/import`, { sections: [{ section_name: "X" }], confirm_count: 1 })).status, 403);
  });

  it("propose: 404 for an unknown PI, 409 when no PDF is attached", async () => {
    actor = { userId: fx.medical };
    assert.equal((await call("999999/sections/propose", {})).status, 404);
    const r = await call(`${fx.piNoPdf}/sections/propose`, {});
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "no_attachment");
  });

  it("propose: reads the attached PDF, flags names that already exist, and writes nothing", async () => {
    actor = { userId: fx.medical };
    const before = await count(fx.piWithPdf);
    const r = await call(`${fx.piWithPdf}/sections/propose`, {});
    assert.equal(r.status, 200);
    assert.equal(r.body.layout, "numbered");
    assert.deepEqual(r.body.sections.map((s: { section_name: string }) => s.section_name), ["Indications and Usage", "Contraindications", "Adverse Reactions"]);
    const flags = Object.fromEntries(r.body.sections.map((s: { section_name: string; already_exists: boolean }) => [s.section_name, s.already_exists]));
    assert.deepEqual(flags, { "Indications and Usage": false, "Contraindications": true, "Adverse Reactions": false });
    assert.equal(r.body.existing_section_count, 1);
    assert.equal(await count(fx.piWithPdf), before, "propose must not write");
  });

  it("import: requires confirm_count to match, validates input, and creates nothing when refused", async () => {
    actor = { userId: fx.medical };
    const before = await count(fx.piWithPdf);
    const ok = [{ section_name: "Overdosage", content: "x" }];
    for (const bad of [undefined, 0, 2, "x"]) {
      const r = await call(`${fx.piWithPdf}/sections/import`, { sections: ok, confirm_count: bad });
      assert.equal(r.status, 400); assert.equal(r.body.error, "confirm_count_mismatch");
    }
    assert.equal((await call(`${fx.piWithPdf}/sections/import`, { sections: [], confirm_count: 0 })).status, 400);
    assert.equal((await call(`${fx.piWithPdf}/sections/import`, { sections: [{ section_name: "  " }], confirm_count: 1 })).status, 400);
    assert.equal((await call(`${fx.piWithPdf}/sections/import`, { sections: [{ section_name: "A".repeat(201) }], confirm_count: 1 })).status, 400);
    assert.equal((await call("999999/sections/import", { sections: ok, confirm_count: 1 })).status, 404);
    assert.equal(await count(fx.piWithPdf), before);
  });

  it("import: appends new sections, skips duplicates, and never touches an existing section", async () => {
    actor = { userId: fx.medical };
    const startedAt = new Date(Date.now() - 1000).toISOString();
    const r = await call(`${fx.piWithPdf}/sections/import`, {
      confirm_count: 4,
      sections: [
        { section_name: "Indications and Usage", section_code: "1", content: "Emrok is indicated for adults." },
        { section_name: "contraindications", section_code: "4", content: "SHOULD NOT OVERWRITE" },
        { section_name: "Adverse Reactions", section_code: "6", content: "Genital mycotic infections." },
        { section_name: "ADVERSE REACTIONS", section_code: "6", content: "again" },
      ],
    });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.created.map((c: { section_name: string }) => c.section_name), ["Indications and Usage", "Adverse Reactions"]);
    assert.deepEqual(r.body.skipped, [
      { section_name: "contraindications", reason: "already_exists" },
      { section_name: "ADVERSE REACTIONS", reason: "duplicate_in_request" },
    ]);
    const rows = (await pool.query("SELECT id, section_name, section_code, content, ordinal FROM pi_sections WHERE pi_document_id = $1 ORDER BY ordinal", [fx.piWithPdf])).rows;
    assert.equal(rows.length, 3);
    // the original is intact and still first; new ones follow it in order
    assert.equal(rows[0].id, fx.existingSection);
    assert.equal(rows[0].content, "EXISTING HAND-TYPED TEXT");
    assert.deepEqual(rows.map((x) => x.section_name), ["Contraindications", "Indications and Usage", "Adverse Reactions"]);
    assert.ok(rows[1].ordinal > rows[0].ordinal && rows[2].ordinal > rows[1].ordinal);
    // The audit record must be committed by the time the import returns.
    const audit = (await pool.query(
      "SELECT after_json FROM system_audit_log WHERE action = 'pi_section.imported_from_pdf' AND created_at >= $1", [startedAt],
    )).rows;
    assert.equal(audit.length, 1);
  });

  it("import: rolls back new sections when the required audit record cannot be committed", async () => {
    actor = { userId: fx.medical };
    const before = await count(fx.piWithPdf);
    await pool.query(`CREATE FUNCTION public.fail_pi_pdf_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'pi_section.imported_from_pdf' THEN RAISE EXCEPTION 'Synthetic PI audit failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_pi_pdf_audit BEFORE INSERT ON system_audit_log FOR EACH ROW EXECUTE FUNCTION public.fail_pi_pdf_audit()`);
    try {
      const response = await call(`${fx.piWithPdf}/sections/import`, {
        confirm_count: 1,
        sections: [{ section_name: "Audit rollback fixture", content: "Synthetic text." }],
      });
      assert.equal(response.status, 500);
      assert.equal(response.body.error, "pi_import_audit_failed");
      assert.equal(await count(fx.piWithPdf), before);
    } finally {
      await pool.query("DROP TRIGGER fail_pi_pdf_audit ON system_audit_log; DROP FUNCTION public.fail_pi_pdf_audit()");
    }
  });

  // Smoke test only: the unique-index race (23505) needs two requests to pass the
  // "already exists" check before either inserts, which cannot be forced
  // in-process. The live end-to-end suite races real HTTP requests for this.
  it("import: concurrent imports of the same name never 500 and leave exactly one row", async () => {
    actor = { userId: fx.medical };
    const body = { confirm_count: 1, sections: [{ section_name: "Race Section", content: "r" }] };
    const rs = await Promise.all(Array.from({ length: 16 }, () => 0).map(() => call(`${fx.piWithPdf}/sections/import`, body)));
    assert.ok(rs.every((r) => r.status < 500), `statuses ${rs.map((r) => r.status)}`);
    const n = Number((await pool.query("SELECT COUNT(*) n FROM pi_sections WHERE pi_document_id = $1 AND section_name = 'Race Section'", [fx.piWithPdf])).rows[0].n);
    assert.equal(n, 1);
  });

  it("import: an all-skipped request returns 200 and changes nothing", async () => {
    actor = { userId: fx.medical };
    const before = await count(fx.piWithPdf);
    const r = await call(`${fx.piWithPdf}/sections/import`, { confirm_count: 1, sections: [{ section_name: "Adverse Reactions", content: "x" }] });
    assert.equal(r.status, 200);
    assert.equal(r.body.created.length, 0);
    assert.equal(await count(fx.piWithPdf), before);
  });
});
