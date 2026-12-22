import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import claimsRouter from "../src/routes/admin/claims.js";

// CMS-274: POST/PUT /api/admin/claims validate the product scope through the
// one shared Claims Library check: brand and molecule exist in this tenant,
// the brand belongs to the molecule, the indication belongs to the molecule.
// Only ids being set or changed are validated, so editing a claim whose stored
// scope is already inconsistent still works when the scope is left alone.

const T1 = 1;
const T2 = 2;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

interface Fx {
  med: number; brand: number; molecule: number; brandOfMolecule2: number; molecule2: number;
  indication: number; otherBrand: number; otherMolecule: number; piSection: number; inconsistentClaim: number;
}
let fx: Fx;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [T1]);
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
  const brandOfMolecule2 = await id1("INSERT INTO brands (name, molecule_id) VALUES ('Placebo', ?)", [molecule2]);
  const indication = await id1("INSERT INTO indications (molecule_id, code, label) VALUES (?, 'AF', 'Atrial fibrillation')", [molecule]);
  const otherMolecule = await id2("INSERT INTO molecules (inn_name) VALUES ('othertenantine')");
  const otherBrand = await id2("INSERT INTO brands (name, molecule_id) VALUES ('Acme brand', ?)", [otherMolecule]);

  // Brandless PI so the PI-brand rule never masks the scope rule under test.
  const pi = await id1("INSERT INTO pi_documents (version, status) VALUES ('1.0', 'active')");
  const piSection = await id1("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'Warnings')", [pi]);

  // Legacy row written before this validation existed: brand of another molecule.
  const inconsistentClaim = await id1(
    "INSERT INTO claims (claim_text, claim_type, brand_id, molecule_id, created_by) VALUES ('legacy', 'safety', ?, ?, ?)",
    [brandOfMolecule2, molecule, med],
  );
  return { med, brand, molecule, brandOfMolecule2, molecule2, indication, otherBrand, otherMolecule, piSection, inconsistentClaim };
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
  app.use("/api/admin/claims", requireTenant, claimsRouter);
  return app;
}

async function call(method: string, path: string, body: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/admin/claims${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const claim = (scope: Record<string, unknown>) => ({
  claim_text: "Verix may cause headache.", claim_type: "safety",
  pi_section_links: [{ pi_section_id: fx.piSection }], ...scope,
});
const claimCount = async () => Number((await pool.query("SELECT COUNT(*) n FROM claims")).rows[0].n);

const BAD = () => [
  [{ brand_id: fx.otherBrand }, "Please select a valid Brand."],
  [{ molecule_id: fx.otherMolecule }, "Please select a valid Molecule."],
  [{ brand_id: fx.otherBrand, molecule_id: fx.otherMolecule }, "Please select a valid Brand."],
  [{ brand_id: fx.brandOfMolecule2, molecule_id: fx.molecule }, "The selected Brand does not belong to the selected Molecule."],
] as Array<[Record<string, unknown>, string]>;

describe("Claims Library create/edit validate brand, molecule and indication scope (CMS-274)", () => {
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

  it("create refuses other-tenant brand/molecule and a brand of another molecule", async () => {
    const before = await claimCount();
    for (const [scope, msg] of BAD()) {
      const r = await call("POST", "/", claim(scope));
      assert.equal(r.status, 400, JSON.stringify(scope));
      assert.equal(r.body.error, msg);
    }
    assert.equal(await claimCount(), before);
  });

  it("create accepts valid combinations", async () => {
    for (const scope of [
      {}, { brand_id: fx.brand }, { molecule_id: fx.molecule },
      { brand_id: fx.brand, molecule_id: fx.molecule, indication_id: fx.indication },
    ]) {
      const r = await call("POST", "/", claim(scope));
      assert.equal(r.status, 201, JSON.stringify(scope));
    }
  });

  it("edit refuses the same bad scopes and leaves the claim alone", async () => {
    const created = await call("POST", "/", claim({ brand_id: fx.brand, molecule_id: fx.molecule }));
    for (const [scope, msg] of BAD()) {
      const r = await call("PUT", `/${created.body.id}`, claim(scope));
      assert.equal(r.status, 400, JSON.stringify(scope));
      assert.equal(r.body.error, msg);
    }
    const row = (await pool.query("SELECT brand_id, molecule_id FROM claims WHERE id = $1", [created.body.id])).rows[0];
    assert.deepEqual(row, { brand_id: fx.brand, molecule_id: fx.molecule });
  });

  it("edit with a valid scope, and a partial edit, still pass", async () => {
    const created = await call("POST", "/", claim({ brand_id: fx.brand }));
    let r = await call("PUT", `/${created.body.id}`, claim({ brand_id: fx.brand, molecule_id: fx.molecule, indication_id: fx.indication }));
    assert.equal(r.status, 200);
    assert.equal(r.body.indication_id, fx.indication);
    // Text-only edit that resends the stored scope.
    r = await call("PUT", `/${created.body.id}`, { ...claim({ brand_id: fx.brand, molecule_id: fx.molecule }), claim_text: "reworded" });
    assert.equal(r.status, 200);
    assert.equal(r.body.claim_text, "reworded");
  });

  it("an existing inconsistent claim can still be edited when its scope is unchanged, but not moved to another bad scope", async () => {
    const id = fx.inconsistentClaim;
    let r = await call("PUT", `/${id}`, { ...claim({ brand_id: fx.brandOfMolecule2, molecule_id: fx.molecule }), claim_text: "legacy reworded" });
    assert.equal(r.status, 200);
    assert.equal(r.body.claim_text, "legacy reworded");
    r = await call("PUT", `/${id}`, claim({ brand_id: fx.brandOfMolecule2, molecule_id: fx.molecule, indication_id: fx.indication }));
    assert.equal(r.status, 200, "adding a valid indication does not re-judge the untouched brand");
    r = await call("PUT", `/${id}`, claim({ brand_id: fx.otherBrand, molecule_id: fx.molecule }));
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "Please select a valid Brand.");
  });
});
