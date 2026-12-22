import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { seedInnovationFixture, type InnovationFixture } from "./helpers/innovationFixture.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import preMlrRouter, { preMlrApiKeyRouter } from "../src/routes/pre-mlr.js";
import { requireMcpApiKey } from "../src/mcp/auth.js";
import {
  createApiKey,
  parseKeyScopes,
  revokeApiKey,
  KEY_SCOPE_MCP,
  KEY_SCOPE_PRE_MLR_CONTEXT,
} from "../src/services/mcpKeys.js";

// East of Greenwich, so a DATE column mishandled as local midnight shows up as
// the previous day (see the date-only test below). Takes effect before any
// row is read: node:test runs each file in its own process.
process.env.TZ = "Asia/Kolkata";
import {
  buildPreMlrContext,
  excludeSupersededPi,
  isUnexpired,
  parseJsonArray,
} from "../src/services/preMlrContext.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 6, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let fx: InnovationFixture;
let tdb: TenantDb;
let server: Server;
let baseUrl: string;
let sessionUserId: number;
let keyServer: Server;
let keyBaseUrl: string;

const PAST = "2020-01-01 00:00:00";
const FUTURE = "2099-01-01 00:00:00";

async function insertId(sql: string, params: unknown[]): Promise<number> {
  return Number((await tdb.run(sql, params)).lastInsertRowid);
}

const claim = (text: string, cols: { brand: number | null; molecule?: number | null; status?: string; expires?: string | null }) =>
  insertId(
    `INSERT INTO claims (claim_text, claim_type, brand_id, molecule_id, approval_status, expires_at, created_by)
     VALUES (?, 'efficacy', ?, ?, ?, ?, ?)`,
    [text, cols.brand, cols.molecule ?? null, cols.status ?? "approved", cols.expires ?? null, fx.users.admin],
  );

const asset = (name: string, cols: { brand: number; status?: string; expiry?: string | null; deleted?: boolean }) =>
  insertId(
    `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, brand_id, asset_status, expiry_date, deleted_at)
     VALUES (NULL, ?, 'image/png', 'x.png', 10, ?, ?, ?, ?)`,
    [name, cols.brand, cols.status ?? "draft", cols.expiry ?? null, cols.deleted ? PAST : null],
  );

const pi = (brand: number, version: string, status: string, supersedes: number | null = null) =>
  insertId(
    `INSERT INTO pi_documents (brand_id, country_code, version, status, supersedes_pi_id) VALUES (?, 'IN', ?, ?, ?)`,
    [brand, version, status, supersedes],
  );

const brief = (brand: number, status: "draft" | "submitted", primary: string) =>
  insertId(
    `INSERT INTO briefs (brand_id, country_code, status, key_messages, created_by, submitted_at)
     VALUES (?, 'IN', ?, ?, ?, ?)`,
    [brand, status, JSON.stringify({ primary }), fx.users.author, status === "submitted" ? FUTURE : null],
  );

