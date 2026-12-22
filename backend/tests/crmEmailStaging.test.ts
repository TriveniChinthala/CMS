import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import { submitTemplateForCrmApproval, type CrmEmailTemplateLifecycle } from "../src/services/crmEmailTemplates.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { isTestAddress, saveTestAddresses, sendMeATest, stageTemplateInCrm, sweepStagedTemplates } from "../src/services/crmEmailStaging.js";
import { processCrmStatusOutbox } from "../src/services/crmEmailStatusSync.js";
import { getTemplateUsage, normalizeEmailLog, recordEmailLog } from "../src/services/crmEmailLog.js";

// Sprint 6, G2: staged templates and test sends (migration 192).

describe("Approved Email: staged templates and test sends (migration 192)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  const realFetch = globalThis.fetch;
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;
  let lifecycleId: number;
  let pushes: Array<Record<string, unknown>> = [];

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { globalThis.fetch = realFetch; await pool.end(); });
  afterEach(() => { globalThis.fetch = realFetch; });

  beforeEach(async () => {
    pushes = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), { status: 200, headers: { "Content-Type": "application/json" } });
      pushes.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ success: true, id: "a0X1" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    await truncateAllTenants(pool);
    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('NP', 'np') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    userId = Number((await tdb.get<{ id: number }>("INSERT INTO users (email, password_hash, name, status) VALUES ('a@np.test', 'x', 'A', 'active') RETURNING id"))!.id);
    // A non-promotional content type mapped to "Email", with Medical and Regulatory review (Legal optional).
    const ot = Number((await tdb.get<{ id: number }>(
      "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES ('Medical Information', 'medical-information', 'MI', 'non_promotional') RETURNING id",
    ))!.id);
    const emailType = Number((await tdb.get<{ id: number }>("INSERT INTO content_taxonomy (type_code, type_label, display_order) VALUES ('email', 'Email', 7) RETURNING id"))!.id);
    await tdb.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [ot, emailType]);
    lifecycleId = Number((await tdb.get<{ id: number }>(
      "INSERT INTO lifecycles (object_type_id, applies_to, name, slug, version, is_active) VALUES (?, 'document', 'MI review', 'mi-review', 1, 1) RETURNING id", [ot],
    ))!.id);
    const stage = async (name: string, slug: string, order: number, flags: string) => tdb.run(
      `INSERT INTO stages (lifecycle_id, name, slug, order_index, issues_approval_code, requires_esignature, requires_claims_before_entry, requires_assets_before_entry, ${flags})
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1)`,
      [lifecycleId, name, slug, order, slug === "approved" ? 1 : 0, slug === "approved" ? 1 : 0],
    );
    await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)", [lifecycleId]);
    await stage("Medical Review", "medical", 1, "is_medical_review");
    await stage("Regulatory Review", "regulatory", 2, "is_regulatory_review");
    await tdb.run(
      `INSERT INTO stages (lifecycle_id, name, slug, order_index, issues_approval_code, requires_esignature) VALUES (?, 'Approved', 'approved', 3, 1, 1)`,
      [lifecycleId],
    );
    await tdb.run(
      `INSERT INTO email_templates (event_type, is_custom, label, subject_template, body_html_template, headline_template, preheader_template, cta_label, enabled)
       VALUES ('mi_reply', 1, 'MI reply', 'Your medical information request', '<p>Dear Dr. {{HCP Name}}, here is the information you asked for.</p>', 'MI', 'Reply', 'View', 1)`,
    );
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.sf.mock/oauth/token', 'cid', ?, 'https://sf.mock/services/apexrest/templates', 'https://sf.mock/services/apexrest/templates', 1)`,
      [await encryptCrmSecret("s")],
    );
  });

  const submit = () => submitTemplateForCrmApproval(tdb, {
    emailTemplateKey: "mi_reply", submittedBy: userId, tenantId, reviewBaseUrl: "https://cms.example.com",
    crm: {
      cmsDocumentId: "STG_E-0001", templateName: "MI reply", brand: "B", language: "English", contentType: "non_promotional",
      productSkuCode: "S-1", mlrReference: "MI-1", allowedContentCmsDocumentIds: [],
    },
  });
  const row = async (id: number) => (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [id]))!;
  const stage = (id: number) => stageTemplateInCrm(rawDb, { tenantId, lifecycleId: id, actorId: userId, baseUrl: "https://cms.example.com" });
  const code = (e: unknown) => (e as CrmEmailTemplateServiceError).code;

  it("the test list holds exact addresses and whole domains; anything else is refused", async () => {
    await assert.rejects(saveTestAddresses(tdb, ["qa@example.com", "nope"], userId), (e) => code(e) === "invalid_test_addresses");
    const list = await saveTestAddresses(tdb, ["QA@Example.com", "@test.example.org", "qa@example.com"], userId);
    assert.deepEqual(list, ["@test.example.org", "qa@example.com"]);
    assert.equal(isTestAddress(list, "anyone@test.example.org"), true);
    assert.equal(isTestAddress(list, "qa@example.com"), true);
    assert.equal(isTestAddress(list, "doctor@clinic.example"), false);
    assert.deepEqual(await saveTestAddresses(tdb, ["qa@example.com"], userId), ["qa@example.com"], "the list is replaced");
  });

  it("staging during review pushes a separate ~TEST copy for testers and leaves the review untouched", async () => {
    const lc = await submit();
    await assert.rejects(stage(lc.id), (e) => code(e) === "no_test_addresses");
    await saveTestAddresses(tdb, ["qa@example.com"], userId);
    const staged = await stage(lc.id);
    assert.equal(staged.crm_status, lc.crm_status, "still in review: staging is never approval");
    assert.ok(staged.crm_staged_at && staged.crm_staged_hash);
    assert.equal(staged.crm_template_id ?? null, null, "the live CRM id is untouched");
    assert.equal(pushes.length, 1);
    const p = pushes[0];
    assert.equal(p.cmsDocumentId, "STG_E-0001~TEST");
    assert.equal(p.approvalStatus, "Staged");
    assert.equal(p.stagedAs, "Approved Non Promotional", "what it becomes once approved");
    assert.equal(p.liveCmsDocumentId, "STG_E-0001");
    assert.deepEqual(p.testAddresses, ["qa@example.com"]);
    assert.match(String(p.templateName), /^\[TEST\] /);
  });

  it("a template that left review is un-staged through the outbox; it cannot be staged again", async () => {
    await saveTestAddresses(tdb, ["qa@example.com"], userId);
    const lc = await submit();
    await stage(lc.id);
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'returned_to_creator' WHERE id = ?", [lc.id]);
    await assert.rejects(stage(lc.id), (e) => code(e) === "not_stageable");
    assert.equal(await sweepStagedTemplates(rawDb), 1);
    assert.equal(await sweepStagedTemplates(rawDb), 0, "once");
    pushes = [];
    assert.deepEqual(await processCrmStatusOutbox(rawDb), { delivered: 1, pending: 0, failed: 0 });
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].cmsDocumentId, "STG_E-0001~TEST", "only the staged copy is withdrawn");
    assert.equal(pushes[0].approvalStatus, "Withdrawn");
    assert.ok((await row(lc.id)).crm_unstaged_at);
  });

  it("a test send of the staged copy is logged against its template, marked, and not counted as usage", async () => {
    await saveTestAddresses(tdb, ["qa@example.com"], userId);
    const lc = await submit();
    await stage(lc.id);
    const r = await recordEmailLog(tdb, tenantId, normalizeEmailLog({ requestId: "SE-T1", cmsDocumentId: "STG_E-0001~TEST", status: "sent" }), null);
    assert.equal(r.matched, true);
    const log = (await tdb.get<{ is_test: number; cms_document_id: string; lifecycle_id: number }>("SELECT is_test, cms_document_id, lifecycle_id FROM crm_email_send_log WHERE request_id = 'SE-T1'"))!;
    assert.equal(Number(log.is_test), 1);
    assert.equal(log.cms_document_id, "STG_E-0001");
    assert.equal(Number(log.lifecycle_id), lc.id);
    assert.equal((await getTemplateUsage(tdb, tenantId)).get(lc.id), undefined, "test sends are not usage");
  });

  it("send me a test goes only to an address on the test list", async () => {
    const lc = await submit();
    await assert.rejects(sendMeATest(tdb, { lifecycleId: lc.id, userEmail: "a@np.test", actorId: userId }), (e) => code(e) === "not_a_test_address");
    await saveTestAddresses(tdb, ["@np.test"], userId);
    // On the list: it gets as far as the mail driver (none is configured in tests).
    await assert.rejects(sendMeATest(tdb, { lifecycleId: lc.id, userEmail: "a@np.test", actorId: userId }), (e) => code(e) === "test_send_failed");
  });

  it("N2: an untracked send is recorded as such; a later report cannot turn it back to unknown", async () => {
    const entry = (delivery: unknown) => normalizeEmailLog({ requestId: "SE-N2", cmsDocumentId: "STG_E-0001", status: "sent", delivery });
    await recordEmailLog(tdb, tenantId, entry({ status: "delivered", tracked: false }), null);
    await recordEmailLog(tdb, tenantId, entry({ status: "delivered" }), null);
    const log = (await tdb.get<{ tracked: number | null }>("SELECT tracked FROM crm_email_send_log WHERE request_id = 'SE-N2'"))!;
    assert.equal(Number(log.tracked), 0);
    assert.throws(() => entry({ tracked: "no" }), (e: unknown) => code(e) === "invalid_email_log");
  });
});
