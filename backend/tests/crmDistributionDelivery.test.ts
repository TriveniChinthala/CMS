/**
 * CRM content publishing — end-to-end delivery and logging (Roadmap #81)
 *
 * WHY THIS FILE EXISTS ALONGSIDE distribution.test.ts
 * ---------------------------------------------------
 * The publish path itself — services/crmDistribution.ts, routes/distribution.ts
 * and the `crm_distribution_log` table from pg-migrations/032 — already exists
 * and is not changed by this file. What did NOT exist was any test that drives
 * it end to end.
 *
 * tests/distribution.test.ts is thorough but entirely PURE: it exercises
 * `evaluateSendGuards`, the payload builders, the response parsers and
 * `sanitizeLogPayload` as functions, with no database and no network. That
 * leaves four things untested, and they are precisely the four the roadmap item
 * cares about:
 *
 *   1. that a publish actually obtains its bearer token through crmOAuth.ts's
 *      `fetchSalesforceToken` — with the stored client id and the DECRYPTED
 *      secret — and puts that exact token on the content POST;
 *   2. that a success AND a failure each land a correctly-shaped row in
 *      `crm_distribution_log`, which is the "usage tracking" half of the
 *      feature and the whole reason it is a delivery log rather than a boolean;
 *   3. that a tenant with no CRM configured gets a clean, named refusal rather
 *      than a crash or a half-written log row;
 *   4. that the delivery log is tenant-isolated.
 *
 * Between a unit test of `evaluateSendGuards` and a real publish sit the token
 * fetch, the decryption, the Authorization header, four different failure
 * branches and five `insertLog` call sites. This file covers that span.
 *
 *
 * HOW THE NETWORK IS FAKED
 * ------------------------
 * `globalThis.fetch` is replaced for the duration of each case. That is the
 * lowest honest seam: crmOAuth.ts's `fetchWithRetry` and crmDistribution.ts's
 * `postSalesforceJson` both bottom out in the global `fetch`, so stubbing it
 * leaves ALL the real code under test — the Basic-auth header construction, the
 * AES-GCM secret decryption, the token cache, the retry logic, the response
 * parsing and every `insertLog` branch. Stubbing `fetchSalesforceToken` instead
 * would have skipped exactly the thing requirement (1) is about.
 *
 * Every recorded call is asserted against, so "it worked" can never mean "it
 * never called out at all".
 *
 * The token cache in crmOAuth.ts is keyed by
 * `accessTokenUrl|clientId|clientAuth`, and it is module-level and deliberately
 * not reset between tests — so each case below uses its OWN access-token URL.
 * Sharing one would let a token cached by an earlier case satisfy a later one
 * that is supposed to fail at the token step.
 */

import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { encryptCrmSecret, type CrmOAuthRow } from "../src/services/crmOAuth.js";
import { encryptS3Secret } from "../src/services/storageConfig.js";
import {
  sendDocumentForDistribution,
  loadDistributionDocument,
} from "../src/services/crmDistribution.js";

const TENANT_A = 1;
const TENANT_B = 2;

const CLIENT_ID = "3MVG9abcdefghijklmno";
const CLIENT_SECRET = "super-secret-client-credential-value";
const ACCESS_TOKEN = "00D5g000004abcde!AQEAQK_fake_bearer_token";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db: Db = makeDb(pool);

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

let calls: RecordedCall[] = [];
const realFetch = globalThis.fetch;

function headersToObject(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  if (init instanceof Headers) {
    init.forEach((v, k) => { out[k.toLowerCase()] = v; });
  } else if (Array.isArray(init)) {
    for (const [k, v] of init) out[k.toLowerCase()] = String(v);
  } else {
    for (const [k, v] of Object.entries(init)) out[k.toLowerCase()] = String(v);
  }
  return out;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Install a stub that answers the token endpoint and the content endpoint
 * separately, so a test can make one succeed and the other fail.
 */
function stubFetch(handler: (call: RecordedCall) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body =
      init?.body == null
        ? ""
        : typeof init.body === "string"
          ? init.body
          : init.body instanceof URLSearchParams
            ? init.body.toString()
            : String(init.body);
    const call: RecordedCall = {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: headersToObject(init?.headers),
      body,
    };
    calls.push(call);
    return handler(call);
  }) as typeof globalThis.fetch;
}

