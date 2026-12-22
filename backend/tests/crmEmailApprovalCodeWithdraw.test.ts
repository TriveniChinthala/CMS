import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import {
  approveTemplateLifecycle,
  buildCrmPayload,
  publishApprovedTemplateToCrm,
  pushLifecycleStatusToCrm,
  evaluatePublishReadiness,
  resyncPublishedTemplate,
  submitTemplateForCrmApproval,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { stageTemplateInCrm, saveTestAddresses } from "../src/services/crmEmailStaging.js";
import { revokeApprovalCode, runApprovalCodeExpiry } from "../src/services/approvalCodeRegistry.js";
import { processCrmStatusOutbox, sweepInactiveApprovalCodes } from "../src/services/crmEmailStatusSync.js";
import { saveRequiredContent } from "../src/services/crmEmailRequiredContent.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";

// Sprint 7, G1 part 1: Approved Email fragments and the template's fragment slot (migration 193).

describe("Approved Email: withdrawn when its approval code is revoked or expires", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  const realFetch = globalThis.fetch;
  let tdb: TenantDb;
  let tenantId: number;
  let authorId: number;
  let approverId: number;
  let productA: number;
  let productB: number;
  let calls: Array<{ url: string; body: Record<string, unknown> }> = [];

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { globalThis.fetch = realFetch; await pool.end(); });
  afterEach(() => { globalThis.fetch = realFetch; });

  beforeEach(async () => {
    calls = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), { status: 200, headers: { "Content-Type": "application/json" } });
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ success: true, id: `a0F${calls.length}` }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    await truncateAllTenants(pool);
    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Frag', 'frag') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    const user = async (email: string) => Number((await tdb.get<{ id: number }>(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active') RETURNING id", [email, email],
    ))!.id);
    authorId = await user("author@frag.test");
    approverId = await user("approver@frag.test");
    const brand = Number((await tdb.get<{ id: number }>("INSERT INTO brands (name) VALUES ('BrandOne') RETURNING id"))!.id);
    const ta = Number((await tdb.get<{ id: number }>("INSERT INTO therapy_areas (name) VALUES ('Allergy') RETURNING id"))!.id);
    const mol = Number((await tdb.get<{ id: number }>("INSERT INTO molecules (inn_name) VALUES ('examplemab') RETURNING id"))!.id);
    const product = async (name: string) => Number((await tdb.get<{ id: number }>(
      "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code) VALUES (?, ?, ?, ?, ?) RETURNING id",
      [brand, ta, mol, name, name.toUpperCase().replace(/\s+/g, "")],
    ))!.id);
    productA = await product("Prod A");
    productB = await product("Prod B");
    // A non-promotional review workflow (Medical + Regulatory) keeps the fixture small; fragments review like any email.
    const ot = Number((await tdb.get<{ id: number }>(
      "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES ('Medical Information', 'medical-information', 'MI', 'non_promotional') RETURNING id",
    ))!.id);
    const emailType = Number((await tdb.get<{ id: number }>("INSERT INTO content_taxonomy (type_code, type_label, display_order) VALUES ('email', 'Email', 7) RETURNING id"))!.id);
    await tdb.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [ot, emailType]);
    const wf = Number((await tdb.get<{ id: number }>(
      "INSERT INTO lifecycles (object_type_id, applies_to, name, slug, version, is_active) VALUES (?, 'document', 'MI review', 'mi-review', 1, 1) RETURNING id", [ot],
    ))!.id);
    await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)", [wf]);
    await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index, is_medical_review) VALUES (?, 'Medical Review', 'medical', 1, 1)", [wf]);
    await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index, is_regulatory_review) VALUES (?, 'Regulatory Review', 'regulatory', 2, 1)", [wf]);
    await tdb.run("INSERT INTO stages (lifecycle_id, name, slug, order_index, issues_approval_code, requires_esignature) VALUES (?, 'Approved', 'approved', 3, 1, 1)", [wf]);
    const tpl = (key: string, kind: string, body: string) => tdb.run(
      `INSERT INTO email_templates (event_type, is_custom, is_crm, label, subject_template, body_html_template, enabled, crm_kind)
       VALUES (?, 1, 1, ?, 'About Prod A, {{HCP Name}}', ?, 1, ?)`,
      [key, key, body, kind],
    );
    await tpl("frag_efficacy", "fragment", "<p>Prod A works within 2 weeks.</p>");
    await tpl("frag_dosing", "fragment", "<p>Prod A is taken once a day.</p>");
    await tpl("frag_other", "fragment", "<p>Prod B is another product.</p>");
    await tpl("email_with_slot", "template", "<p>Dear {{HCP Name}},</p>{{insertEmailFragments}}<p>Important safety information.</p>");
    await tpl("email_plain", "template", "<p>Dear {{HCP Name}},</p><p>Important safety information.</p>");
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.sf.mock/oauth/token', 'cid', ?, 'https://sf.mock/services/apexrest/cms/v1/content', 'https://sf.mock/services/apexrest/cms/v1/email-template', 1)`,
      [await encryptCrmSecret("s")],
    );
  });

  const crm = (id: string, over: Record<string, unknown> = {}) => ({
    cmsDocumentId: id, templateName: id, brand: "BrandOne", language: "English", contentType: "non_promotional",
    productSkuCode: "PRODA", productId: productA, productName: "Prod A", productCode: "PRODA", mlrReference: "MI-1",
    allowedContentCmsDocumentIds: [], ...over,
  });
  const submit = (key: string, id: string, over: Record<string, unknown> = {}) => submitTemplateForCrmApproval(tdb, {
    emailTemplateKey: key, submittedBy: authorId, tenantId, crm: crm(id, over), reviewBaseUrl: "https://cms.example.test",
  });
  const approve = async (lc: CrmEmailTemplateLifecycle) => {
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId, notes: "ok" });
    return (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [lc.id]))!;
  };
  const publish = (lc: CrmEmailTemplateLifecycle) => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId, actorId: approverId, baseUrl: "https://cms.example.test" });
  const code = (e: unknown) => (e as CrmEmailTemplateServiceError).code;
  const file = { subject: "S", bodyText: "B", hash: "h", json: "{}", fields: [], attachments: [], documentNumbers: [], inlineLinks: false, placesDocuments: false };

  const issueCode = async (lc: CrmEmailTemplateLifecycle, code: string, status = "active") => {
    const tpl = await tdb.get<{ id: number }>("SELECT id FROM approval_code_templates LIMIT 1");
    const tplId = tpl?.id ?? Number((await tdb.get<{ id: number }>(
      "INSERT INTO approval_code_templates (object_type_id, name, template_string) VALUES ((SELECT id FROM object_types LIMIT 1), 'Email', 'AE-{YYYY}-{SEQ}') RETURNING id",
    ))!.id);
    await tdb.run("INSERT INTO approval_codes (template_id, document_id, document_version_id, code, status) VALUES (?, ?, ?, ?, ?)", [tplId, lc.document_id, lc.document_version_id, code, status]);
  };
  const plainEmail = async () => {
    await tdb.run("UPDATE email_templates SET body_html_template = '<p>Dear {{HCP Name}},</p><p>Important safety information.</p>' WHERE event_type = 'email_plain'");
    return approve(await submit("email_plain", "Frag_E-2026-0001"));
  };

  const row = async (id: number) => (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [id]))!;
  const outbox = async (id: number) => tdb.all<{ crm_status: string; state: string; reason: string | null }>("SELECT crm_status, state, reason FROM crm_email_status_outbox WHERE lifecycle_id = ?", [id]);
  const REASON = "Claim no longer supported by the evidence base";

  it("revoking the code withdraws the live email and queues Withdrawn for the CRM", async () => {
    const lc = await plainEmail();
    await issueCode(lc, "AE-2026-0100");
    await publish(lc);
    await revokeApprovalCode(rawDb, tenantId, approverId, "AE-2026-0100", REASON);
    const after = await row(lc.id);
    assert.equal(after.crm_status, "withdrawn");
    assert.match(after.withdrawal_reason ?? "", /AE-2026-0100 was revoked: Claim no longer supported/);
    assert.deepEqual((await outbox(lc.id)).map((o) => [o.crm_status, o.state]), [["Withdrawn", "pending"]]);
    calls = [];
    await processCrmStatusOutbox(rawDb);
    assert.equal(calls.at(-1)!.body.approvalStatus, "Withdrawn");
    assert.match(calls.at(-1)!.url, /\/cms\/v1\/email-template$/);
    const notes = await tdb.all<{ message: string }>("SELECT message FROM in_app_notifications WHERE message LIKE '%was withdrawn: MLR approval code AE-2026-0100%'");
    assert.ok(notes.length >= 1, "the submitter is told");
  });

  it("an approved email not yet published is withdrawn too; nothing is queued for the CRM", async () => {
    const lc = await plainEmail();
    await issueCode(lc, "AE-2026-0101");
    await revokeApprovalCode(rawDb, tenantId, approverId, "AE-2026-0101", REASON);
    assert.equal((await row(lc.id)).crm_status, "withdrawn");
    assert.deepEqual(await outbox(lc.id), []);
  });

  it("an expired code withdraws the live email", async () => {
    const lc = await plainEmail();
    // Codes are immutable apart from their status, so this one is issued already past its expiry date.
    const tplId = Number((await tdb.get<{ id: number }>(
      "INSERT INTO approval_code_templates (object_type_id, name, template_string) VALUES ((SELECT id FROM object_types LIMIT 1), 'Email', 'AE-{YYYY}-{SEQ}') RETURNING id",
    ))!.id);
    await tdb.run("INSERT INTO approval_codes (template_id, document_id, document_version_id, code, status, expiry_date) VALUES (?, ?, ?, 'AE-2026-0102', 'active', '2020-01-01')", [tplId, lc.document_id, lc.document_version_id]);
    await publish(lc);
    assert.ok((await runApprovalCodeExpiry(rawDb)) >= 1);
    const after = await row(lc.id);
    assert.equal(after.crm_status, "withdrawn");
    assert.match(after.withdrawal_reason ?? "", /AE-2026-0102 expired/);
    assert.deepEqual((await outbox(lc.id)).map((o) => o.crm_status), ["Withdrawn"]);
  });

  it("a superseded code withdraws nothing: the live version stays live", async () => {
    const lc = await plainEmail();
    await issueCode(lc, "AE-2026-0103");
    await publish(lc);
    await tdb.run("UPDATE approval_codes SET status = 'superseded', superseded_at = '2026-12-04 00:00:00' WHERE code = 'AE-2026-0103'");
    assert.equal(await sweepInactiveApprovalCodes(rawDb), 0);
    assert.equal((await row(lc.id)).crm_status, "published");
  });

  it("a revoked fragment is withdrawn and its status goes to the fragment receiver", async () => {
    const frag = await approve(await submit("frag_efficacy", "Frag_F-2026-0001"));
    await issueCode(frag, "AE-2026-0104");
    await publish(frag);
    await revokeApprovalCode(rawDb, tenantId, approverId, "AE-2026-0104", REASON);
    assert.equal((await row(frag.id)).crm_status, "withdrawn");
    calls = [];
    await processCrmStatusOutbox(rawDb);
    assert.match(calls.at(-1)!.url, /\/cms\/v1\/email-fragment$/);
    assert.equal(calls.at(-1)!.body.approvalStatus, "Withdrawn");
  });

  it("the sweep catches an email the hooks missed, once", async () => {
    const lc = await plainEmail();
    await issueCode(lc, "AE-2026-0105");
    await publish(lc);
    // Revoked behind the hooks' back (e.g. by a script).
    await tdb.run("UPDATE approval_codes SET status = 'revoked', revocation_reason = 'Withdrawn by script' WHERE code = 'AE-2026-0105'");
    assert.equal(await sweepInactiveApprovalCodes(rawDb), 1);
    assert.equal(await sweepInactiveApprovalCodes(rawDb), 0, "idempotent");
    assert.equal((await row(lc.id)).crm_status, "withdrawn");
    assert.deepEqual((await outbox(lc.id)).map((o) => o.crm_status), ["Withdrawn"]);
  });

  it("a staged test copy is withdrawn with it", async () => {
    await saveTestAddresses(tdb, ["qa@frag.test"], authorId);
    const lc = await plainEmail();
    await issueCode(lc, "AE-2026-0106");
    await stageTemplateInCrm(rawDb, { tenantId, lifecycleId: lc.id, actorId: authorId, baseUrl: "https://cms.example.test" });
    await revokeApprovalCode(rawDb, tenantId, approverId, "AE-2026-0106", REASON);
    const after = await row(lc.id);
    assert.equal(after.crm_status, "withdrawn");
    assert.ok(after.crm_unstaged_at, "the ~TEST copy goes too");
    assert.deepEqual((await outbox(lc.id)).map((o) => o.crm_status), ["Unstaged"]);
  });
});
