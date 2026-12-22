import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { createApiKey } from "../src/services/mcpKeys.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";

// Regression: /api/integrations/* is API-key authenticated. It was mounted after
// routers with a router-wide requireUser, so the REAL app answered every
// Salesforce call with {"error":"unauthenticated"} (a session 401). Router-level
// tests missed it; this one goes through the real app.
describe("real app: /api/integrations/crm is reachable with an API key (no session)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb = makeDb(pool);
  let server: Server;
  let base = "";

  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    const { default: app } = await import("../src/app.js");
    server = await new Promise<Server>((r) => {
      const sv = app.listen(0, "127.0.0.1", () => r(sv));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  it("answers with the API-key error, not the session error, and accepts a valid key", async () => {
    const noKey = await fetch(`${base}/api/integrations/crm/ping`);
    assert.equal(noKey.status, 401);
    assert.equal(((await noKey.json()) as { error: string }).error, "missing_or_invalid_api_key");

    const badKey = await fetch(`${base}/api/integrations/crm/ping`, { headers: { Authorization: "Bearer mcp_nope" } });
    assert.equal(((await badKey.json()) as { error: string }).error, "missing_or_invalid_api_key");

    const t = await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Mount Pharma', 'mount-pharma') RETURNING id");
    const u = await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'a@mount.com', 'x', 'A', 'active') RETURNING id",
      [t!.id],
    );
    await enableCrmEmailFeature(getTenantDb(rawDb, t!.id));
    const { rawKey } = await createApiKey(getTenantDb(rawDb, t!.id), { name: "sf", createdBy: u!.id, scopes: ["crm:send-email"] });
    const ok = await fetch(`${base}/api/integrations/crm/ping`, { headers: { Authorization: `Bearer ${rawKey}` } });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { ok: boolean }).ok, true);

    const log = await fetch(`${base}/api/integrations/crm/email-log`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rawKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "x" }),
    });
    assert.equal(log.status, 400, "reaches the handler (validation), not a session 401");
    assert.equal(((await log.json()) as { error: string }).error, "invalid_email_log");

    // The admin publish route keeps its own session auth.
    const pub = await fetch(`${base}/api/integrations/crm/email-templates/1/publish`, { method: "POST" });
    assert.equal(pub.status, 401);
  });
});
