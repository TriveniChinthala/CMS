import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import {
  ALERT_AFTER_HOURS,
  GIVE_UP_AFTER_DAYS,
  cascadeLinkedDocumentRecall,
  enqueueCrmStatus,
  processCrmStatusOutbox,
  reconcileCrmStatus,
  sweepLinkedDocuments,
  type OutboxRow,
} from "../src/services/crmEmailStatusSync.js";
import { withdrawCrmTemplate, assertTemplateDocumentsEligible, type CrmEmailTemplateLifecycle } from "../src/services/crmEmailTemplates.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";

// Sprint 2, P0-3 and P0-4: the CRM always hears Withdrawn / Expired (outbox, retries, reconciliation), and a template
// stops being sendable the moment a linked document is recalled or replaced by a newer version.

describe("Approved Email: CRM status outbox and linked documents (migration 184)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let adminId: number;
  let submitterId: number;
  const realFetch = globalThis.fetch;
  let sfCalls: Array<{ approvalStatus: string; cmsDocumentId: string }> = [];
  let sfDown = false;

  before(async () => {
    await ensurePgMigrations(pool);
  });
  after(async () => {
    globalThis.fetch = realFetch;
    await pool.end();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    sfCalls = [];
    sfDown = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (sfDown) throw new TypeError("fetch failed");
      if (url.includes("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { approvalStatus: string; cmsDocumentId: string };
      sfCalls.push({ approvalStatus: body.approvalStatus, cmsDocumentId: body.cmsDocumentId });
      return new Response(JSON.stringify({ success: true, id: "a0Xfj00000TEMPLATE" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Sync Pharma', 'sync-pharma') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    const user = async (email: string) => Number((await tdb.get<{ id: number }>(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active') RETURNING id", [email, email],
    ))!.id);
    adminId = await user("admin@sync.test");
    submitterId = await user("author@sync.test");
    const role = (await tdb.get<{ id: number }>("INSERT INTO roles (name, slug) VALUES ('Tenant Admin', 'tenant-admin') RETURNING id"))!.id;
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [adminId, role]);
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.salesforce.mock/oauth/token', 'cid', ?,
               'https://api.salesforce.mock/services/apexrest/templates', 'https://api.salesforce.mock/services/apexrest/templates', 1)`,
      [await encryptCrmSecret("secret")],
    );
  });

  /** A template version in a given state, linking the given documents. */
  async function template(status: string, opts: { links?: string[]; crmTemplateId?: string | null; versions?: Record<string, number> } = {}): Promise<CrmEmailTemplateLifecycle> {
    const row = await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, submitted_by, cms_document_id, template_name,
          allowed_content_ids, crm_template_id, approved_document_versions)
       VALUES ('rep_followup', 1, 'Hello', '<p>Hi</p>', ?, ?, 'Sync_E-0001', 'Follow-up', ?, ?, ?) RETURNING id`,
      [status, submitterId, JSON.stringify(opts.links ?? []), opts.crmTemplateId ?? null, opts.versions ? JSON.stringify(opts.versions) : null],
    );
    return (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [row!.id]))!;
  }
  const outbox = () => tdb.all<OutboxRow>("SELECT * FROM crm_email_status_outbox ORDER BY id");
  const statusOf = async (id: number) => (await tdb.get<{ crm_status: string }>("SELECT crm_status FROM crm_email_template_lifecycle WHERE id = ?", [id]))!.crm_status;
  const notes = async (userId: number) => Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM in_app_notifications WHERE user_id = ?", [userId]))!.n);
  async function newVersion(documentId: number): Promise<number> {
    const v = Number((await tdb.get<{ id: number }>(
      "INSERT INTO document_versions (document_id, version_number, data_json, created_by) VALUES (?, 2, '{}', ?) RETURNING id",
      [documentId, submitterId],
    ))!.id);
    await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [v, documentId]);
    return v;
  }

  // ------------------------------------------------------------------ outbox (P0-4)

  it("a queued status is delivered to Salesforce once, and recorded", async () => {
    const lc = await template("expired", { crmTemplateId: "a0X1" });
    await enqueueCrmStatus(tdb, lc.id, "Expired", "validity ended");
    await enqueueCrmStatus(tdb, lc.id, "Expired", "again"); // idempotent
    assert.deepEqual(await processCrmStatusOutbox(rawDb), { delivered: 1, pending: 0, failed: 0 });
    assert.deepEqual(sfCalls, [{ approvalStatus: "Expired", cmsDocumentId: "Sync_E-0001" }]);
    const [row] = await outbox();
    assert.equal(row.state, "delivered");
    assert.ok(row.delivered_at);
    assert.deepEqual(await processCrmStatusOutbox(rawDb), { delivered: 0, pending: 0, failed: 0 }, "nothing left to send");
  });

  it("Salesforce down: retried with back-off, admins alerted once overdue, given up (and alerted) after the window", async () => {
    const lc = await template("withdrawn", { crmTemplateId: "a0X1" });
    await enqueueCrmStatus(tdb, lc.id, "Withdrawn", null);
    sfDown = true;
    const t0 = Date.now();
    assert.deepEqual(await processCrmStatusOutbox(rawDb, t0), { delivered: 0, pending: 1, failed: 0 });
    let [row] = await outbox();
    assert.equal(row.attempts, 1);
    assert.ok(row.last_error);
    assert.ok(Date.parse(`${row.next_attempt_at.replace(" ", "T")}Z`) > t0, "backs off");
    assert.deepEqual(await processCrmStatusOutbox(rawDb, t0), { delivered: 0, pending: 0, failed: 0 }, "not due yet");
    assert.equal(await notes(adminId), 0);

    // Overdue: the row is a day old and due again.
    const dayAgo = new Date(t0 - (ALERT_AFTER_HOURS + 1) * 3_600_000).toISOString().replace("T", " ").slice(0, 19);
    await tdb.run("UPDATE crm_email_status_outbox SET created_at = ?, next_attempt_at = ?", [dayAgo, dayAgo]);
    await processCrmStatusOutbox(rawDb, t0);
    assert.equal(await notes(adminId), 1, "the tenant admin is told");
    await tdb.run("UPDATE crm_email_status_outbox SET next_attempt_at = ?", [dayAgo]);
    await processCrmStatusOutbox(rawDb, t0);
    assert.equal(await notes(adminId), 1, "alerted once");

    // Past the retry window: failed, alerted again, still visible.
    const longAgo = new Date(t0 - (GIVE_UP_AFTER_DAYS + 1) * 86_400_000).toISOString().replace("T", " ").slice(0, 19);
    await tdb.run("UPDATE crm_email_status_outbox SET created_at = ?, next_attempt_at = ?", [longAgo, longAgo]);
    assert.deepEqual(await processCrmStatusOutbox(rawDb, t0), { delivered: 0, pending: 0, failed: 1 });
    [row] = await outbox();
    assert.equal(row.state, "failed");
    assert.equal(await notes(adminId), 2);

    // Re-queuing a failed status re-arms it; Salesforce is back.
    sfDown = false;
    await enqueueCrmStatus(tdb, lc.id, "Withdrawn", null);
    assert.equal((await processCrmStatusOutbox(rawDb)).delivered, 1);
  });

  it("withdraw: a published template is told now and recorded; 'CMS only' and failed publishes are queued", async () => {
    const live = await template("published", { crmTemplateId: "a0X1" });
    await withdrawCrmTemplate(tdb, { lifecycleId: live.id, tenantId, withdrawnBy: adminId, reason: "label change" });
    assert.equal(sfCalls.length, 1);
    let rows = await outbox();
    assert.deepEqual(rows.map((r) => [r.lifecycle_id, r.crm_status, r.state]), [[live.id, "Withdrawn", "delivered"]]);

    await tdb.run("DELETE FROM crm_email_template_lifecycle");
    const offline = await template("published", { crmTemplateId: "a0X1" });
    await withdrawCrmTemplate(tdb, { lifecycleId: offline.id, tenantId, withdrawnBy: adminId, localOnly: true });
    assert.equal(sfCalls.length, 1, "not told yet");
    rows = await outbox();
    assert.deepEqual(rows.map((r) => [r.crm_status, r.state]), [["Withdrawn", "pending"]], "but queued: the CRM hears it later");

    await tdb.run("DELETE FROM crm_email_template_lifecycle");
    const failedPublish = await template("publish_failed");
    const w = await withdrawCrmTemplate(tdb, { lifecycleId: failedPublish.id, tenantId, withdrawnBy: adminId });
    assert.equal(w.crm_status, "withdrawn", "a failed publish can be withdrawn");
    assert.deepEqual((await outbox()).map((r) => r.state), ["pending"], "it may have reached Salesforce: queued");
  });

  it("reconciliation queues a withdrawn or expired template the CRM was never told about", async () => {
    const told = await template("withdrawn", { crmTemplateId: "a0X1" });
    await enqueueCrmStatus(tdb, told.id, "Withdrawn", null, { delivered: true });
    await tdb.run("UPDATE crm_email_template_lifecycle SET cms_document_id = 'Sync_E-0002' WHERE id = ?", [told.id]);
    const forgotten = await template("expired", { crmTemplateId: "a0X2" });
    const neverInCrm = await template("withdrawn");
    await tdb.run("UPDATE crm_email_template_lifecycle SET cms_document_id = 'Sync_E-0003' WHERE id = ?", [neverInCrm.id]);
    assert.equal(await reconcileCrmStatus(rawDb), 1);
    const rows = await outbox();
    assert.deepEqual(rows.filter((r) => r.state === "pending").map((r) => [r.lifecycle_id, r.crm_status]), [[forgotten.id, "Expired"]]);
    assert.equal(await reconcileCrmStatus(rawDb), 0, "once");
  });

  // ------------------------------------------------------------------ linked documents (P0-3)

  it("a newer version of a linked document expires the published template, closes its links and tells the CRM", async () => {
    const docId = await seedLinkedDocument(tdb, "Sync_P-0001", submitterId);
    const v1 = Number((await tdb.get<{ id: number }>(
      "INSERT INTO document_versions (document_id, version_number, data_json, created_by) VALUES (?, 1, '{}', ?) RETURNING id",
      [docId, submitterId],
    ))!.id);
    await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [v1, docId]);
    const lc = await template("published", { links: ["Sync_P-0001"], crmTemplateId: "a0X1", versions: { "Sync_P-0001": v1 } });
    await tdb.run(
      `INSERT INTO crm_email_view_links (token_hash, request_id, template_cms_document_id, document_id, document_version_id, asset_id, cms_document_id, created_at, expires_at)
       VALUES ('h1', 'tpl:Sync_E-0001', 'Sync_E-0001', ?, ?, NULL, 'Sync_P-0001', '2026-01-01 00:00:00', '2099-01-01 00:00:00')`,
      [docId, v1],
    ).catch(async () => {
      // asset_id may be NOT NULL in this schema: link a placeholder asset.
      const a = Number((await tdb.get<{ id: number }>(
        "INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, uploaded_by) VALUES (?, 'a.pdf', 'application/pdf', 'x', 1, ?) RETURNING id",
        [docId, submitterId],
      ))!.id);
      await tdb.run(
        `INSERT INTO crm_email_view_links (token_hash, request_id, template_cms_document_id, document_id, document_version_id, asset_id, cms_document_id, created_at, expires_at)
         VALUES ('h1', 'tpl:Sync_E-0001', 'Sync_E-0001', ?, ?, ?, 'Sync_P-0001', '2026-01-01 00:00:00', '2099-01-01 00:00:00')`,
        [docId, v1, a],
      );
    });

    assert.equal(await sweepLinkedDocuments(rawDb), 0, "still the approved version: nothing to do");
    await newVersion(docId);
    assert.equal(await sweepLinkedDocuments(rawDb), 1);
    assert.equal(await statusOf(lc.id), "expired");
    const after = (await tdb.get<{ withdrawal_reason: string; linked_document_recall: string }>(
      "SELECT withdrawal_reason, linked_document_recall FROM crm_email_template_lifecycle WHERE id = ?", [lc.id],
    ))!;
    assert.match(after.withdrawal_reason, /Sync_P-0001 has a newer version/);
    assert.equal(JSON.parse(after.linked_document_recall)[0].why, "new_version");
    const link = await tdb.get<{ revoked_at: string | null }>("SELECT revoked_at FROM crm_email_view_links WHERE token_hash = 'h1'");
    assert.ok(link?.revoked_at, "the template's links stop");
    assert.deepEqual((await outbox()).map((r) => [r.crm_status, r.state]), [["Expired", "pending"]]);
    assert.ok((await notes(submitterId)) >= 1, "the author is told");
    assert.ok((await notes(adminId)) >= 1, "and the tenant admins");
    assert.equal(await sweepLinkedDocuments(rawDb), 0, "once");
  });

  it("a missing or withdrawn linked document blocks approve and publish, and expires an approved template (not sent to the CRM)", async () => {
    const lc = await template("approved", { links: ["Sync_P-GONE"] });
    await assert.rejects(
      () => assertTemplateDocumentsEligible(tdb, lc, "publish"),
      (e: unknown) => e instanceof CrmEmailTemplateServiceError && e.code === "document_not_eligible" && /no longer exists/.test(e.message),
    );
    assert.equal(await sweepLinkedDocuments(rawDb), 1);
    assert.equal(await statusOf(lc.id), "expired");
    assert.deepEqual(await outbox(), [], "never reached the CRM: nothing to tell it");
  });

  it("a linked document past its expiry (ISO text, as the app stores it) expires the template", async () => {
    const docId = await seedLinkedDocument(tdb, "Sync_P-0003", submitterId);
    const lc = await template("approved", { links: ["Sync_P-0003"] });
    await tdb.run("UPDATE documents SET expires_at = ? WHERE id = ?", [new Date(Date.now() + 86_400_000).toISOString(), docId]);
    assert.equal(await sweepLinkedDocuments(rawDb), 0, "not yet");
    await tdb.run("UPDATE documents SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 60_000).toISOString(), docId]);
    assert.equal(await sweepLinkedDocuments(rawDb), 1);
    assert.equal(await statusOf(lc.id), "expired");
  });

  it("P1-3: recalling a layout's MLR approval expires the templates built on that layout version", async () => {
    const { createEmailLayout, publishEmailLayout } = await import("../src/services/emailDesign/layouts.js");
    const approvalId = await seedLinkedDocument(tdb, "Sync_LAY-0001", submitterId);
    const made = await createEmailLayout(tdb, { name: "Base", createdBy: adminId });
    const published = await publishEmailLayout(tdb, { layoutId: made.layout.id, actorId: adminId, approvalDocumentNumber: "Sync_LAY-0001" });
    const lc = await template("published", { crmTemplateId: "a0X1" });
    await tdb.run("UPDATE crm_email_template_lifecycle SET base_layout_version_id = ? WHERE id = ?", [published.version.id, lc.id]);
    assert.equal(await sweepLinkedDocuments(rawDb), 0, "approval current: nothing to do");
    await tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [approvalId]);
    assert.equal(await sweepLinkedDocuments(rawDb), 1);
    assert.equal(await statusOf(lc.id), "expired");
    assert.deepEqual((await outbox()).map((r) => r.crm_status), ["Expired"]);
  });

  it("a document moving to Withdrawn expires every usable template linking it, inside its transition", async () => {
    const docId = await seedLinkedDocument(tdb, "Sync_P-0002", submitterId);
    const a = await template("published", { links: ["Sync_P-0002"], crmTemplateId: "a0X1" });
    const other = await template("approved", { links: ["Sync_P-9999"] });
    await tdb.run("UPDATE crm_email_template_lifecycle SET cms_document_id = 'Sync_E-0009' WHERE id = ?", [other.id]);
    // The withdrawal itself (the stage move) is the caller's; the cascade runs on the same handle.
    await tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [docId]);
    assert.equal(await cascadeLinkedDocumentRecall(tdb, docId, adminId, rawDb), 1);
    assert.equal(await statusOf(a.id), "expired");
    assert.equal(await statusOf(other.id), "approved", "a template not linking it is untouched");
    assert.deepEqual((await outbox()).map((r) => [r.lifecycle_id, r.crm_status]), [[a.id, "Expired"]]);
  });
});
