import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { requireCrmEmailAccess } from "../src/middleware/requireCrmEmailAccess.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import { PERM_CRM_EMAIL_APPROVE, hasCrmEmailApproverPermission } from "../src/services/crmEmailApprover.js";
import crmRouter from "../src/routes/admin/crm-email-templates.js";
import distributionRouter from "../src/routes/distribution.js";

// CRM Email Publisher (crm_email.approve): a permission an existing role can hold. A holder follows the
// workflow review of the submitted templates (template, preview, metadata, history), sets the validity
// of an approved one and publishes it to Salesforce. Approving happens only in the CRM Email workflow;
// designing, submitting, withdrawing and Distribution stay with tenant admins.
describe("CRM Email Publisher permission", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  let pending = 0;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    await enableCrmEmailFeature(tdb);

    const app = express();
    app.use(express.json());
    // Stand-in for a signed-in session: the user comes from a header.
    app.use(async (req, _res, next) => {
      const userId = Number(req.get("x-user"));
      const u = await tdb.get<{ password_changed_at: string | null }>("SELECT password_changed_at FROM users WHERE id = ?", [userId]);
      (req as any).tenantDb = tdb;
      (req as any).tenantId = TENANT_ID;
      (req as any).session = { userId, userType: "user", tenantId: TENANT_ID, passwordChangedAt: u?.password_changed_at ?? null };
      next();
    });
    app.use("/crm", requireCrmEmailAccess, crmRouter);
    app.use("/distribution", distributionRouter);
    app.get("/admin-only", requireTenantAdmin, (_req, res) => { res.json({ ok: true }); });
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await resetDb(pool);
    await pool.end();
  });

  const call = async (method: string, p: string, user: number, body: unknown = {}) => {
    const r = await fetch(`${base}${p}`, {
      method,
      headers: { "x-user": String(user), "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const reviewer = () => fx.users.medical; // holds the existing "Medical Reviewer" role
  const grant = () => tdb.run("INSERT INTO role_permissions (role_id, permission_key) VALUES (?, ?) ON CONFLICT DO NOTHING", [fx.roles.medical, PERM_CRM_EMAIL_APPROVE]);
  const revoke = () => tdb.run("DELETE FROM role_permissions WHERE role_id = ? AND permission_key = ?", [fx.roles.medical, PERM_CRM_EMAIL_APPROVE]);

  let seq = 0;
  async function pendingTemplate(submittedBy: number) {
    const ins = await tdb.run(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, submitted_by,
          cms_document_id, template_name, brand, language, content_type, product_sku_code, mlr_reference)
       VALUES (?, 1, 'Subject {{HCP Name}}', '<p>Body</p>', 'pending_approval', ?,
               ?, 'Alpha intro', 'Alpha', 'en', 'promotional', 'SKU-1', 'MLR-1')`,
      [`rep_followup_${++seq}`, submittedBy, `Alpha_E-2026-${String(seq).padStart(4, "0")}`],
    );
    return Number(ins.lastInsertRowid);
  }

  it("without the permission, a role holder is refused", async () => {
    assert.equal(await hasCrmEmailApproverPermission(tdb, reviewer()), false);
    assert.equal((await call("GET", "/crm", reviewer())).status, 403);
  });

  it("any existing role can hold it, and a tenant admin keeps full access", async () => {
    await grant();
    assert.equal(await hasCrmEmailApproverPermission(tdb, reviewer()), true);
    assert.equal(await hasCrmEmailApproverPermission(tdb, fx.users.outsider), false, "other roles are unaffected");
    assert.equal((await call("GET", "/crm", reviewer())).status, 200);
    assert.equal((await call("GET", "/crm", fx.users.admin)).status, 200);
    assert.equal((await call("GET", "/crm", fx.users.outsider)).status, 403);
  });

  it("an approver sees the submitted template, its preview payload and metadata", async () => {
    pending = await pendingTemplate(fx.users.author);
    const list = await call("GET", "/crm", reviewer());
    assert.ok(list.json.rows.some((r: any) => r.id === pending));
    const detail = await call("GET", `/crm/${pending}`, reviewer());
    assert.equal(detail.status, 200);
    assert.equal(detail.json.brand, "Alpha");
    assert.equal(detail.json.mlr_reference, "MLR-1");
    assert.equal((await call("GET", `/crm/${pending}/crm-payload`, reviewer())).status, 200);
  });

  it("a publisher cannot design, submit, correct, withdraw or reopen", async () => {
    const blocked: Array<[string, string]> = [
      ["GET", "/crm/library"],
      ["POST", "/crm/check-link"],
      ["GET", "/crm/distributed-documents"],
      ["POST", "/crm/templates"],
      ["GET", "/crm/templates/rep_followup"],
      ["PUT", "/crm/templates/rep_followup/draft"],
      ["DELETE", "/crm/templates/rep_followup"],
      ["POST", "/crm"],
      ["PATCH", `/crm/${pending}/crm`],
      ["POST", `/crm/${pending}/withdraw`],
      ["POST", `/crm/${pending}/reopen`],
    ];
    for (const [method, p] of blocked) {
      const r = await call(method, p, reviewer());
      assert.equal(r.status, 403, `${method} ${p}`);
      assert.equal(r.json.error, "crm_email_admin_required", `${method} ${p}`);
    }
    // The same calls are not refused for a tenant admin.
    assert.notEqual((await call("GET", "/crm/library", fx.users.admin)).status, 403);
  });

  it("approving is the workflow's alone: the old approve / reject / assign / review routes are gone", async () => {
    for (const [method, p] of [
      ["POST", `/crm/${pending}/approve`],
      ["POST", `/crm/${pending}/reject`],
      ["POST", `/crm/${pending}/send-back`],
      ["POST", `/crm/${pending}/review/approve`],
      ["PATCH", `/crm/${pending}/approver`],
      ["PATCH", `/crm/${pending}/reviewers/medical`],
      ["GET", "/crm/approvers"],
      ["GET", "/crm/reviewers"],
    ] as Array<[string, string]>) {
      // A publisher is stopped at the gate; a tenant admin finds no such route ("/approvers" reads as a bad template id).
      assert.equal((await call(method, p, reviewer())).status, 403, `${method} ${p} (publisher)`);
      assert.ok([400, 404].includes((await call(method, p, fx.users.admin)).status), `${method} ${p} (admin)`);
    }
  });

  it("a publisher sends: the checklist, the self-check, validity, publish and re-send are theirs", async () => {
    const check = await call("GET", `/crm/${pending}/publish-check`, reviewer());
    assert.notEqual(check.status, 403, "they can see what the checklist says");
    assert.equal((await call("GET", `/crm/${pending}/verify-payload`, reviewer())).status, 200, "and check what was sent");
    // Not refused by the role: each call reaches its step and answers by its own rules (here: not approved).
    for (const [method, p] of [
      ["PATCH", `/crm/${pending}/validity`],
      ["POST", `/crm/${pending}/publish`],
      ["POST", `/crm/${pending}/resync`],
    ] as Array<[string, string]>) {
      const r = await call(method, p, reviewer(), {});
      assert.notEqual(r.status, 403, `${method} ${p}: ${JSON.stringify(r.json)}`);
    }
  });

  it("the permission does not open Distribution or the rest of the admin console", async () => {
    assert.equal((await call("GET", "/distribution/crm", reviewer())).status, 403);
    assert.equal((await call("GET", "/admin-only", reviewer())).status, 403);
  });

  it("follows the platform admin's switch: Approved Email off closes CRM Email for an approver too", async () => {
    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_template_enabled = 0", []);
    assert.equal((await call("GET", "/crm", reviewer())).status, 404);
    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_template_enabled = 1", []);
    assert.equal((await call("GET", "/crm", reviewer())).status, 200);
  });

  it("revoking the permission closes it again", async () => {
    await revoke();
    assert.equal((await call("GET", "/crm", reviewer())).status, 403);
  });
});
