import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import bcrypt from "bcryptjs";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import { createClaimDraft, createClaimLocalization } from "../src/services/claimLibrary.js";
import claimsRouter from "../src/routes/admin/claims.js";

// CMS-274
// D274-2: claim_localizations.requires_update (migration 071) is set when the
//         source claim's text or variations change after the localisation was
//         written, and when the source is withdrawn; editing the localisation
//         clears it (the text-asset path does the same).
// D274-3: a localisation cannot be approved while its source claim is not
//         approved (409).

const TENANT_ID = 1;
const PASSWORD = "Claim-Drift-Pass-1";
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

let med = 0;
let brand = 0;
let piSection = 0;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<void> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const role = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  med = await id("INSERT INTO users (email, password_hash, name, status) VALUES ('med@w.com', ?, 'Med', 'active')", [bcrypt.hashSync(PASSWORD, 4)]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [med, role]);
  brand = await id("INSERT INTO brands (name) VALUES ('Brand-X')");
  const pi = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand]);
  piSection = await id("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'Warnings')", [pi]);
}

/** A claim in `status` with one localisation in `locStatus`. */
async function claimWithLoc(status: string, locStatus = "draft"): Promise<{ claimId: number; locId: number }> {
  const tdb = getTenantDb(makeDb(pool), TENANT_ID);
  const claimId = await createClaimDraft(tdb, {
    claimText: `Brand-X may cause headache ${Math.random()}.`, claimType: "safety", brandId: brand,
    piLinks: [{ pi_section_id: piSection }],
  }, med);
  const locId = await createClaimLocalization(tdb, claimId, {
    targetLanguageCode: "de", targetLanguageLabel: "German", targetCountryCode: "DE", localizedText: "Deutsch",
  }, med);
  await pool.query("UPDATE claims SET approval_status = $1 WHERE id = $2", [status, claimId]);
  await pool.query("UPDATE claim_localizations SET approval_status = $1 WHERE id = $2", [locStatus, locId]);
  return { claimId, locId };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: med, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/claims", requireTenant, claimsRouter);
  return app;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/admin/claims${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const loc = async (locId: number) => (await pool.query(
  "SELECT approval_status, requires_update, update_reason FROM claim_localizations WHERE id = $1", [locId],
)).rows[0];
const edit = (claimId: number, extra: Record<string, unknown>) => call("PUT", `/${claimId}`, {
  brand_id: brand, pi_section_links: [{ pi_section_id: piSection }], ...extra,
});

describe("claim localisation drift and approval order (CMS-274)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("flags the localisations when the source claim text changes, and editing one clears its flag", async () => {
    const { claimId, locId } = await claimWithLoc("draft");
    const r = await edit(claimId, { claim_text: "Brand-X may cause severe headache." });
    assert.equal(r.status, 200);
    const flagged = await loc(locId);
    assert.equal(flagged.requires_update, true);
    assert.match(flagged.update_reason, /text/i);

    const e = await call("PUT", `/${claimId}/localizations/${locId}`, { localized_text: "Deutsch neu" });
    assert.equal(e.status, 200);
    assert.equal((await loc(locId)).requires_update, false);
    assert.equal((await loc(locId)).update_reason, null);
  });

  it("flags the localisations when the source claim variations change", async () => {
    const { claimId, locId } = await claimWithLoc("draft");
    assert.equal((await edit(claimId, { text_variations: ["Brand-X can cause headache."] })).status, 200);
    assert.equal((await loc(locId)).requires_update, true);
  });

  it("does not flag when an edit leaves text and variations unchanged", async () => {
    const { claimId, locId } = await claimWithLoc("draft");
    assert.equal((await edit(claimId, { name: "Renamed only" })).status, 200);
    assert.equal((await loc(locId)).requires_update, false);
  });

  it("flags the localisations when the source claim is withdrawn", async () => {
    const { claimId, locId } = await claimWithLoc("approved", "approved");
    const r = await call("POST", `/${claimId}/withdraw`, { password: PASSWORD, reason: "Label changed" });
    assert.equal(r.status, 200);
    const flagged = await loc(locId);
    assert.equal(flagged.requires_update, true);
    assert.match(flagged.update_reason, /withdrawn/i);
  });

  it("refuses to approve a localisation while its source claim is not approved", async () => {
    for (const status of ["draft", "under_review", "withdrawn"]) {
      const { claimId, locId } = await claimWithLoc(status, "under_review");
      const r = await call("POST", `/${claimId}/localizations/${locId}/approve`, { password: PASSWORD });
      assert.equal(r.status, 409, status);
      assert.match(r.body.error, /source claim/);
      assert.equal((await loc(locId)).approval_status, "under_review");
    }
  });

  it("approves a localisation of an approved claim", async () => {
    const { claimId, locId } = await claimWithLoc("approved", "under_review");
    const r = await call("POST", `/${claimId}/localizations/${locId}/approve`, { password: PASSWORD });
    assert.equal(r.status, 200);
    assert.equal((await loc(locId)).approval_status, "approved");
  });
});
