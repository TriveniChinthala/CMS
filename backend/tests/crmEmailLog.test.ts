import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  maskEmail,
  normalizeEmailLog,
  recordEmailLog,
  getTemplateUsage,
  resolveLoggedTemplate,
  EMAIL_LOG_MAX_BATCH,
} from "../src/services/crmEmailLog.js";
import { CrmEmailTemplateServiceError, getCrmSendHistory } from "../src/services/crmEmailTemplates.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";
import { createApiKey } from "../src/services/mcpKeys.js";
import { getCrmEmailConnectionState, setCrmEmailConnectionEnabled, listCrmConnectionEvents } from "../src/services/crmEmailConnection.js";

const entry = (over: Record<string, unknown> = {}) => ({
  requestId: "req-1",
  cmsDocumentId: "Allergo_E-2026-0001",
  templateVersion: "1.0",
  status: "sent",
  channel: "ipad",
  repName: "Asha Rao",
  recipientEmail: "Jane.Doe@Hospital.org",
  crmRecordRef: "a0X000001",
  sentAt: "2026-10-28T09:30:00Z",
  ...over,
});

describe("CRM email log: validation", () => {
  it("normalises a report and masks the recipient", () => {
    const e = normalizeEmailLog(entry());
    assert.equal(e.templateVersion, 1);
    assert.equal(e.status, "sent");
    assert.equal(e.sentAt, "2026-10-28 09:30:00");
    assert.equal(e.recipientMasked, "J***@hospital.org");
    assert.equal(e.channel, "ipad");
    assert.equal(normalizeEmailLog(entry({ templateVersion: 3 })).templateVersion, 3);
    assert.equal(normalizeEmailLog(entry({ templateVersion: undefined })).templateVersion, null);
    assert.equal(normalizeEmailLog(entry({ channel: undefined })).channel, "crm", "default channel");
    assert.equal(normalizeEmailLog(entry({ status: "SENT" })).status, "sent");
    assert.equal(normalizeEmailLog(entry({ recipientEmail: "not an email" })).recipientMasked, null);
    assert.equal(maskEmail("a@b.co"), "a***@b.co");
    assert.equal(maskEmail(42), null);
  });

  it("rejects malformed reports with per-field messages", () => {
    const bad = (over: Record<string, unknown>, field: string) =>
      assert.throws(
        () => normalizeEmailLog(entry(over)),
        (err: unknown) =>
          err instanceof CrmEmailTemplateServiceError &&
          err.code === "invalid_email_log" &&
          field in (err.details as { fields: Record<string, string> }).fields,
      );
    bad({ requestId: "" }, "requestId");
    bad({ cmsDocumentId: "bad id!" }, "cmsDocumentId");
    bad({ status: "delivered" }, "status");
    bad({ templateVersion: "abc" }, "templateVersion");
    bad({ sentAt: "yesterday" }, "sentAt");
    bad({ channel: "fax" }, "channel");
    assert.throws(() => normalizeEmailLog(null), /invalid/i);
  });
});

describe("CRM email log: what the rep chose in the template's fields", () => {
  it("accepts an optional fieldValues object and rejects any other shape", () => {
    assert.equal(normalizeEmailLog(entry()).fieldValues, null, "optional");
    assert.deepEqual(normalizeEmailLog(entry({ fieldValues: { follow_up_type: "agreed", topic: "Dosing" } })).fieldValues, { follow_up_type: "agreed", topic: "Dosing" });
    assert.equal(normalizeEmailLog(entry({ fieldValues: {} })).fieldValues, null, "empty means not reported");
    const bad = (fieldValues: unknown) =>
      assert.throws(
        () => normalizeEmailLog(entry({ fieldValues })),
        (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "invalid_email_log" && "fieldValues" in (err.details as { fields: Record<string, string> }).fields,
      );
    bad("agreed");
    bad(["agreed"]);
    bad({ Follow: "x" });
    bad({ follow_up_type: 3 });
    bad({ topic: "x".repeat(2001) });
    bad(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, "x"])));
  });
});

