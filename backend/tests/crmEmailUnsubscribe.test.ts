import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import {
  consentOptOutEndpoint,
  createUnsubscribeKey,
  retryPendingUnsubscribes,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  type UnsubscribeRow,
} from "../src/services/crmEmailUnsubscribe.js";
import { resetUnsubscribeLimits } from "../src/routes/publicUnsubscribe.js";

// Migration 183: the doctor's unsubscribe page, the signed link Salesforce makes, and delivery of the opt-out to the
// CRM with retries.

const SENT = "a0Bfj00000ABCDEFGH";
const PRODUCT = "a07fj00000PRODUCT1";
const EMAIL_TEMPLATE_URL = "https://sf.example.test/services/apexrest/cms/v1/email-template";
const CONSENT_URL = "https://sf.example.test/services/apexrest/cms/v1/consent-optout";

describe("Approved Email unsubscribe (migration 183)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let adminId: number;
  let keyId: string;
  let secret: string;
  let server: Server;
  let base: string;
  const realFetch = globalThis.fetch;
  // Salesforce, mocked; requests to the test server itself go through.
  let sfCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let sfDown = false;

  before(async () => {
    await ensurePgMigrations(pool);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      if (sfDown) throw new TypeError("fetch failed");
      if (url.includes("/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === CONSENT_URL) {
        sfCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ success: true, consentId: "a0Cfj00000CONSENT1" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const { default: app } = await import("../src/app.js");
    server = await new Promise<Server>((r) => { const sv = app.listen(0, "127.0.0.1", () => r(sv)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    globalThis.fetch = realFetch;
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    resetUnsubscribeLimits();
    sfCalls = [];
    sfDown = false;
    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Unsub Pharma', 'unsub-pharma') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    adminId = (await tdb.get<{ id: number }>(
      "INSERT INTO users (email, password_hash, name, status) VALUES ('admin@unsub.test', 'x', 'Admin', 'active') RETURNING id",
    ))!.id;
    const role = (await tdb.get<{ id: number }>("INSERT INTO roles (name, slug) VALUES ('Tenant Admin', 'tenant-admin') RETURNING id"))!.id;
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [adminId, role]);
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (token_name, grant_type, access_token_url, client_id, client_secret_enc, client_auth, api_url, email_api_url, enabled, email_template_enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://sf.example.test/services/oauth2/token', 'cid', ?, 'body',
               'https://sf.example.test/services/apexrest/clm', ?, 1, 1)`,
      [encryptCrmSecret("csecret"), EMAIL_TEMPLATE_URL],
    );
    ({ keyId, secret } = await createUnsubscribeKey(tdb));
  });

  const token = (over: Partial<{ s: string; p: string | null; pn: string | null; x: number; k: string }> = {}, key = secret) =>
    signUnsubscribeToken({ v: 1, k: over.k ?? keyId, s: over.s ?? SENT, p: over.p === undefined ? PRODUCT : over.p,
      pn: over.pn === undefined ? "Glaritus" : over.pn, x: over.x ?? Math.floor(Date.now() / 1000) + 3600 }, key);
  const rows = () => tdb.all<UnsubscribeRow>("SELECT * FROM crm_email_unsubscribes ORDER BY id");
  const page = (t: string) => fetch(`${base}/api/public/unsubscribe/${t}`);
  const choose = (t: string, body: string) =>
    fetch(`${base}/api/public/unsubscribe/${t}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });

  it("verifies only genuine, unexpired tokens of a known key", async () => {
    const ok = await verifyUnsubscribeToken(token());
    assert.equal(ok?.tenantId, tenantId);
    assert.equal(ok?.payload.s, SENT);
    assert.equal(await verifyUnsubscribeToken(token({}, Buffer.from("x".repeat(32)).toString("base64"))), null, "wrong key");
    assert.equal(await verifyUnsubscribeToken(token({ x: Math.floor(Date.now() / 1000) - 10 })), null, "expired");
    assert.equal(await verifyUnsubscribeToken(token({ k: "uk_unknown" })), null, "unknown key");
    const t = token();
    assert.equal(await verifyUnsubscribeToken(t.slice(0, -2) + (t.endsWith("AA") ? "BB" : "AA")), null, "tampered signature");
    assert.equal(await verifyUnsubscribeToken("not-a-token"), null);
  });

  it("GET shows the choice and never unsubscribes", async () => {
    const res = await page(token());
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Stop emails about Glaritus/);
    assert.match(html, /Stop all promotional emails/);
    assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
    assert.match(res.headers.get("content-security-policy") ?? "", /form-action 'self'/);
    assert.equal((await rows()).length, 0, "opening the link changes nothing");
    assert.equal((await page("garbage.token")).status, 404);
  });

  it("the product choice is recorded once and delivered to Salesforce", async () => {
    const res = await choose(token(), "scope=product");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /no longer receive emails about <strong>Glaritus<\/strong>/);
    await choose(token(), "scope=product"); // a second click
    const [r] = await rows();
    assert.equal((await rows()).length, 1);
    assert.equal(r.scope, "product");
    assert.equal(r.crm_product_id, PRODUCT);
    assert.equal(r.crm_status, "pushed");
    assert.equal(r.crm_consent_id, "a0Cfj00000CONSENT1");
    assert.equal(sfCalls.length, 1);
    assert.deepEqual(
      { s: sfCalls[0].body.sentEmailId, scope: sfCalls[0].body.scope, p: sfCalls[0].body.productId, id: sfCalls[0].body.requestId },
      { s: SENT, scope: "product", p: PRODUCT, id: r.request_id },
    );
  });

  it("all promotional email, and a product choice without a product becomes all", async () => {
    await choose(token(), "scope=all");
    await choose(token({ s: "a0Bfj00000OTHERSNT", p: null, pn: null }), "scope=product");
    assert.deepEqual((await rows()).map((r) => r.scope), ["all", "all"]);
  });

  it("RFC 8058 one-click POST unsubscribes from the product", async () => {
    const res = await choose(token(), "List-Unsubscribe=One-Click");
    assert.equal(res.status, 200);
    const [r] = await rows();
    assert.equal(r.channel, "one_click");
    assert.equal(r.scope, "product");
  });

  it("an opt-out Salesforce cannot take stays pending, is retried, and alerts admins when overdue", async () => {
    sfDown = true;
    const res = await choose(token(), "scope=all");
    assert.equal(res.status, 200, "the doctor's confirmation never waits on Salesforce");
    let [r] = await rows();
    assert.equal(r.crm_status, "pending");
    assert.ok(r.last_error);

    const thirtyHoursAgo = new Date(Date.now() - 30 * 3_600_000).toISOString().replace("T", " ").slice(0, 19);
    await tdb.run("UPDATE crm_email_unsubscribes SET unsubscribed_at = ?", [thirtyHoursAgo]);
    let run = await retryPendingUnsubscribes(rawDb);
    assert.deepEqual(run, { pushed: 0, pending: 1, alerted: 1 });
    const notes = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM in_app_notifications WHERE user_id = ?", [adminId]);
    assert.equal(Number(notes!.n), 1, "the tenant admin is told");
    run = await retryPendingUnsubscribes(rawDb);
    assert.equal(run.alerted, 0, "alerted once");

    sfDown = false;
    run = await retryPendingUnsubscribes(rawDb);
    assert.equal(run.pushed, 1);
    [r] = await rows();
    assert.equal(r.crm_status, "pushed");
  });

  it("the CRM endpoint comes from the endpoint map, else next to the email-template receiver", async () => {
    assert.equal(consentOptOutEndpoint({ endpoints_json: null, email_api_url: EMAIL_TEMPLATE_URL, api_url: "" } as never), CONSENT_URL);
    assert.equal(
      consentOptOutEndpoint({ endpoints_json: JSON.stringify({ consent_optout: "https://x.test/optout" }), email_api_url: EMAIL_TEMPLATE_URL, api_url: "" } as never),
      "https://x.test/optout",
    );
    assert.equal(consentOptOutEndpoint({ endpoints_json: null, email_api_url: "https://other.test/hook", api_url: "" } as never), "");
  });

  it("rotating the key invalidates old links", async () => {
    const old = token();
    await createUnsubscribeKey(tdb);
    assert.equal(await verifyUnsubscribeToken(old), null);
  });
});
