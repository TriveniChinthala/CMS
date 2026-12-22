import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  deriveConnectionStatus,
  getCrmEmailConnectionState,
  getCrmEmailConnectionOverview,
  listCrmConnectionEvents,
  listCrmSendKeys,
  isCrmEmailConnectionEnabled,
  recordCrmConnectionEvent,
  setCrmEmailConnectionEnabled,
  CONNECTED_WINDOW_MS,
  DEGRADED_AFTER,
} from "../src/services/crmEmailConnection.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";
import { createApiKey, revokeApiKey } from "../src/services/mcpKeys.js";

const row = (o: Partial<Parameters<typeof deriveConnectionStatus>[0] & object> = {}) => ({
  enabled: 1,
  last_seen_at: "2026-01-01 10:00:00",
  last_success_at: "2026-01-01 10:00:00",
  consecutive_failures: 0,
  ...o,
});
const at = (s: string) => Date.parse(s.replace(" ", "T") + "Z");

describe("CRM email connection: derived status", () => {
  it("covers every state", () => {
    const now = at("2026-01-01 12:00:00");
    assert.equal(deriveConnectionStatus(null, now), "never_connected");
    assert.equal(deriveConnectionStatus(row({ last_seen_at: null, last_success_at: null }), now), "never_connected");
    assert.equal(deriveConnectionStatus(row(), now), "connected");
    assert.equal(deriveConnectionStatus(row(), at("2026-01-01 10:00:00") + CONNECTED_WINDOW_MS + 1000), "idle");
    assert.equal(deriveConnectionStatus(row({ consecutive_failures: DEGRADED_AFTER }), now), "degraded");
    assert.equal(deriveConnectionStatus(row({ consecutive_failures: DEGRADED_AFTER - 1 }), now), "connected");
    assert.equal(deriveConnectionStatus(row({ enabled: 0, consecutive_failures: 9 }), now), "disabled");
    // Seen but never succeeded (e.g. only wrong requests) is idle, not connected.
    assert.equal(deriveConnectionStatus(row({ last_success_at: null }), now), "idle");
  });
});

