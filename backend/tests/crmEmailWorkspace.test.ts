import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { createApiKey } from "../src/services/mcpKeys.js";
import { getCrmReadiness } from "../src/services/distribution.js";
import { crmFunctionsForTenant, isCrmEmailFeatureEnabled, isCrmOAuthReady, getCrmOAuthSettings, encryptCrmSecret } from "../src/services/crmOAuth.js";
import crmRouter from "../src/routes/admin/crm-email-templates.js";
import generalRouter from "../src/routes/admin/email-templates.js";

// The CRM Email workspace is separate from the general Email Templates, and the
// platform admin can switch the whole function (and distribution) off per tenant.
describe("CRM Email workspace: separate from email templates, switchable per tenant", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb = makeDb(pool);
  let tdb: TenantDb;
  let tenantId = 0;
  let userId = 0;
  let server: Server;
  let base = "";

  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    const t = await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Work Pharma', 'work-pharma') RETURNING id");
    tenantId = t!.id;
    const u = await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'a@work.com', 'x', 'A', 'active') RETURNING id",
      [tenantId],
    );
    userId = u!.id;
    tdb = getTenantDb(rawDb, tenantId);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).tenantDb = tdb;
      (req as any).tenantId = tenantId;
      (req as any).session = { userId };
      next();
    });
    app.use("/crm", crmRouter);
    app.use("/general", generalRouter);
    server = await new Promise<Server>((r) => {
      const sv = app.listen(0, "127.0.0.1", () => r(sv));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const setFlag = (col: "email_template_enabled" | "distribution_enabled", v: number) =>
    tdb.run(`UPDATE tenant_crm_oauth_settings SET ${col} = ?`, [v]);

  it("what the tenant is shown: nothing of CRM until the platform admin sets it up; a switched-off function disappears", async () => {
    assert.deepEqual(crmFunctionsForTenant(null), { distribution: false, email_template: false, rich_templates: true, html_import: false, inline_document_links: true });
    // A complete connection with its Enabled switch on; each function then follows its own switch.
    const conn = { access_token_url: "https://login.crm.test/token", client_id: "cid", client_secret_enc: "v1:x", api_url: "https://api.crm.test/x", enabled: 1 };
    const row = { ...conn, distribution_enabled: 1, email_template_enabled: 1 } as never;
    assert.deepEqual(crmFunctionsForTenant(row), { distribution: true, email_template: true, rich_templates: true, html_import: false, inline_document_links: true });
    assert.equal(crmFunctionsForTenant({ rich_templates_enabled: 0 } as never).rich_templates, false, "the platform admin can still turn it off");
    assert.deepEqual(crmFunctionsForTenant({ ...conn, distribution_enabled: 0, email_template_enabled: 1 } as never), { distribution: false, email_template: true, rich_templates: true, html_import: false, inline_document_links: true });
    assert.deepEqual(crmFunctionsForTenant({ ...conn, distribution_enabled: 1, email_template_enabled: 0 } as never), { distribution: true, email_template: false, rich_templates: true, html_import: false, inline_document_links: true });
    // The connection's Enabled switch off, or an incomplete connection: nothing, whatever the function switches say.
    assert.deepEqual(
      [crmFunctionsForTenant({ ...conn, enabled: 0, distribution_enabled: 1, email_template_enabled: 1 } as never).distribution,
       crmFunctionsForTenant({ ...conn, enabled: 0, distribution_enabled: 1, email_template_enabled: 1 } as never).email_template],
      [false, false],
    );
    assert.equal(crmFunctionsForTenant({ ...conn, client_id: "", distribution_enabled: 1, email_template_enabled: 1 } as never).email_template, false);
  });

  it("with no CRM connection the workspace does not exist: nothing is reachable", async () => {
    assert.equal(await isCrmEmailFeatureEnabled(tdb), false);
    assert.deepEqual((await call("GET", "/crm/feature")).json, { enabled: false });
    for (const [m, p] of [["GET", "/crm/library"], ["GET", "/crm/"], ["POST", "/crm/templates"], ["GET", "/crm/distributed-documents"]] as const) {
      const r = await call(m, p, m === "POST" ? {} : undefined);
      assert.equal(r.status, 404, p);
      assert.equal(r.json.error, "crm_email_disabled");
    }
  });

  it("the platform admin's switch turns the whole function on and off, independently of distribution", async () => {
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.example/token', 'cid', ?, 'https://api.example/content', 'https://api.example/email', 1)`,
      [encryptCrmSecret("secret")],
    );
    assert.equal((await call("GET", "/crm/feature")).json.enabled, true, "existing connections keep working (both functions default on)");
    const row = await getCrmOAuthSettings(tdb);
    assert.equal(isCrmOAuthReady(row, "email_template"), true);
    assert.equal((await getCrmReadiness(tdb)).ready, true);

    await setFlag("email_template_enabled", 0);
    assert.equal((await call("GET", "/crm/feature")).json.enabled, false);
    assert.equal((await call("GET", "/crm/library")).status, 404);
    const off = await getCrmOAuthSettings(tdb);
    assert.equal(isCrmOAuthReady(off, "email_template"), false);
    assert.equal(isCrmOAuthReady(off, "distribution"), true, "distribution is untouched");
    assert.equal((await getCrmReadiness(tdb)).ready, true);

    await setFlag("distribution_enabled", 0);
    assert.equal((await getCrmReadiness(tdb)).ready, false, "distribution off is honoured by the distribution screens");
    assert.equal(isCrmOAuthReady(await getCrmOAuthSettings(tdb), "distribution"), false);
    await setFlag("distribution_enabled", 1);
    await setFlag("email_template_enabled", 1);
  });

  it("CRM templates are created, kept apart from the general list, and cannot be sent by the CMS", async () => {
    const created = await call("POST", "/crm/templates", {
      label: "Product Follow-up",
      subject: "Following up on {{product_name}}",
      bodyHtml: "<p>Dear Dr. {{HCP Name}},</p><p>{{attachments}}</p>",
    });
    assert.equal(created.status, 201);
    const key: string = created.json.eventType;
    assert.match(key, /^crm_product_follow_up$/);
    assert.equal((await call("POST", "/crm/templates", { label: "Product Follow-up", subject: "s", bodyHtml: "<p>b</p>" })).json.eventType, "crm_product_follow_up_2", "a second one with the same name gets its own key");
    assert.equal((await call("POST", "/crm/templates", { label: "", subject: "s", bodyHtml: "b" })).status, 400);

    // A normal custom template is still listed with the general ones.
    await tdb.run(
      `INSERT INTO email_templates (event_type, enabled, subject_template, body_html_template, is_custom, label)
       VALUES ('plain_custom', 1, 's', '<p>b</p>', 1, 'Plain custom')`,
    );
    const general = await call("GET", "/general/");
    const keys = (general.json.templates as Array<{ eventType: string }>).map((t) => t.eventType);
    assert.ok(keys.includes("plain_custom"));
    assert.ok(!keys.includes(key), "CRM templates are not in the Email Templates list");

    const lib = await call("GET", "/crm/library");
    const mine = (lib.json.templates as any[]).map((t) => t.eventType);
    assert.ok(mine.includes(key) && !mine.includes("plain_custom"));
    assert.equal((lib.json.templates as any[]).find((t) => t.eventType === key).lifecycle, null, "never submitted = draft");

    // The CMS never sends these.
    const send = await call("POST", `/general/${key}/send`, { recipientUserIds: [userId], tokenValues: {} });
    assert.equal(send.status, 400);
    assert.equal(send.json.error, "crm_template_not_sendable");

    // Draft details are saved and read back; they are not part of any approval until submitted.
    const draft = { sourceDocumentId: 7, templateName: "Follow-up", allowedContentCmsDocumentIds: ["D-1"], fields: [{ key: "hcp_name", type: "text", label: "Doctor" }] };
    assert.equal((await call("PUT", `/crm/templates/${key}/draft`, draft)).status, 200);
    const got = await call("GET", `/crm/templates/${key}`);
    assert.equal(got.json.draft.sourceDocumentId, 7);
    assert.deepEqual(got.json.draft.allowedContent, ["D-1"]);
    assert.equal(got.json.draft.fields.length, 1);
    assert.equal((await call("GET", "/crm/templates/plain_custom")).status, 404, "a non-CRM template is not part of this workspace");
    assert.equal((await call("PUT", "/crm/templates/plain_custom/draft", draft)).status, 404);

    // Drafts can be deleted; submitted templates keep their history.
    assert.equal((await call("DELETE", "/crm/templates/crm_product_follow_up_2")).status, 200);
    await tdb.run(
      `INSERT INTO crm_email_template_lifecycle (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status)
       VALUES (?, 1, 's', 'b', 'pending_approval')`,
      [key],
    );
    const kept = await call("DELETE", `/crm/templates/${key}`);
    assert.equal(kept.status, 409);
    assert.equal(kept.json.error, "has_history");
    const lib2 = await call("GET", "/crm/library");
    assert.equal((lib2.json.templates as any[]).find((t) => t.eventType === key).lifecycle.status, "pending_approval");
  });

  it("Salesforce / iPad calls are refused while the function is off", async () => {
    const { default: app } = await import("../src/app.js");
    const srv = await new Promise<Server>((r) => {
      const sv = app.listen(0, "127.0.0.1", () => r(sv));
    });
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const { rawKey } = await createApiKey(tdb, { name: "sf", createdBy: userId, scopes: ["crm:send-email"] });
      const ping = () => fetch(`${url}/api/integrations/crm/ping`, { headers: { Authorization: `Bearer ${rawKey}` } });
      assert.equal((await ping()).status, 200);
      await setFlag("email_template_enabled", 0);
      const off = await ping();
      assert.equal(off.status, 403);
      assert.equal(((await off.json()) as { error: string }).error, "crm_email_disabled");
      const log = await fetch(`${url}/api/integrations/crm/email-log`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rawKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: "x" }),
      });
      assert.equal(log.status, 403);
      await setFlag("email_template_enabled", 1);
      assert.equal((await ping()).status, 200);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