describe("CRM email log: recording, usage and the real endpoint", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;
  let server: Server;
  let base = "";

  before(async () => {
    await ensurePgMigrations(pool);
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
  beforeEach(async () => {
    await truncateAllTenants(pool);
    const t = await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Log Pharma', 'log-pharma') RETURNING id");
    tenantId = t!.id;
    tdb = getTenantDb(rawDb, tenantId);
    const u = await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'a@log.com', 'x', 'A', 'active') RETURNING id",
      [tenantId],
    );
    userId = u!.id;
  });

  async function lifecycle(version: number, status: string, docId = "Allergo_E-2026-0001", key = "tpl") {
    const r = await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, cms_document_id)
       VALUES (?, ?, 's', '<p>b</p>', ?, ?) RETURNING id`,
      [key, version, status, docId],
    );
    return r!.id;
  }
  const rec = (over: Record<string, unknown> = {}) => recordEmailLog(tdb, tenantId, normalizeEmailLog(entry(over)), "203.0.113.5");

  it("matches the template version Salesforce used (even if withdrawn since) and stores a masked address", async () => {
    const v1 = await lifecycle(1, "withdrawn");
    const v2 = await lifecycle(2, "published", "Allergo_E-2026-0001", "tpl2");
    const r1 = await rec({ requestId: "a", templateVersion: "1.0" });
    assert.deepEqual({ matched: r1.matched, duplicate: r1.duplicate }, { matched: true, duplicate: false });
    const r2 = await rec({ requestId: "b", templateVersion: "2.0" });
    assert.ok(r2.matched);
    // No version given → the published row wins.
    assert.equal((await resolveLoggedTemplate(tdb, tenantId, "Allergo_E-2026-0001", null))?.id, v2);
    assert.equal((await resolveLoggedTemplate(tdb, tenantId, "Allergo_E-2026-0001", 1))?.id, v1);
    const rows = await tdb.all<{ lifecycle_id: number; recipient_email: string; template_version: number; channel: string; rep_name: string; sent_at: string; status: string }>(
      "SELECT lifecycle_id, recipient_email, template_version, channel, rep_name, sent_at, status FROM crm_email_send_log ORDER BY id",
    );
    assert.deepEqual(rows.map((r) => r.lifecycle_id), [v1, v2]);
    assert.equal(rows[0].recipient_email, "J***@hospital.org", "the CMS never stores the doctor's address");
    assert.equal(rows[0].template_version, 1);
    assert.equal(rows[0].status, "sent");
    assert.equal(rows[0].sent_at, "2026-10-28 09:30:00");
  });

  it("keeps the values the rep chose and warns about any that are not what was approved", async () => {
    const fields = [
      { key: "follow_up_type", type: "picklist", label: "Follow-up type", required: true, defaultValue: "", options: [{ value: "discussed", label: "discussed" }, { value: "agreed", label: "agreed" }] },
      { key: "topic", type: "text", label: "Topic", required: true, defaultValue: "", maxLength: 10 },
    ];
    const lid = (await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, cms_document_id, fields_json)
       VALUES ('tpl', 1, 's', '<p>As {{follow_up_type}} on {{topic}}</p>', 'published', 'Allergo_E-2026-0001', ?) RETURNING id`,
      [JSON.stringify(fields)],
    ))!.id;
    const stored = async (id: string) => (await tdb.get<{ placeholder_values: string | null }>("SELECT placeholder_values FROM crm_email_send_log WHERE request_id = ?", [id]))!.placeholder_values;

    // As approved: no warning. Only the picklist choice is stored: a text value can hold a doctor name.
    const ok = await rec({ requestId: "ok", fieldValues: { follow_up_type: "agreed", topic: "Dosing" } });
    assert.equal(ok.warnings, undefined);
    assert.deepEqual(JSON.parse((await stored("ok"))!), { follow_up_type: "agreed" });

    // Not an approved option, too long, unknown field: logged all the same, with a warning for each.
    const wrong = await rec({ requestId: "wrong", fieldValues: { follow_up_type: "whatever", topic: "far too long text", other: "x" } });
    assert.deepEqual(wrong.warnings, ["field_value_not_allowed:follow_up_type", "field_value_too_long:topic", "field_unknown:other"]);
    assert.deepEqual(JSON.parse((await stored("wrong"))!), { follow_up_type: "whatever" }, "the email is logged even though a value is wrong; the unknown field and the text are not kept");

    // A sent email without a required field says so; a queued one is not judged yet.
    assert.deepEqual((await rec({ requestId: "missing", fieldValues: { follow_up_type: "agreed" } })).warnings, ["field_required_missing:topic"]);
    assert.equal((await rec({ requestId: "later", status: "queued" })).warnings, undefined);
    // A report that sends no values at all is not judged: an integration that does not send them gets no warning.
    assert.equal((await rec({ requestId: "novalues", status: "sent" })).warnings, undefined);

    // Reporting again without values does not wipe the ones already kept.
    await rec({ requestId: "later", status: "queued", fieldValues: { follow_up_type: "discussed", topic: "A" } });
    await rec({ requestId: "later", status: "sent" });
    assert.deepEqual(JSON.parse((await stored("later"))!), { follow_up_type: "discussed" });

    // The admin history carries them.
    const history = await getCrmSendHistory(tdb, lid, tenantId, "Allergo_E-2026-0001");
    assert.deepEqual(JSON.parse(history.find((h) => h.request_id === "ok")!.placeholder_values!), { follow_up_type: "agreed" });

    // A template without fields never complains about values, and keeps none.
    await tdb.run("UPDATE crm_email_template_lifecycle SET fields_json = NULL WHERE id = ?", [lid]);
    assert.equal((await rec({ requestId: "nofields", fieldValues: { x: "y" } })).warnings, undefined);
    assert.equal(await stored("nofields"), null);

    // A template the CMS cannot match keeps no values either.
    assert.equal((await rec({ requestId: "unmatched", cmsDocumentId: "Allergo_E-2026-9999", fieldValues: { follow_up_type: "agreed" } })).matched, false);
    assert.equal(await stored("unmatched"), null);
  });

  it("is idempotent per requestId: queued → sent updates the row, sent is never downgraded, another template conflicts", async () => {
    await lifecycle(1, "published");
    const q = await rec({ status: "queued", sentAt: undefined });
    assert.equal(q.duplicate, false);
    const s = await rec({ status: "sent", messageId: "MSG-1" });
    assert.equal(s.duplicate, true);
    assert.equal(s.logId, q.logId);
    const back = await rec({ status: "queued" });
    assert.equal(back.logId, q.logId);
    const rows = await tdb.all<{ status: string; message_id: string; attempts: number }>("SELECT status, message_id, attempts FROM crm_email_send_log");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "sent", "a late 'queued' does not undo 'sent'");
    assert.equal(rows[0].message_id, "MSG-1");
    assert.equal(rows[0].attempts, 3);

    await assert.rejects(
      () => rec({ cmsDocumentId: "Other_E-2026-0002" }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "request_id_conflict",
    );
  });

  it("failed reports keep the reason; unmatched templates are still logged (never lost)", async () => {
    await lifecycle(1, "published");
    await rec({ requestId: "f1", status: "failed", statusMessage: "Mailbox full" });
    const ghost = await rec({ requestId: "g1", cmsDocumentId: "Ghost_E-2026-9999", templateVersion: undefined });
    assert.equal(ghost.matched, false);
    const rows = await tdb.all<{ request_id: string; status: string; error: string | null; lifecycle_id: number | null }>(
      "SELECT request_id, status, error, lifecycle_id FROM crm_email_send_log ORDER BY id",
    );
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].error, "Mailbox full");
    assert.equal(rows[1].lifecycle_id, null);
    // An unmatched report shows up in the history of that document id once it is known.
    const hist = await getCrmSendHistory(tdb, 0, tenantId, "Ghost_E-2026-9999");
    assert.deepEqual(hist.map((h) => h.request_id), ["g1"]);
  });

  it("template usage counts sent / failed / queued per version", async () => {
    const id = await lifecycle(1, "published");
    await rec({ requestId: "u1" });
    await rec({ requestId: "u2" });
    await rec({ requestId: "u3", status: "failed", statusMessage: "x" });
    await rec({ requestId: "u4", status: "queued", sentAt: undefined });
    const usage = (await getTemplateUsage(tdb, tenantId)).get(id)!;
    assert.deepEqual({ sent: usage.sent, failed: usage.failed, queued: usage.queued }, { sent: 2, failed: 1, queued: 1 });
    assert.equal(usage.lastSentAt, "2026-10-28 09:30:00");
  });

  it("POST /api/integrations/crm/email-log through the real app: single, batch, errors, retired send-email, switch", async () => {
    await lifecycle(1, "published");
    await enableCrmEmailFeature(tdb);
    const { rawKey } = await createApiKey(tdb, { name: "sf", createdBy: userId, scopes: ["crm:send-email"] });
    const call = async (path: string, body?: unknown, key = rawKey) => {
      const res = await fetch(`${base}/api/integrations${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };

    // No key / bad key → API-key error, not a session error.
    const anon = await fetch(`${base}/api/integrations/crm/email-log`, { method: "POST" });
    assert.equal(((await anon.json()) as { error: string }).error, "missing_or_invalid_api_key");

    const one = await call("/crm/email-log", entry());
    assert.equal(one.status, 200);
    assert.equal(one.json.ok, true);
    assert.equal(one.json.matched, true);

    const again = await call("/crm/email-log", entry({ status: "failed", statusMessage: "bounced" }));
    assert.equal(again.json.duplicate, true);

    assert.equal((await call("/crm/email-log", entry({ status: "delivered" }))).status, 400);
    assert.equal((await call("/crm/email-log", entry({ requestId: "x", cmsDocumentId: "Other_E-1" }))).status, 200);
    assert.equal((await call("/crm/email-log", entry({ cmsDocumentId: "Other_E-1" }))).status, 409, "same requestId, other template");

    const batch = await call("/crm/email-log", {
      entries: [entry({ requestId: "b1" }), entry({ requestId: "b2", status: "nope" }), entry({ requestId: "b3", status: "queued", sentAt: undefined })],
    });
    assert.equal(batch.status, 207);
    assert.equal(batch.json.accepted, 2);
    assert.equal(batch.json.rejected, 1);
    assert.equal(batch.json.results[1].error, "invalid_email_log");
    assert.equal((await call("/crm/email-log", { entries: [] })).json.error, "invalid_batch_size");
    assert.equal(
      (await call("/crm/email-log", { entries: Array.from({ length: EMAIL_LOG_MAX_BATCH + 1 }, (_, i) => entry({ requestId: `m${i}` })) })).status,
      400,
    );

    // The CMS does not send emails any more.
    const retired = await call("/crm/send-email", { requestId: "z", recipientEmail: "x@y.org" });
    assert.equal(retired.status, 410);
    assert.equal(retired.json.error, "send_email_retired");

    // Connection state reflects what Salesforce REPORTED, and history has a 'log' entry per report.
    const state = await getCrmEmailConnectionState(tdb, tenantId);
    assert.equal(state.status, "connected");
    assert.equal(state.totals.sent >= 2, true);
    assert.equal(state.totals.failed >= 1, true, "reported failures count as reported, not as a connection failure");
    assert.equal(state.consecutiveFailures, 0);
    assert.ok((await listCrmConnectionEvents(tdb, tenantId, { kind: "log" })).total >= 5);

    // Super admin switch.
    await setCrmEmailConnectionEnabled(tdb, tenantId, { enabled: false, actorId: null });
    const off = await call("/crm/email-log", entry({ requestId: "after-off" }));
    assert.equal(off.status, 403);
    assert.equal(off.json.error, "crm_connection_disabled");
    // '*' keys are not send/log keys.
    const { rawKey: legacy } = await createApiKey(tdb, { name: "legacy", createdBy: userId });
    assert.equal((await call("/crm/email-log", entry(), legacy)).status, 401);
  });
});
