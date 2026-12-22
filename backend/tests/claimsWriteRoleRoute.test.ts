import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import { createClaimDraft, createClaimLocalization } from "../src/services/claimLibrary.js";
import claimsRouter from "../src/routes/admin/claims.js";

// CMS-274 (D274-1): the Claims Library write routes must take the Medical
// Reviewer / Tenant Admin gate the file header promises, at ROUTE level. The
// service tests never saw this because they call the services directly.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

interface Fx {
  med: number; admin: number; stake: number; bm: number; none: number;
  brand: number; piSection: number;
}
let fx: Fx;
let actor = { userId: 0 };
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const role = (name: string, slug: string) =>
    id("INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", [name, slug]);
  const user = async (email: string, roleId: number | null) => {
    const u = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
    if (roleId != null) await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, roleId]);
    return u;
  };
  const med = await user("med@w.com", await role("Medical Reviewer", "medical-reviewer"));
  const admin = await user("admin@w.com", await role("Tenant Admin", "tenant-admin"));
  const stake = await user("stake@w.com", await role("Stakeholder", "stakeholder"));
  const bm = await user("bm@w.com", await role("Brand Manager", "brand-manager"));
  const none = await user("none@w.com", null);
  const brand = await id("INSERT INTO brands (name) VALUES ('Brand-X')");
  const pi = await id("INSERT INTO pi_documents (brand_id, version, status) VALUES (?, '1.0', 'active')", [brand]);
  const piSection = await id("INSERT INTO pi_sections (pi_document_id, section_name) VALUES (?, 'Warnings')", [pi]);
  return { med, admin, stake, bm, none, brand, piSection };
}

/** A fresh draft safety claim (submittable: it has a PI link) plus one draft localization. */
async function draftClaim(text: string): Promise<{ claimId: number; locId: number }> {
  const tdb = getTenantDb(makeDb(pool), TENANT_ID);
  const claimId = await createClaimDraft(tdb, {
    claimText: text, claimType: "safety", brandId: fx.brand,
    piLinks: [{ pi_section_id: fx.piSection }],
  }, fx.med);
  const locId = await createClaimLocalization(tdb, claimId, {
    targetLanguageCode: "de", targetLanguageLabel: "German", targetCountryCode: "DE", localizedText: "Deutsch",
  }, fx.med);
  return { claimId, locId };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: TENANT_ID, passwordChangedAt: null,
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
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const newClaim = () => ({
  claim_text: "Brand-X may cause headache.", claim_type: "safety", brand_id: fx.brand,
  pi_section_links: [{ pi_section_id: fx.piSection }],
});
const editBody = () => ({
  claim_text: "edited", brand_id: fx.brand, pi_section_links: [{ pi_section_id: fx.piSection }],
  text_variations: ["v"],
});
const locBody = { target_language_code: "es", target_language_label: "Spanish", target_country_code: "MX", localized_text: "es" };

describe("Claims Library write routes require Medical Reviewer or Tenant Admin (CMS-274)", () => {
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

  for (const who of ["stake", "bm", "none"] as const) {
    it(`refuses every claim write for ${who} and changes nothing`, async () => {
      const { claimId, locId } = await draftClaim(`original ${who}`);
      actor = { userId: fx[who] };
      const calls: Array<[string, string, unknown?]> = [
        ["POST", "/", newClaim()],
        ["PUT", `/${claimId}`, editBody()],
        ["POST", `/${claimId}/submit`],
        ["POST", `/${claimId}/localizations`, locBody],
        ["PUT", `/${claimId}/localizations/${locId}`, { localized_text: "hacked" }],
        ["POST", `/${claimId}/localizations/${locId}/submit`],
      ];
      for (const [m, p, b] of calls) {
        const r = await call(m, p, b);
        assert.equal(r.status, 403, `${who} ${m} ${p}`);
        assert.match(r.body.error, /Medical Reviewer or Tenant Admin/);
      }
      const claim = (await pool.query("SELECT claim_text, approval_status FROM claims WHERE id = $1", [claimId])).rows[0];
      assert.equal(claim.claim_text, `original ${who}`);
      assert.equal(claim.approval_status, "draft");
      const loc = (await pool.query("SELECT localized_text, approval_status FROM claim_localizations WHERE id = $1", [locId])).rows[0];
      assert.equal(loc.localized_text, "Deutsch");
      assert.equal(loc.approval_status, "draft");
      assert.equal(Number((await pool.query("SELECT COUNT(*) n FROM claim_localizations WHERE claim_id = $1", [claimId])).rows[0].n), 1);
      // Reads stay open to any tenant user.
      assert.equal((await call("GET", `/${claimId}`)).status, 200);
      assert.equal((await call("GET", `/${claimId}/localizations`)).status, 200);
    });
  }

  for (const who of ["med", "admin"] as const) {
    it(`lets ${who} create, edit, localise and submit`, async () => {
      actor = { userId: fx[who] };
      const created = await call("POST", "/", newClaim());
      assert.equal(created.status, 201);
      const claimId = created.body.id as number;
      const edited = await call("PUT", `/${claimId}`, editBody());
      assert.equal(edited.status, 200);
      assert.equal(edited.body.claim_text, "edited");
      const loc = await call("POST", `/${claimId}/localizations`, locBody);
      assert.equal(loc.status, 201);
      assert.equal((await call("PUT", `/${claimId}/localizations/${loc.body.id}`, { localized_text: "es v2" })).status, 200);
      assert.equal((await call("POST", `/${claimId}/localizations/${loc.body.id}/submit`)).status, 200);
      const submitted = await call("POST", `/${claimId}/submit`);
      assert.equal(submitted.status, 200);
      assert.equal(submitted.body.approval_status, "under_review");
    });
  }
});