const tokenCall = () => calls.find((c) => c.url.includes("/oauth2/token"));
const contentCalls = () => calls.filter((c) => c.url.includes("/services/apexrest"));

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

interface TenantEnv {
  tenantId: number;
  tdb: TenantDb;
  userId: number;
  documentId: number;
}

async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; }
    catch (e) { if (attempt >= 40) throw e; await new Promise((r) => setTimeout(r, 150)); }
  }
}

/** A tenant with an approved, S3-backed, CRM-publishable document. */
async function seedTenant(tenantId: number, slug: string): Promise<TenantEnv> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, 'active')",
    [tenantId, `Tenant ${slug}`, slug],
  );
  const tdb = getTenantDb(db, tenantId);

  const userId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', 'Publisher', 'active')",
    [`pub-${slug}@example.com`],
  )).lastInsertRowid);

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo Material', ?, ?, 24)",
    [`promo-${slug}`, slug.toUpperCase().slice(0, 4)],
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Standard MLR', ?, 1, 1)",
    [objectTypeId, `mlr-${slug}`],
  )).lastInsertRowid);
  // issues_approval_code = 1 — the app's definition of the final approved state.
  const approvedStage = Number((await tdb.run(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, issues_approval_code)
     VALUES (?, 'Approved', 'approved', 1, 1)`,
    [lifecycleId],
  )).lastInsertRowid);
  const brandId = Number((await tdb.run(
    "INSERT INTO brands (name, status) VALUES (?, 'active')",
    [`Brand ${slug}`],
  )).lastInsertRowid);
  const templateId = Number((await tdb.run(
    `INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default)
     VALUES (?, 'Default', 'APV/{YYYY}/{SEQ}', 1)`,
    [objectTypeId],
  )).lastInsertRowid);

  const documentId = Number((await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, content_type, created_at, approved_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'promotional', '2026-01-05 09:00:00',
             '2026-02-01 10:00:00', '2027-01-05')`,
    [objectTypeId, lifecycleId, `PROMO-${slug}-1`, `Leave-Behind ${slug}`,
     approvedStage, userId, brandId],
  )).lastInsertRowid);

  await tdb.run(
    `INSERT INTO approval_codes (document_id, template_id, code, issued_at)
     VALUES (?, ?, ?, '2026-02-01 10:00:00')`,
    [documentId, templateId, `APV/2026/${tenantId}001`],
  );

  // The CLM publish path builds a public S3 object URL, so the asset must be on
  // S3 and the tenant must have S3 settings. buildPublicS3ObjectUrl is pure
  // string construction — nothing here talks to AWS.
  await tdb.run(
    `INSERT INTO assets
       (document_id, file_name, mime_type, file_path, file_size, asset_version,
        storage_provider, is_locked, uploaded_by)
     VALUES (?, 'leave-behind.pdf', 'application/pdf', ?, 1024, 1, 's3', 0, ?)`,
    [documentId, `${tenantId}/${documentId}/original.pdf`, userId],
  );
  await db.run(
    `INSERT INTO tenant_s3_settings
       (tenant_id, bucket_name, region, access_key_id, secret_access_key_enc, path_prefix, enabled)
     VALUES (?, ?, 'ap-south-1', 'AKIAFAKE', ?, '', 1)`,
    [tenantId, `bucket-${slug}`, encryptS3Secret("fake-s3-secret")],
  );

  return { tenantId, tdb, userId, documentId };
}

/** Configure (or reconfigure) a tenant's CRM OAuth row. */
async function configureCrm(
  tenantId: number,
  opts: { tokenUrl: string; apiUrl?: string; enabled?: boolean },
): Promise<CrmOAuthRow> {
  const now = new Date().toISOString();
  const apiUrl = opts.apiUrl ?? "https://example-crm.my.salesforce.com/services/apexrest/presentations";
  await db.run(
    `INSERT INTO tenant_crm_oauth_settings
       (tenant_id, token_name, grant_type, access_token_url, client_id, client_secret_enc,
        scope, client_auth, api_url, enabled, created_at, updated_at)
     VALUES (?, 'Salesforce', 'client_credentials', ?, ?, ?, '', 'basic', ?, ?, ?, ?)
     ON CONFLICT (tenant_id) DO UPDATE SET
       access_token_url = EXCLUDED.access_token_url,
       api_url          = EXCLUDED.api_url,
       enabled          = EXCLUDED.enabled,
       updated_at       = EXCLUDED.updated_at`,
    [
      tenantId, opts.tokenUrl, CLIENT_ID, encryptCrmSecret(CLIENT_SECRET),
      apiUrl, opts.enabled === false ? 0 : 1, now, now,
    ],
  );
  return (await db.get<CrmOAuthRow>(
    "SELECT * FROM tenant_crm_oauth_settings WHERE tenant_id = ?",
    [tenantId],
  ))!;
}

