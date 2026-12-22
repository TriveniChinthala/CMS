import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import { contentRecall, enqueueContentStatus, processContentStatusOutbox, sweepDistributedContent } from "../src/services/crmContentStatusSync.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";
import { syncCrmClmPublications } from "../src/services/crmEmailPublication.js";
import { getPendingQueue, getPublishingCalendar } from "../src/services/publishing/publishing-analytics.js";

// Sprint 6, N1: distributed content withdrawn or expired in the CMS is withdrawn in the CRM (migration 191).

describe("CRM content withdrawals (migration 191)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  const realFetch = globalThis.fetch;
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;
  let adminId: number;
  let calls: Array<Record<string, unknown>> = [];
  let reply: () => Response;

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { globalThis.fetch = realFetch; await pool.end(); });
  afterEach(() => { globalThis.fetch = realFetch; });

  const ok = () => new Response(JSON.stringify({ success: true, approvedContentId: "a0Q1" }), { status: 200, headers: { "Content-Type": "application/json" } });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    calls = [];
    reply = ok;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), { status: 200, headers: { "Content-Type": "application/json" } });
      calls.push(JSON.parse(String(init?.body ?? "{}")));
      return reply();
    }) as typeof fetch;
    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Cnt', 'cnt') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    const user = async (email: string) => Number((await tdb.get<{ id: number }>("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active') RETURNING id", [email, email]))!.id);
    userId = await user("u@cnt.test");
    adminId = await user("admin@cnt.test");
    const role = (await tdb.get<{ id: number }>("INSERT INTO roles (name, slug) VALUES ('Tenant Admin', 'tenant-admin') RETURNING id"))!.id;
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [adminId, role]);
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.sf.mock/oauth/token', 'cid', ?, 'https://sf.mock/services/apexrest/cms/v1/content', 1)`,
      [await encryptCrmSecret("s")],
    );
  });

  const distribute = async (docId: number, status: "success" | "failed" = "success") =>
    tdb.run("INSERT INTO crm_distribution_log (document_id, status) VALUES (?, ?)", [docId, status]);
  const outbox = () => tdb.all<{ document_number: string; crm_status: string; state: string; reason: string | null }>(
    "SELECT document_number, crm_status, state, reason FROM crm_content_status_outbox ORDER BY id",
  );

  it("only documents that reached the CRM are queued; queueing twice is one row", async () => {
    const sent = await seedLinkedDocument(tdb, "CNT_P-0001", userId);
    const never = await seedLinkedDocument(tdb, "CNT_P-0002", userId);
    const failed = await seedLinkedDocument(tdb, "CNT_P-0003", userId);
    await distribute(sent);
    await distribute(failed, "failed");
    assert.equal(await enqueueContentStatus(tdb, sent, "Withdrawn", "withdrawn"), true);
    assert.equal(await enqueueContentStatus(tdb, sent, "Withdrawn", "withdrawn"), true);
    assert.equal(await enqueueContentStatus(tdb, never, "Withdrawn", "withdrawn"), false);
    assert.equal(await enqueueContentStatus(tdb, failed, "Withdrawn", "withdrawn"), false);
    assert.deepEqual((await outbox()).map((r) => r.document_number), ["CNT_P-0001"]);
  });

  it("the sweep finds disabled, superseded and expired distributed documents, and leaves current ones", async () => {
    const ids: number[] = [];
    for (const n of ["CNT_P-0011", "CNT_P-0012", "CNT_P-0013", "CNT_P-0014"]) ids.push(await seedLinkedDocument(tdb, n, userId));
    for (const id of ids) await distribute(id);
    await tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [ids[0]]);
    await tdb.run("UPDATE documents SET superseded_at = ? WHERE id = ?", [new Date().toISOString(), ids[1]]);
    await tdb.run("UPDATE documents SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [ids[2]]);
    assert.equal(await contentRecall(tdb, ids[3]), null);
    assert.equal(await sweepDistributedContent(rawDb), 3);
    assert.equal(await sweepDistributedContent(rawDb), 0, "a second sweep queues nothing new");
    assert.deepEqual((await outbox()).map((r) => [r.document_number, r.crm_status, r.reason]), [
      ["CNT_P-0011", "Withdrawn", "disabled"],
      ["CNT_P-0012", "Withdrawn", "superseded"],
      ["CNT_P-0013", "Expired", "expired"],
    ]);
  });

  it("delivery posts the status to the content receiver; success: true is delivered", async () => {
    const id = await seedLinkedDocument(tdb, "CNT_P-0021", userId);
    await distribute(id);
    await enqueueContentStatus(tdb, id, "Expired", "expired");
    assert.deepEqual(await processContentStatusOutbox(rawDb), { delivered: 1, pending: 0, failed: 0 });
    assert.deepEqual(calls, [{ cmsDocumentId: "CNT_P-0021", approvalStatus: "Expired", slideNo: 1 }]);
    assert.equal((await outbox())[0].state, "delivered");
  });

  it("a refusal retries with back-off, alerts the admins after 24 hours and gives up after 7 days", async () => {
    const id = await seedLinkedDocument(tdb, "CNT_P-0031", userId);
    await distribute(id);
    await enqueueContentStatus(tdb, id, "Withdrawn", "withdrawn");
    reply = () => new Response(JSON.stringify({ success: false, message: "locked" }), { status: 200, headers: { "Content-Type": "application/json" } });
    assert.deepEqual(await processContentStatusOutbox(rawDb), { delivered: 0, pending: 1, failed: 0 });
    let row = (await tdb.get<{ state: string; last_error: string; next_attempt_at: string }>("SELECT state, last_error, next_attempt_at FROM crm_content_status_outbox"))!;
    assert.equal(row.state, "pending");
    assert.equal(row.last_error, "locked");
    assert.deepEqual(await processContentStatusOutbox(rawDb), { delivered: 0, pending: 0, failed: 0 }, "not due again yet");

    const day = 86_400_000;
    assert.deepEqual(await processContentStatusOutbox(rawDb, Date.now() + 2 * day), { delivered: 0, pending: 1, failed: 0 });
    const alerts = await tdb.all<{ user_id: number }>("SELECT user_id FROM in_app_notifications WHERE message LIKE '%CNT_P-0031%'");
    assert.deepEqual(alerts.map((a) => Number(a.user_id)), [adminId]);
    assert.deepEqual(await processContentStatusOutbox(rawDb, Date.now() + 8 * day), { delivered: 0, pending: 0, failed: 1 });
    row = (await tdb.get<{ state: string; last_error: string; next_attempt_at: string }>("SELECT state, last_error, next_attempt_at FROM crm_content_status_outbox"))!;
    assert.equal(row.state, "failed");
    // Queueing it again re-arms a failed row.
    await enqueueContentStatus(tdb, id, "Withdrawn", "withdrawn");
    assert.equal((await outbox())[0].state, "pending");
  });

  it("an older CLM endpoint has no withdrawal: the row waits and says why", async () => {
    await tdb.run("UPDATE tenant_crm_oauth_settings SET api_url = 'https://sf.mock/services/apexrest/clm/presentations'");
    const id = await seedLinkedDocument(tdb, "CNT_P-0041", userId);
    await distribute(id);
    await enqueueContentStatus(tdb, id, "Withdrawn", "withdrawn");
    await processContentStatusOutbox(rawDb);
    assert.equal(calls.length, 0);
    assert.equal((await tdb.get<{ last_error: string }>("SELECT last_error FROM crm_content_status_outbox"))!.last_error, "crm_endpoint_has_no_withdrawal");
  });

  it("content sent to the CRM is on the Publishing calendar and counts: live, then recalled; never in Ready to publish again", async () => {
    await tdb.run(
      "INSERT INTO publishing_channels (channel_code, channel_name, channel_type, output_format) VALUES ('clm', 'CLM / Tablet Detailing', 'clm', 'html_zip')",
    );
    const sent = await seedLinkedDocument(tdb, "CNT_P-0031", userId);
    const notSent = await seedLinkedDocument(tdb, "CNT_P-0032", userId);
    const queued = async () => (await getPendingQueue(tdb)).map((p) => p.document_id).sort();
    assert.deepEqual(await queued(), [sent, notSent].sort(), "both approved documents wait to be published");

    await tdb.run("INSERT INTO crm_distribution_log (document_id, status, initiated_by) VALUES (?, 'success', ?)", [sent, adminId]);
    assert.equal(await syncCrmClmPublications(tdb, { documentId: sent, actorId: adminId }), 1);
    assert.equal(await syncCrmClmPublications(tdb), 0, "running it again changes nothing");
    assert.deepEqual(await queued(), [notSent], "the document in the CRM has left Ready to publish");

    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    const cal = await getPublishingCalendar(tdb, monthStart, monthEnd);
    assert.deepEqual(cal.map((c) => [c.document_number, c.channel_name, c.kind]), [["CNT_P-0031", "CLM / Tablet Detailing", "published"]]);

    // Recalled in the CMS (here: disabled) → recalled on the dashboards, audited.
    await tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [sent]);
    assert.equal(await syncCrmClmPublications(tdb), 1);
    const rec = await tdb.get<{ status: string; recall_reason: string }>("SELECT status, recall_reason FROM publication_records WHERE document_id = ?", [sent]);
    assert.equal(rec!.status, "recalled");
    assert.match(rec!.recall_reason, /disabled/);
    const audits = await rawDb.all<{ action: string }>(
      "SELECT action FROM system_audit_log WHERE target_type = 'document' AND target_id = ? AND tenant_id = ? AND action LIKE 'crm_clm_publication.%' ORDER BY id",
      [sent, tenantId],
    );
    assert.deepEqual(audits.slice(-2).map((a) => a.action), ["crm_clm_publication.active", "crm_clm_publication.recalled"]);
  });
});