before(async () => {
  await ensurePgMigrations(pool);
  await truncateAllTenants(pool);
  fx = await seedInnovationFixture(db);
  tdb = getTenantDb(db, fx.tenantId);

  await brief(fx.brands.alpha, "submitted", "alpha submitted");
  await brief(fx.brands.alpha, "draft", "alpha draft");
  await brief(fx.brands.beta, "submitted", "beta submitted");

  const rule = (term: string, brand: number | null, active = true) =>
    tdb.run(
      "INSERT INTO terminology_rules (term, term_type, scope_brand_id, is_active) VALUES (?, 'prohibited', ?, ?)",
      [term, brand, active],
    );
  await rule("tenant-term", null);
  await rule("alpha-term", fx.brands.alpha);
  await rule("beta-term", fx.brands.beta);
  await rule("retired-term", fx.brands.alpha, false);

  await tdb.run(
    "INSERT INTO hcp_personas (persona_code, persona_name, specialty) VALUES ('active_p', 'Active', 'Cardiology')",
  );
  await tdb.run(
    "INSERT INTO hcp_personas (persona_code, persona_name, specialty, is_active) VALUES ('off_p', 'Off', 'Cardiology', false)",
  );

  await tdb.run(
    "INSERT INTO brand_voice_guidelines (brand_id, tone, preferred_terms) VALUES (?, 'formal', ?)",
    [fx.brands.alpha, JSON.stringify(["adverse reaction"])],
  );

  await asset("alpha-draft.png", { brand: fx.brands.alpha });
  const approvedAsset = await asset("alpha-approved.png", { brand: fx.brands.alpha, status: "approved", expiry: "2098-06-30" });
  await tdb.run(
    `INSERT INTO asset_rights (asset_id, source_type, license_start_date, license_expiry_date, is_active)
     VALUES (?, 'stock', '2026-01-01', '2098-06-30', true)`,
    [approvedAsset],
  );
  await asset("alpha-expired.png", { brand: fx.brands.alpha, expiry: "2020-01-01" });
  await asset("alpha-withdrawn.png", { brand: fx.brands.alpha, status: "withdrawn" });
  await asset("alpha-deleted.png", { brand: fx.brands.alpha, deleted: true });
  await asset("beta.png", { brand: fx.brands.beta });

  await claim("global claim", { brand: null });
  await claim("global same molecule", { brand: null, molecule: fx.molecules.alpha });
  await claim("global other molecule", { brand: null, molecule: fx.molecules.beta });
  await claim("draft claim", { brand: fx.brands.alpha, status: "draft" });
  await claim("expired claim", { brand: fx.brands.alpha, expires: PAST });
  await claim("future claim", { brand: fx.brands.alpha, expires: FUTURE });
  await claim("beta claim", { brand: fx.brands.beta });

  const oldPi = await pi(fx.brands.alpha, "1.0", "active");
  const newPi = await pi(fx.brands.alpha, "2.0", "active", oldPi);
  await pi(fx.brands.alpha, "0.9", "draft");
  await pi(fx.brands.beta, "1.0", "active");
  const section = await insertId(
    "INSERT INTO pi_sections (pi_document_id, section_name, content, ordinal) VALUES (?, 'Indications', 'Treats X.', 1)",
    [newPi],
  );
  await tdb.run(
    "INSERT INTO claim_pi_sections (claim_id, pi_section_id, page_reference) VALUES (?, ?, 'p.2')",
    [fx.claims.efficacyAlpha, section],
  );

  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user",
      tenantId: fx.tenantId,
      userId: sessionUserId,
      passwordChangedAt: null,
      destroy: (cb: () => void) => cb(),
    };
    next();
  });
  app.use("/pre-mlr", preMlrRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // No session at all, as an agent calling with only a key. Anything the key
  // router passes on lands in the 418 handler, so fall-through is observable.
  const keyApp = express();
  keyApp.use(preMlrApiKeyRouter);
  keyApp.post("/mcp", requireMcpApiKey, (_req, res) => { res.json({ ok: true }); });
  keyApp.use((_req, res) => { res.status(418).json({ error: "fell_through" }); });
  await new Promise<void>((resolve) => { keyServer = keyApp.listen(0, resolve); });
  keyBaseUrl = `http://127.0.0.1:${(keyServer.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => keyServer?.close(resolve));
  await new Promise((resolve) => server?.close(resolve));
  await truncateAllTenants(pool).catch(() => undefined);
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("preMlrContext pure helpers", () => {
  const now = new Date("2026-06-01T00:00:00Z");

  it("treats a missing expiry as live and a past one as expired", () => {
    assert.equal(isUnexpired(null, now), true);
    assert.equal(isUnexpired("2026-01-01", now), false);
    assert.equal(isUnexpired(new Date("2027-01-01"), now), true);
  });

  it("keeps an unparseable expiry rather than dropping the row", () => {
    assert.equal(isUnexpired("not a date", now), true);
  });

  it("parses JSON text arrays and tolerates bad input", () => {
    assert.deepEqual(parseJsonArray('["IN"]'), ["IN"]);
    assert.deepEqual(parseJsonArray(["US"]), ["US"]);
    assert.deepEqual(parseJsonArray("{oops"), []);
  });

  it("drops only PI that another row supersedes", () => {
    const rows = [{ id: 1, supersedes_pi_id: null }, { id: 2, supersedes_pi_id: 1 }];
    assert.deepEqual(excludeSupersededPi(rows).map((r) => r.id), [2]);
  });
});

describe("buildPreMlrContext", () => {
  const load = async () => {
    const context = await buildPreMlrContext(tdb, fx.brands.alpha);
    assert.ok(context);
    return context;
  };

  it("returns null for an unknown brand", async () => {
    assert.equal(await buildPreMlrContext(tdb, 999_999), null);
  });

  it("describes the product", async () => {
    const { product } = await load();
    assert.equal(product.brand_id, fx.brands.alpha);
    assert.equal(product.molecule?.id, fx.molecules.alpha);
    assert.equal(product.therapy_area?.id, fx.therapyAreas.cardio);
  });

  it("includes only this brand's submitted briefs", async () => {
    const { briefs } = await load();
    assert.deepEqual(
      briefs.map((b) => (b as { key_messages: { primary: string } }).key_messages.primary),
      ["alpha submitted"],
    );
  });

  it("merges brand and tenant-wide active terminology", async () => {
    const { terminology } = await load();
    assert.deepEqual(
      terminology.map((t) => (t as { term: string }).term).filter((t) => t.endsWith("-term")).sort(),
      ["alpha-term", "tenant-term"],
    );
  });

  it("returns active personas regardless of brand", async () => {
    const { hcp_personas } = await load();
    const codes = hcp_personas.map((p) => p.persona_code);
    assert.ok(codes.includes("active_p"));
    assert.ok(!codes.includes("off_p"));
  });

  it("returns brand voice and reports where design guidelines came from", async () => {
    const { brand_guidelines } = await load();
    assert.equal((brand_guidelines.voice as { tone: string }).tone, "formal");
    if (brand_guidelines.design) assert.notEqual(brand_guidelines.design_source, null);
    else assert.equal(brand_guidelines.design_source, null);
  });

  it("does not expose the logo's storage path", async () => {
    await tdb.run(
      "INSERT INTO brand_design_guidelines (brand_id, primary_color, logo_path) VALUES (?, '#000000', 'logos/secret.png')",
      [fx.brands.beta],
    );
    const ctx = await buildPreMlrContext(tdb, fx.brands.beta);
    const design = ctx!.brand_guidelines.design as Record<string, unknown>;
    assert.equal(design.primary_color, "#000000");
    assert.ok(!("logo_path" in design));
  });

  it("keeps draft and approved library assets but drops retired ones", async () => {
    const { digital_assets } = await load();
    assert.deepEqual(
      digital_assets.map((a) => a.file_name).sort(),
      ["alpha-approved.png", "alpha-draft.png"],
    );
    assert.match(String(digital_assets[0]?.download_path), /^\/api\/dam\/assets\/\d+\/download$/);
    assert.ok(!("file_path" in digital_assets[0]!));
  });

  it("returns date-only fields as the calendar date, whatever the server's time zone", async () => {
    // TZ is pinned to IST at the top of this file: east of Greenwich, a DATE
    // parsed as local midnight would serialise as the previous day.
    const { digital_assets } = await load();
    const approved = digital_assets.find((a) => a.file_name === "alpha-approved.png")!;
    assert.equal(approved.expiry_date, "2098-06-30");
    const [rights] = approved.rights as Array<Record<string, unknown>>;
    assert.equal(rights?.license_start_date, "2026-01-01");
    assert.equal(rights?.license_expiry_date, "2098-06-30");
  });

  it("scopes claims by approval, expiry, brand and molecule", async () => {
    const { claims_library } = await load();
    const texts = claims_library.map((c) => c.claim_text as string);
    assert.ok(texts.includes("global claim"));
    assert.ok(texts.includes("global same molecule"));
    assert.ok(texts.includes("future claim"));
    for (const excluded of ["global other molecule", "draft claim", "expired claim", "beta claim"]) {
      assert.ok(!texts.includes(excluded), excluded);
    }
  });

  it("attaches PI links to claims", async () => {
    const { claims_library } = await load();
    const linked = claims_library.find((c) => c.id === fx.claims.efficacyAlpha);
    assert.equal(linked?.pi_sections[0]?.page_reference, "p.2");
  });

  it("returns only live PI, with section text", async () => {
    const { pi_documents } = await load();
    assert.deepEqual(pi_documents.map((p) => p.version), ["2.0"]);
    assert.equal(
      (pi_documents[0]?.sections[0] as { content?: string } | undefined)?.content,
      "Treats X.",
    );
  });

  it("reports counts matching each section", async () => {
    const context = await load();
    assert.equal(context.counts.claims_library, context.claims_library.length);
    assert.equal(context.counts.pi_documents, 1);
  });
});

describe("GET /pre-mlr/brands/:brandId/context", () => {
  const get = (path: string) => fetch(`${baseUrl}/pre-mlr/brands/${path}/context`);

  it("returns the payload to a tenant admin", async () => {
    sessionUserId = fx.users.admin;
    const res = await get(String(fx.brands.alpha));
    assert.equal(res.status, 200);
    const body = await res.json() as { product: { brand_id: number } };
    assert.equal(body.product.brand_id, fx.brands.alpha);
  });

  it("refuses a non-admin", async () => {
    sessionUserId = fx.users.author;
    assert.equal((await get(String(fx.brands.alpha))).status, 403);
  });

  it("rejects a malformed id and a missing brand", async () => {
    sessionUserId = fx.users.admin;
    assert.equal((await get("abc")).status, 400);
    assert.equal((await get("999999")).status, 404);
  });
});

describe("key scopes", () => {
  it("defaults to the MCP scope and rejects unknown or empty scopes", () => {
    assert.deepEqual(parseKeyScopes(undefined), [KEY_SCOPE_MCP]);
    assert.deepEqual(parseKeyScopes([KEY_SCOPE_PRE_MLR_CONTEXT, KEY_SCOPE_PRE_MLR_CONTEXT]), [KEY_SCOPE_PRE_MLR_CONTEXT]);
    assert.equal(parseKeyScopes([]), null);
    assert.equal(parseKeyScopes(["admin"]), null);
    assert.equal(parseKeyScopes("pre_mlr:context"), null);
  });
});

describe("GET /pre-mlr/brands/:brandId/context with an API key", () => {
  const mint = async (scopes: string[]) =>
    (await createApiKey(tdb, { name: `key ${scopes.join(",")}`, createdBy: fx.users.admin, scopes })).rawKey;
  const get = (key: string | null, brand: number | string = fx.brands.alpha) =>
    fetch(`${keyBaseUrl}/pre-mlr/brands/${brand}/context`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
    });

  it("returns the payload to a key with the pre_mlr:context scope", async () => {
    const res = await get(await mint([KEY_SCOPE_PRE_MLR_CONTEXT]));
    assert.equal(res.status, 200);
    const body = await res.json() as { product: { brand_id: number } };
    assert.equal(body.product.brand_id, fx.brands.alpha);
  });

  it("audits a key read as an integration call", async () => {
    await get(await mint([KEY_SCOPE_PRE_MLR_CONTEXT]));
    const row = (await pool.query(
      `SELECT actor_id, actor_type FROM system_audit_log
        WHERE action = 'pre_mlr.context_read' AND tenant_id = $1 ORDER BY id DESC LIMIT 1`,
      [fx.tenantId],
    )).rows[0] as { actor_id: number | null; actor_type: string } | undefined;
    assert.equal(row?.actor_type, "integration");
    assert.equal(row?.actor_id, null);
  });

  it("refuses an MCP key, whose * scope does not grant this", async () => {
    const res = await get(await mint([KEY_SCOPE_MCP]));
    assert.equal(res.status, 403);
    assert.equal((await res.json() as { error: string }).error, "insufficient_scope");
  });

  it("refuses an unknown or revoked key", async () => {
    assert.equal((await get(`mcp_${"a".repeat(32)}`)).status, 401);
    const { row, rawKey } = await createApiKey(tdb, {
      name: "revoked", createdBy: fx.users.admin, scopes: [KEY_SCOPE_PRE_MLR_CONTEXT],
    });
    await revokeApiKey(tdb, row.id);
    assert.equal((await get(rawKey)).status, 401);
  });

  it("validates the brand id for key callers too", async () => {
    const key = await mint([KEY_SCOPE_PRE_MLR_CONTEXT]);
    assert.equal((await get(key, "abc")).status, 400);
    assert.equal((await get(key, 999_999)).status, 404);
  });

  it("passes a request with no bearer header on to the session route", async () => {
    assert.equal((await get(null)).status, 418);
  });

  it("keeps a pre-MLR-only key out of the MCP server", async () => {
    const preMlrOnly = await fetch(`${keyBaseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint([KEY_SCOPE_PRE_MLR_CONTEXT])}` },
    });
    assert.equal(preMlrOnly.status, 403);
    assert.equal((await preMlrOnly.json() as { error: string }).error, "insufficient_scope");

    // A normal MCP key gets past the scope check to the existing on/off gate.
    const mcpKey = await fetch(`${keyBaseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${await mint([KEY_SCOPE_MCP])}` },
    });
    assert.equal((await mcpKey.json() as { error?: string }).error, "mcp_disabled");
  });
});