interface LogRow {
  id: number;
  document_id: number;
  status: "success" | "failed";
  http_status: number | null;
  error: string | null;
  salesforce_id: string | null;
  request_json: string | null;
  response_body: string | null;
  initiated_by: number | null;
}

const readLog = (tdb: TenantDb) =>
  tdb.all<LogRow>("SELECT * FROM crm_distribution_log ORDER BY id ASC", []);

async function publish(
  env: TenantEnv,
  crm: CrmOAuthRow | null,
  options: {
    isTraining?: boolean;
    trainingType?: string | null;
    confirm?: boolean;
  } = {},
) {
  const doc = await loadDistributionDocument(env.tdb, env.documentId);
  assert.ok(doc, "fixture document did not load");
  return sendDocumentForDistribution({
    tenantId: env.tenantId,
    tdb: env.tdb,
    documentId: env.documentId,
    userId: env.userId,
    confirm: options.confirm ?? false,
    isTraining: options.isTraining,
    trainingType: options.trainingType,
    countries: ["IN"],
    languages: ["en"],
    document: doc,
    crm,
  });
}

// ---------------------------------------------------------------------------

describe("CRM content publishing — delivery and logging", () => {
  let envA: TenantEnv;
  let envB: TenantEnv;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb();
    envA = await seedTenant(TENANT_A, "hetero-crm");
    envB = await seedTenant(TENANT_B, "wock-crm");
  });

  after(async () => {
    globalThis.fetch = realFetch;
    await resetDb();
    await pool.end();
  });

  beforeEach(() => { calls = []; });
  afterEach(async () => {
    globalThis.fetch = realFetch;
    // Each case asserts on the whole log, so start every one from empty.
    await db.run("DELETE FROM crm_distribution_log", []);
  });

  // -------------------------------------------------------------------------
  // (3) Unconfigured tenant
  // -------------------------------------------------------------------------

  it("refuses cleanly when the tenant has no CRM configured", async () => {
    stubFetch(() => { throw new Error("must not reach the network"); });
    const result = await publish(envA, null);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error, "CRM_NOT_CONFIGURED");
    assert.equal(result.http, 400);
    // A named refusal, not an exception, and nothing was attempted.
    assert.deepEqual(calls, []);
  });

  it("refuses when CRM config exists but is disabled", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/disabled/oauth2/token",
      enabled: false,
    });
    stubFetch(() => { throw new Error("must not reach the network"); });

    const result = await publish(envA, crm);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error, "CRM_NOT_CONFIGURED");
    assert.deepEqual(calls, []);
  });

  it("writes no delivery-log row for a refusal that never left the building", async () => {
    stubFetch(() => { throw new Error("must not reach the network"); });
    await publish(envA, null);
    // The log records DELIVERY ATTEMPTS. A guard rejection is not an attempt,
    // and logging it would make "how often does publishing fail?" unanswerable.
    assert.deepEqual(await readLog(envA.tdb), []);
  });

  // -------------------------------------------------------------------------
  // (1) Token comes from crmOAuth, and is the one used
  // -------------------------------------------------------------------------

  it("fetches its bearer token through crmOAuth and uses it on the content POST", async () => {
    const tokenUrl = "https://login.example.com/happy/oauth2/token";
    const crm = await configureCrm(TENANT_A, { tokenUrl });

    stubFetch((call) => {
      if (call.url === tokenUrl) {
        return jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 });
      }
      return jsonResponse(200, { success: true, id: "a0B5g000001XyZaEAK" });
    });

    const result = await publish(envA, crm);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "success");

    // -- the token request itself --------------------------------------------
    const tok = tokenCall();
    assert.ok(tok, "no token request was made — the publish did not go through crmOAuth");
    assert.equal(tok.method, "POST");
    assert.equal(tok.url, tokenUrl, "token was requested from the wrong endpoint");
    assert.ok(tok.body.includes("grant_type=client_credentials"));
    // client_auth = 'basic', so the credentials belong in the header, and the
    // secret must have been DECRYPTED from the AES-GCM value in the database.
    const basic = tok.headers.authorization ?? "";
    assert.ok(basic.startsWith("Basic "), `expected Basic auth, got: ${basic}`);
    assert.equal(
      Buffer.from(basic.slice("Basic ".length), "base64").toString("utf8"),
      `${CLIENT_ID}:${CLIENT_SECRET}`,
      "the stored client secret was not decrypted correctly for the token request",
    );

    // -- the content POST -----------------------------------------------------
    const posts = contentCalls();
    assert.equal(posts.length, 1, "expected exactly one content POST");
    assert.equal(posts[0].url, crm.api_url, "published to the wrong endpoint");
    assert.equal(posts[0].method, "POST");
    // The whole point of requirement (1): the token that came back from the
    // OAuth call is the one on the content request.
    assert.equal(posts[0].headers.authorization, `Bearer ${ACCESS_TOKEN}`);
    assert.equal(posts[0].headers["content-type"], "application/json");
  });

  it("publishes the document's real title, approval code and expiry", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/payload/oauth2/token",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: true, id: "a0B5g000001Payload" }),
    );

    await publish(envA, crm);

    const body = JSON.parse(contentCalls()[0].body) as Record<string, unknown>;
    const flat = JSON.stringify(body);
    assert.ok(flat.includes("Leave-Behind hetero-crm"), "title not in the published payload");
    assert.ok(flat.includes("APV/2026/1001"), "approval code not in the published payload");
    assert.ok(flat.includes("2027-01-05"), "expiry not in the published payload");
    // The asset URL is a real https URL built from the tenant's S3 settings —
    // a generic "here is the file" contract, not a Salesforce blob upload.
    assert.ok(
      flat.includes("https://bucket-hetero-crm.s3.ap-south-1.amazonaws.com/"),
      `asset URL missing from payload: ${flat.slice(0, 400)}`,
    );
  });

  // -------------------------------------------------------------------------
  // (2) Success and failure are both logged
  // -------------------------------------------------------------------------

  it("logs a successful publish with its status, HTTP code and returned id", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/logsuccess/oauth2/token",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(201, { success: true, id: "a0B5g000001Logged" }),
    );

    const result = await publish(envA, crm);
    assert.equal(result.ok, true);

    const rows = await readLog(envA.tdb);
    assert.equal(rows.length, 1, "a successful publish must leave exactly one log row");
    assert.equal(rows[0].status, "success");
    assert.equal(rows[0].http_status, 201);
    assert.equal(rows[0].salesforce_id, "a0B5g000001Logged");
    assert.equal(rows[0].error, null);
    assert.equal(rows[0].document_id, envA.documentId);
    assert.equal(rows[0].initiated_by, envA.userId);
    assert.ok(rows[0].request_json, "the request payload was not recorded");
    assert.ok(rows[0].response_body?.includes("a0B5g000001Logged"));
  });

  it("logs a failed publish when the CRM returns an HTTP error", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/logfail/oauth2/token",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(500, { message: "Apex heap size exceeded" }),
    );

    const result = await publish(envA, crm);
    // A CRM-side failure is a RESULT, not an exception — the caller gets a
    // status it can show, and the row is what makes it auditable later.
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "failed");
    assert.equal(result.http_status, 500);

    const rows = await readLog(envA.tdb);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].http_status, 500);
    assert.equal(rows[0].error, "Apex heap size exceeded");
    assert.ok(rows[0].response_body?.includes("Apex heap size exceeded"));
  });

  it("logs a failure when the CRM returns 200 with success:false", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/softfail/oauth2/token",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: false, message: "Content record is locked" }),
    );

    const result = await publish(envA, crm);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    // A 200 that says "no" is still a failed delivery. Treating HTTP 200 as
    // success is the classic way a delivery log ends up lying.
    assert.equal(result.status, "failed");

    const rows = await readLog(envA.tdb);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].http_status, 200);
    assert.equal(rows[0].error, "Content record is locked");
  });

  it("logs a failure at the token step and never attempts the content POST", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/badtoken/oauth2/token",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(401, { error: "invalid_client", error_description: "client identifier invalid" })
        : jsonResponse(200, { success: true, id: "must-not-happen" }),
    );

    const result = await publish(envA, crm);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "failed");
    assert.equal(result.http_status, null);
    assert.match(result.error ?? "", /client identifier invalid/);

    // Nothing was published — publishing without a valid token would be an
    // unauthenticated POST of approved material.
    assert.deepEqual(contentCalls(), []);

    const rows = await readLog(envA.tdb);
    assert.equal(rows.length, 1, "a token failure is still a delivery attempt and must be logged");
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].http_status, null);
    assert.match(rows[0].error ?? "", /client identifier invalid/);
  });

  it("logs a failure when the network call itself throws", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/netfail/oauth2/token",
    });
    stubFetch((call) => {
      if (call.url.includes("/oauth2/token")) {
        return jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 });
      }
      const err = new Error("fetch failed") as Error & { code?: string };
      err.code = "ECONNRESET";
      throw err;
    });

    const result = await publish(envA, crm);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "failed");

    const rows = await readLog(envA.tdb);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "failed");
    // No HTTP response ever arrived, so there is no status to record — the
    // reason lives in `error` instead. Same contract as webhook_deliveries.
    assert.equal(rows[0].http_status, null);
    assert.ok(rows[0].error);
  });

  it("keeps one row per attempt, so a retry after a failure is visible", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/retry/oauth2/token",
    });
    let firstContentPost = true;
    stubFetch((call) => {
      if (call.url.includes("/oauth2/token")) {
        return jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 });
      }
      if (firstContentPost) {
        firstContentPost = false;
        return jsonResponse(503, { message: "Service unavailable" });
      }
      return jsonResponse(200, { success: true, id: "a0B5g000001Retried" });
    });

    await publish(envA, crm);
    await publish(envA, crm);

    const rows = await readLog(envA.tdb);
    // "We retried and the second one worked" is exactly what an admin
    // debugging a flaky endpoint needs to see — collapsing it to one row with a
    // flag would throw that away.
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].http_status, 503);
    assert.equal(rows[1].status, "success");
    assert.equal(rows[1].salesforce_id, "a0B5g000001Retried");
  });

  it("never writes the bearer token or client secret into the delivery log", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/secrets/oauth2/token",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: true, id: "a0B5g000001Secret" }),
    );

    await publish(envA, crm);

    const rows = await readLog(envA.tdb);
    const dumped = JSON.stringify(rows);
    // The log is readable by tenant admins in the Distribution UI. A credential
    // that leaks into it is a credential in a screenshot.
    assert.ok(!dumped.includes(ACCESS_TOKEN), "the bearer token leaked into crm_distribution_log");
    assert.ok(!dumped.includes(CLIENT_SECRET), "the client secret leaked into crm_distribution_log");
  });

  // -------------------------------------------------------------------------
  // (4) Tenant isolation
  // -------------------------------------------------------------------------

  it("keeps one tenant's delivery log out of another tenant's reach", async () => {
    const crmA = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/isoA/oauth2/token",
    });
    const crmB = await configureCrm(TENANT_B, {
      tokenUrl: "https://login.example.com/isoB/oauth2/token",
      apiUrl: "https://tenant-b.my.salesforce.com/services/apexrest/presentations",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: true, id: call.url.includes("tenant-b") ? "SF-B" : "SF-A" }),
    );

    await publish(envA, crmA);
    await publish(envB, crmB);

    const rowsA = await readLog(envA.tdb);
    const rowsB = await readLog(envB.tdb);

    assert.equal(rowsA.length, 1);
    assert.equal(rowsB.length, 1);
    assert.equal(rowsA[0].salesforce_id, "SF-A");
    assert.equal(rowsB[0].salesforce_id, "SF-B");
    // Each tenant sees only its own document ids in its own log.
    assert.equal(rowsA[0].document_id, envA.documentId);
    assert.equal(rowsB[0].document_id, envB.documentId);
    assert.notEqual(rowsA[0].id, rowsB[0].id);

    // And the raw table holds both — proving the separation above came from the
    // tenant wrapper, not from the rows simply not existing.
    const all = await db.all<{ n: string }>("SELECT COUNT(*) AS n FROM crm_distribution_log", []);
    assert.equal(Number(all[0].n), 2);
  });

  it("will not publish another tenant's document", async () => {
    const crmA = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/crossdoc/oauth2/token",
    });
    stubFetch(() => { throw new Error("must not reach the network"); });

    // Tenant A cannot even LOAD tenant B's document through its own TenantDb,
    // so the publish path never gets a document to send.
    const crossDoc = await loadDistributionDocument(envA.tdb, envB.documentId);
    assert.equal(crossDoc, null);
    assert.deepEqual(calls, []);
    void crmA;
  });

  it("reads back each tenant's own CRM endpoint, not a shared one", async () => {
    // Guards against a regression where the CRM row is looked up without the
    // tenant predicate — which would publish one tenant's material to another
    // tenant's Salesforce org.
    const a = await getTenantDb(db, TENANT_A).get<CrmOAuthRow>(
      "SELECT * FROM tenant_crm_oauth_settings", []);
    const b = await getTenantDb(db, TENANT_B).get<CrmOAuthRow>(
      "SELECT * FROM tenant_crm_oauth_settings", []);
    assert.ok(a && b);
    assert.equal(a.tenant_id, TENANT_A);
    assert.equal(b.tenant_id, TENANT_B);
    assert.notEqual(a.api_url, b.api_url);
  });

  // -------------------------------------------------------------------------
  // (5) Training vs Promotional persistence flow
  // -------------------------------------------------------------------------

  it("says so when a PDF could not be split into pages and goes out whole", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/unsplit/oauth2/token",
      apiUrl: "https://example.my.salesforce.com/services/apexrest/cms/v1/content",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: true, presentationId: "SF-WHOLE-01", slideId: "SL-01" }),
    );
    // The fixture's S3 is not reachable, so the file cannot be read to be cut into pages.
    const result = await publish(envA, crm, { confirm: true });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "success", "the send itself still works");
    assert.match(result.warning ?? "", /could not be split into pages.*one document, not one slide per page/);
    assert.equal(contentCalls().length, 1, "one push for the whole file");
  });

  it("persists training status and training type to document and log on successful send", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/train1/oauth2/token",
      apiUrl: "https://example.my.salesforce.com/services/apexrest/cms/v1/content",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: true, presentationId: "SF-TRAIN-01", slideId: "SL-01" }),
    );

    const result = await publish(envA, crm, {
      isTraining: true,
      trainingType: "Medical",
      confirm: true,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "success");

    // Check payload
    const contentPost = contentCalls().pop();
    assert.ok(contentPost);
    const body = JSON.parse(contentPost.body);
    assert.equal(body.isTraining, true);
    assert.equal(body.trainingType, "Medical");

    // Check documents table
    const docRow = await envA.tdb.get<{ is_training: number; training_type: string | null }>(
      "SELECT is_training, training_type FROM documents WHERE id = ?",
      [envA.documentId],
    );
    assert.ok(docRow);
    assert.equal(docRow.is_training, 1);
    assert.equal(docRow.training_type, "Medical");

    // Check crm_distribution_log
    const logRow = await envA.tdb.get<{ is_training: number; training_type: string | null }>(
      "SELECT is_training, training_type FROM crm_distribution_log WHERE document_id = ? ORDER BY id DESC LIMIT 1",
      [envA.documentId],
    );
    assert.ok(logRow);
    assert.equal(logRow.is_training, 1);
    assert.equal(logRow.training_type, "Medical");
  });

  it("switches to promotional and clears training type on successful promotional redistribution", async () => {
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/promo1/oauth2/token",
      apiUrl: "https://example.my.salesforce.com/services/apexrest/cms/v1/content",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: true, presentationId: "SF-PROMO-02", slideId: "SL-02" }),
    );

    const result = await publish(envA, crm, {
      isTraining: false,
      confirm: true,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "success");

    // Check payload
    const contentPost = contentCalls().pop();
    assert.ok(contentPost);
    const body = JSON.parse(contentPost.body);
    assert.equal(body.isTraining, false);
    assert.equal(body.trainingType, null);

    // Check documents table
    const docRow = await envA.tdb.get<{ is_training: number; training_type: string | null; content_type: string }>(
      "SELECT is_training, training_type, content_type FROM documents WHERE id = ?",
      [envA.documentId],
    );
    assert.ok(docRow);
    assert.equal(docRow.is_training, 0);
    assert.equal(docRow.training_type, null);
    assert.equal(docRow.content_type, "promotional");
  });

  it("does not alter persisted state when Salesforce request fails", async () => {
    // First, establish Training state
    await envA.tdb.run(
      "UPDATE documents SET is_training = 1, training_type = 'Compliance and Policy' WHERE id = ?",
      [envA.documentId],
    );

    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/fail1/oauth2/token",
      apiUrl: "https://example.my.salesforce.com/services/apexrest/cms/v1/content",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(500, { message: "Internal Salesforce Apex Exception" }),
    );

    // Attempt to switch to Promotional, but request fails
    const result = await publish(envA, crm, {
      isTraining: false,
      confirm: true,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "failed");

    // Documents table MUST retain the previous Training state
    const docRow = await envA.tdb.get<{ is_training: number; training_type: string | null }>(
      "SELECT is_training, training_type FROM documents WHERE id = ?",
      [envA.documentId],
    );
    assert.ok(docRow);
    assert.equal(docRow.is_training, 1);
    assert.equal(docRow.training_type, "Compliance and Policy");
  });

  it("preserves version-specific training configurations across versions", async () => {
    // Create version 1 and version 2 for document
    const v1Id = Number((await envA.tdb.run(
      `INSERT INTO document_versions (document_id, version_number, major_version, minor_version, data_json, created_by, is_training, training_type)
       VALUES (?, 1, 1, 0, '{}', ?, 1, 'Medical')`,
      [envA.documentId, envA.userId],
    )).lastInsertRowid);

    const v2Id = Number((await envA.tdb.run(
      `INSERT INTO document_versions (document_id, version_number, major_version, minor_version, data_json, created_by, is_training, training_type)
       VALUES (?, 2, 2, 0, '{}', ?, 0, NULL)`,
      [envA.documentId, envA.userId],
    )).lastInsertRowid);

    await envA.tdb.run(
      "UPDATE documents SET current_version_id = ? WHERE id = ?",
      [v2Id, envA.documentId],
    );

    // Also update asset to point to v2
    await envA.tdb.run(
      "UPDATE assets SET document_version_id = ? WHERE document_id = ?",
      [v2Id, envA.documentId],
    );

    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/ver1/oauth2/token",
      apiUrl: "https://example.my.salesforce.com/services/apexrest/cms/v1/content",
    });
    stubFetch((call) =>
      call.url.includes("/oauth2/token")
        ? jsonResponse(200, { access_token: ACCESS_TOKEN, expires_in: 3600 })
        : jsonResponse(200, { success: true, presentationId: "SF-VER-02", slideId: "SL-02" }),
    );

    // Distribute v2 as Training with "Company Communication"
    const result = await publish(envA, crm, {
      isTraining: true,
      trainingType: "Company Communication",
      confirm: true,
    });
    assert.equal(result.ok, true);

    // Check v1 is preserved untouched
    const v1 = await envA.tdb.get<{ is_training: number; training_type: string | null }>(
      "SELECT is_training, training_type FROM document_versions WHERE id = ?",
      [v1Id],
    );
    assert.ok(v1);
    assert.equal(v1.is_training, 1);
    assert.equal(v1.training_type, "Medical");

    // Check v2 is updated to new training type
    const v2 = await envA.tdb.get<{ is_training: number; training_type: string | null; distribution_content_type: string | null }>(
      "SELECT is_training, training_type, distribution_content_type FROM document_versions WHERE id = ?",
      [v2Id],
    );
    assert.ok(v2);
    assert.equal(v2.is_training, 1);
    assert.equal(v2.training_type, "Company Communication");
    assert.equal(v2.distribution_content_type, "training");
  });

  it("excludes Email templates and Approved Email review documents from CLM distribution", async () => {
    const { DISTRIBUTION_ELIGIBILITY_SQL } = await import("../src/services/distribution.js");
    const { previewDistributionUrl } = await import("../src/services/crmDistribution.js");
    const crm = await configureCrm(TENANT_A, {
      tokenUrl: "https://login.example.com/email-excl/oauth2/token",
      apiUrl: "https://example.my.salesforce.com/services/apexrest/cms/v1/content",
    });

    // 1. Document with Document Type 'email'
    const emailTax = await envA.tdb.get<{ id: number }>("SELECT id FROM content_taxonomy WHERE type_code = 'email' LIMIT 1");
    const emailDocTypeId = emailTax
      ? emailTax.id
      : Number((await envA.tdb.get<{ id: number }>(
          "INSERT INTO content_taxonomy (type_code, type_label, display_order) VALUES ('email', 'Email', 7) RETURNING id",
        ))!.id);
    await envA.tdb.run("UPDATE documents SET document_type_id = ? WHERE id = ?", [emailDocTypeId, envA.documentId]);

    const visibleEmailType = await envA.tdb.all<{ id: number }>(
      `SELECT d.id FROM documents d
         JOIN stages s ON s.id = d.current_stage_id
         LEFT JOIN document_states ds ON ds.id = s.document_state_id
        WHERE d.id = ? AND ${DISTRIBUTION_ELIGIBILITY_SQL}`,
      [envA.documentId],
    );
    assert.deepEqual(visibleEmailType, [], "Email-type documents are excluded from CLM list");

    const loadedEmailType = (await loadDistributionDocument(envA.tdb, envA.documentId))!;
    const sendRes1 = await sendDocumentForDistribution({
      tenantId: TENANT_A,
      tdb: envA.tdb,
      documentId: envA.documentId,
      userId: envA.userId,
      confirm: false,
      countries: ["IN"],
      languages: ["en"],
      document: loadedEmailType,
      crm,
    });
    assert.equal(sendRes1.ok, false);
    if (!sendRes1.ok) assert.equal(sendRes1.error, "EMAIL_TEMPLATE_USE_CRM_EMAIL");
    const prevRes1 = await previewDistributionUrl(TENANT_A, envA.tdb, envA.documentId);
    assert.equal(prevRes1.ok, false);
    if (!prevRes1.ok) assert.equal(prevRes1.error, "EMAIL_TEMPLATE_USE_CRM_EMAIL");

    // 2. Non-email Document Type that is linked as an Approved Email review document
    const nonEmailTax = Number((await envA.tdb.get<{ id: number }>(
      "INSERT INTO content_taxonomy (type_code, type_label, display_order) VALUES ('visual_aid_test', 'Visual Aid', 8) RETURNING id",
    ))!.id);
    await envA.tdb.run("UPDATE documents SET document_type_id = ? WHERE id = ?", [nonEmailTax, envA.documentId]);
    await envA.tdb.run(
      `INSERT INTO crm_email_template_lifecycle (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, document_id)
       VALUES ('tpl_clm_excl', 1, 'Sub', '<p>Hi</p>', 'approved', ?)`,
      [envA.documentId],
    );

    const visibleReviewDoc = await envA.tdb.all<{ id: number }>(
      `SELECT d.id FROM documents d
         JOIN stages s ON s.id = d.current_stage_id
         LEFT JOIN document_states ds ON ds.id = s.document_state_id
        WHERE d.id = ? AND ${DISTRIBUTION_ELIGIBILITY_SQL}`,
      [envA.documentId],
    );
    assert.deepEqual(visibleReviewDoc, [], "Approved Email review documents are excluded from CLM list");

    const loadedReviewDoc = (await loadDistributionDocument(envA.tdb, envA.documentId))!;
    const sendRes2 = await sendDocumentForDistribution({
      tenantId: TENANT_A,
      tdb: envA.tdb,
      documentId: envA.documentId,
      userId: envA.userId,
      confirm: false,
      countries: ["IN"],
      languages: ["en"],
      document: loadedReviewDoc,
      crm,
    });
    assert.equal(sendRes2.ok, false);
    if (!sendRes2.ok) assert.equal(sendRes2.error, "EMAIL_TEMPLATE_USE_CRM_EMAIL");
  });
});