describe("CRM email connection: recording, switch and routes", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;

  before(async () => {
    await ensurePgMigrations(pool);
  });
  after(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAllTenants(pool);
    const t = await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Conn Pharma', 'conn-pharma') RETURNING id");
    tenantId = t!.id;
    tdb = getTenantDb(rawDb, tenantId);
    const u = await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'a@conn.com', 'x', 'A', 'active') RETURNING id",
      [tenantId],
    );
    userId = u!.id;
  });

  const ev = (outcome: Parameters<typeof recordCrmConnectionEvent>[2]["outcome"], over: object = {}) =>
    recordCrmConnectionEvent(tdb, tenantId, { kind: "send", outcome, keyId: 7, ip: "203.0.113.9", ...over });

  it("a tenant with no row is enabled and never_connected", async () => {
    assert.equal(await isCrmEmailConnectionEnabled(tdb, tenantId), true);
    const s = await getCrmEmailConnectionState(tdb, tenantId);
    assert.equal(s.status, "never_connected");
    assert.equal(s.enabled, true);
    assert.deepEqual(s.totals, { requests: 0, sent: 0, failed: 0 });
  });

  it("records pings and sends; only OUR failures degrade the connection; success resets", async () => {
    await ev("success", { kind: "ping" });
    let s = await getCrmEmailConnectionState(tdb, tenantId);
    assert.equal(s.status, "connected");
    assert.ok(s.lastPingAt && s.lastSeenAt && s.lastSuccessAt);
    assert.equal(s.lastIp, "203.0.113.9");
    assert.equal(s.lastKeyId, 7);
    assert.equal(s.totals.sent, 0, "a ping is not a send");

    await ev("success");
    await ev("client_error", { code: "send_missing_tokens", message: "Missing hcp_name" });
    s = await getCrmEmailConnectionState(tdb, tenantId);
    assert.deepEqual(s.totals, { requests: 3, sent: 1, failed: 1 });
    assert.equal(s.consecutiveFailures, 0, "a wrong request is not a connection failure");
    assert.equal(s.status, "connected");
    assert.equal(s.lastError?.code, "send_missing_tokens");

    for (let i = 0; i < DEGRADED_AFTER; i++) await ev("server_error", { code: "send_email_failed", message: "smtp down" });
    s = await getCrmEmailConnectionState(tdb, tenantId);
    assert.equal(s.status, "degraded");
    assert.equal(s.consecutiveFailures, DEGRADED_AFTER);

    await ev("success");
    s = await getCrmEmailConnectionState(tdb, tenantId);
    assert.equal(s.status, "connected");
    assert.equal(s.consecutiveFailures, 0);
  });

  it("platform overview lists send keys only (active and revoked), never the legacy '*' or mcp keys", async () => {
    // Regression: this query once used the alias `at`, which the tenant-isolation SQL parser rejects (HTTP 500).
    const { row: sf } = await createApiKey(tdb, { name: "sf", createdBy: null, scopes: ["crm:send-email"] });
    const { row: old } = await createApiKey(tdb, { name: "old-sf", createdBy: null, scopes: ["crm:send-email"] });
    await createApiKey(tdb, { name: "mcp", createdBy: userId, scopes: ["mcp"] });
    await createApiKey(tdb, { name: "legacy", createdBy: userId });
    await revokeApiKey(tdb, old.id);
    const o = await getCrmEmailConnectionOverview(tdb, tenantId);
    assert.equal(o.status, "never_connected");
    assert.deepEqual(o.publishing, { publishedTemplates: 0, lastPublishedAt: null });
    assert.deepEqual(o.sendKeys.map((k) => k.name), ["old-sf", "sf"], "newest first; '*' and mcp keys are not send keys");
    assert.equal(o.sendKeys.find((k) => k.id === sf.id)?.revokedAt, null);
    assert.ok(o.sendKeys.find((k) => k.id === old.id)?.revokedAt, "revoked keys stay visible as history");
    assert.ok(o.sendKeys.every((k) => k.keyPrefix && k.createdAt && !("keyHash" in k)));
    assert.equal((await listCrmSendKeys(tdb, tenantId)).length, 2);
  });

  it("connection history: every call is logged, newest first, filterable and paginated", async () => {
    await ev("success", { kind: "ping" });
    await ev("success", { requestId: "req-1" });
    await ev("client_error", { code: "send_missing_tokens", message: "Missing hcp_name", requestId: "req-2" });
    await ev("server_error", { code: "send_email_failed", message: "no_email_transport_configured", requestId: "req-3" });
    await ev("refused", { code: "crm_connection_disabled" });
    const all = await listCrmConnectionEvents(tdb, tenantId, {});
    assert.equal(all.total, 5);
    assert.equal(all.rows[0].outcome, "refused", "newest first");
    assert.equal(all.rows[2].requestId, "req-2");
    assert.equal(all.rows[0].ip, "203.0.113.9");
    assert.equal((await listCrmConnectionEvents(tdb, tenantId, { outcome: "errors" })).total, 3);
    assert.equal((await listCrmConnectionEvents(tdb, tenantId, { outcome: "success" })).total, 2);
    assert.equal((await listCrmConnectionEvents(tdb, tenantId, { kind: "ping" })).total, 1);
    const page = await listCrmConnectionEvents(tdb, tenantId, { limit: 2, offset: 2 });
    assert.equal(page.rows.length, 2);
    assert.equal(page.total, 5);
    assert.equal((await listCrmConnectionEvents(tdb, tenantId, { limit: 9999 })).rows.length, 5, "limit is capped, not an error");
  });

  it("the switch disables and re-enables, keeping the history", async () => {
    await ev("success");
    const off = await setCrmEmailConnectionEnabled(tdb, tenantId, { enabled: false, actorId: userId, reason: "Investigating abuse" });
    assert.equal(off.enabled, false);
    assert.equal(off.status, "disabled");
    assert.equal(off.disabledReason, "Investigating abuse");
    assert.equal(await isCrmEmailConnectionEnabled(tdb, tenantId), false);
    assert.equal(off.totals.requests, 1, "history is kept");
    const on = await setCrmEmailConnectionEnabled(tdb, tenantId, { enabled: true, actorId: userId });
    assert.equal(on.enabled, true);
    assert.equal(on.disabledReason, null);
    assert.equal(on.status, "connected");
  });

  it("GET /crm/ping and POST /crm/email-log record state and obey the switch", async () => {
    const { default: express } = await import("express");
    const { default: integrationsRouter } = await import("../src/routes/integrations.js");
    await enableCrmEmailFeature(tdb);
    const { rawKey } = await createApiKey(tdb, { name: "sf", createdBy: userId, scopes: ["crm:send-email"] });
    const { rawKey: mcpOnly } = await createApiKey(tdb, { name: "mcp", createdBy: userId, scopes: ["mcp"] });
    const app = express();
    app.use(express.json());
    app.use("/integrations", integrationsRouter);
    const server = await new Promise<import("node:http").Server>((r) => { const sv = app.listen(0, () => r(sv)); });
    const port = (server.address() as { port: number }).port;
    const call = async (method: string, path: string, key: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/integrations${path}`, {
        method,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    try {
      assert.equal((await call("GET", "/crm/ping", mcpOnly)).status, 401, "wrong scope");
      const { rawKey: legacyKey } = await createApiKey(tdb, { name: "legacy", createdBy: userId });
      assert.equal((await call("GET", "/crm/ping", legacyKey)).status, 401, "a '*' key is not a send key");
      assert.equal((await getCrmEmailConnectionState(tdb, tenantId)).status, "never_connected", "unauthenticated calls are not recorded");

      const ping = await call("GET", "/crm/ping", rawKey);
      assert.equal(ping.status, 200);
      assert.equal(ping.json.ok, true);
      let s = await getCrmEmailConnectionState(tdb, tenantId);
      assert.equal(s.status, "connected");
      assert.ok(s.lastPingAt);

      // A request that fails validation is recorded as a client error, not a failure streak.
      const bad = await call("POST", "/crm/email-log", rawKey, { cmsDocumentId: "A_E-1" });
      assert.equal(bad.status, 400);
      s = await getCrmEmailConnectionState(tdb, tenantId);
      assert.equal(s.lastError?.code, "invalid_email_log");
      assert.equal(s.consecutiveFailures, 0);

      // Super admin switches the tenant off: send and ping are refused, state says disabled.
      await setCrmEmailConnectionEnabled(tdb, tenantId, { enabled: false, actorId: userId });
      const send = await call("POST", "/crm/email-log", rawKey, { requestId: "r1", cmsDocumentId: "A_E-1", status: "sent" });
      assert.equal(send.status, 403);
      assert.equal(send.json.error, "crm_connection_disabled");
      assert.equal((await call("GET", "/crm/ping", rawKey)).status, 403);
      s = await getCrmEmailConnectionState(tdb, tenantId);
      assert.equal(s.status, "disabled");
      assert.equal(s.lastError?.code, "crm_connection_disabled");

      await setCrmEmailConnectionEnabled(tdb, tenantId, { enabled: true, actorId: userId });
      assert.equal((await call("GET", "/crm/ping", rawKey)).status, 200);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
