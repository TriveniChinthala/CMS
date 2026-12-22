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
  computeBindingHash,
  publishApprovedTemplateToCrm,
  pushLifecycleStatusToCrm,
  resolveCmsDocumentId,
  submitTemplateForCrmApproval,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { fragmentEndpointFrom, sweepFragmentSlots, validateFragmentSlot } from "../src/services/crmEmailFragments.js";
import { stageTemplateInCrm, saveTestAddresses } from "../src/services/crmEmailStaging.js";
import { saveRequiredContent } from "../src/services/crmEmailRequiredContent.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";

// Sprint 7, G1 part 1: Approved Email fragments and the template's fragment slot (migration 193).

describe("Approved Email: fragments and the template fragment slot (migration 193)", () => {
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

  it("a fragment is about exactly one product, has no slot and no rep fields, and is numbered apart", async () => {
    await assert.rejects(submit("frag_efficacy", "Frag_F-2026-0001", { productId: null, productName: null, productCode: null }), (e) => code(e) === "invalid_crm_metadata");
    await assert.rejects(
      submit("frag_efficacy", "Frag_F-2026-0001", { fields: [{ key: "note", type: "text", label: "Note", maxLength: 50 }] }),
      (e) => code(e) === "invalid_crm_metadata" || code(e) === "unsupported_tokens",
    );
    await tdb.run("UPDATE email_templates SET body_html_template = '<p>x</p>{{insertEmailFragments}}' WHERE event_type = 'frag_dosing'");
    await assert.rejects(submit("frag_dosing", "Frag_F-2026-0002"), (e) => code(e) === "unsupported_tokens");
    const lc = await submit("frag_efficacy", "Frag_F-2026-0001");
    assert.equal(lc.crm_kind, "fragment");
    assert.equal(lc.fragment_slot_json ?? null, null);
    const year = new Date().getUTCFullYear();
    await tdb.run("UPDATE crm_email_template_lifecycle SET cms_document_id = ? WHERE id = ?", [`Frag_F-${year}-0001`, lc.id]);
    assert.equal(await resolveCmsDocumentId(tdb, tenantId, { emailTemplateKey: "frag_new", sourceDocumentNumber: "Frag_D-2026-0001", kind: "fragment" }), `Frag_F-${year}-0002`);
    assert.equal(await resolveCmsDocumentId(tdb, tenantId, { emailTemplateKey: "email_new", sourceDocumentNumber: "Frag_D-2026-0001" }), `Frag_E-${year}-0001`, "emails keep their own numbers");
  });

  it("required content stays in the template: a fragment is not checked for it, a template still is (D-7)", async () => {
    const isi = await seedLinkedDocument(tdb, "Frag_ISI-0001", authorId);
    await saveRequiredContent(tdb, { productId: null, kind: "isi", documentId: isi, text: "Do not use in children.", actorId: authorId, contentScope: "both" });
    const frag = await submit("frag_efficacy", "Frag_F-2026-0001");
    assert.equal(frag.crm_status, "in_mlr_review", "a fragment never carries required content");
    await assert.rejects(submit("email_plain", "Frag_E-2026-0001"), (e) => code(e) === "mandatory_content_missing");
  });

  it("a template slot gets the default settings (0–3, own product), and only with a {{insertEmailFragments}} slot", async () => {
    const slotted = await submit("email_with_slot", "Frag_E-2026-0001");
    assert.deepEqual(JSON.parse(slotted.fragment_slot_json!), { min: 0, max: 3, restrictToProduct: true, allowedFragmentCmsDocumentIds: [] });
    const plain = await submit("email_plain", "Frag_E-2026-0002", { fragmentSlot: { min: 1, max: 2 } });
    assert.equal(plain.fragment_slot_json ?? null, null, "settings without a slot are not kept");
    await tdb.run("UPDATE email_templates SET body_html_template = '{{insertEmailFragments}}<p>x</p>{{insertEmailFragments}}' WHERE event_type = 'email_plain'");
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'withdrawn' WHERE email_template_key = 'email_plain'");
    await assert.rejects(submit("email_plain", "Frag_E-2026-0002"), (e) => code(e) === "unsupported_tokens", "one slot per email");
  });

  it("slot settings are validated, and the allow-list takes approved fragments of the email's product only", async () => {
    assert.throws(() => validateFragmentSlot({ min: 3, max: 2 }), (e: unknown) => code(e) === "invalid_crm_metadata");
    assert.throws(() => validateFragmentSlot({ max: 6 }), (e: unknown) => code(e) === "invalid_crm_metadata");
    assert.throws(() => validateFragmentSlot({ max: 0 }), (e: unknown) => code(e) === "invalid_crm_metadata");
    await assert.rejects(
      submit("email_with_slot", "Frag_E-2026-0001", { fragmentSlot: { allowedFragmentCmsDocumentIds: ["Frag_F-2026-0001"] } }),
      (e) => code(e) === "invalid_crm_metadata",
      "not an approved fragment yet",
    );
    await approve(await submit("frag_efficacy", "Frag_F-2026-0001"));
    await approve(await submit("frag_other", "Frag_F-2026-0003", { productId: productB, productName: "Prod B", productCode: "PRODB", productSkuCode: "PRODB" }));
    await assert.rejects(
      submit("email_with_slot", "Frag_E-2026-0001", { fragmentSlot: { allowedFragmentCmsDocumentIds: ["Frag_F-2026-0001", "Frag_F-2026-0003"] } }),
      (e) => code(e) === "invalid_crm_metadata",
      "another product's fragment, with the slot restricted",
    );
    const open = await submit("email_with_slot", "Frag_E-2026-0001", {
      fragmentSlot: { min: 1, max: 2, restrictToProduct: false, allowedFragmentCmsDocumentIds: ["Frag_F-2026-0003", "Frag_F-2026-0001"] },
    });
    assert.deepEqual(JSON.parse(open.fragment_slot_json!), { min: 1, max: 2, restrictToProduct: false, allowedFragmentCmsDocumentIds: ["Frag_F-2026-0001", "Frag_F-2026-0003"] });
  });

  it("the approval binds the slot settings, and the template push carries them", async () => {
    const lc = await submit("email_with_slot", "Frag_E-2026-0001");
    const window = { validFrom: null, validUntil: null, documentVersions: {} };
    assert.notEqual(
      computeBindingHash(lc, window),
      computeBindingHash({ ...lc, fragment_slot_json: JSON.stringify({ min: 0, max: 5, restrictToProduct: true, allowedFragmentCmsDocumentIds: [] }) }, window),
      "widening the slot after approval breaks the binding",
    );
    assert.deepEqual(buildCrmPayload(lc, file as never).fragmentSlot, { min: 0, max: 3, restrictToProduct: true, allowedFragmentCmsDocumentIds: [] });
    const plain = await submit("email_plain", "Frag_E-2026-0002");
    assert.equal(buildCrmPayload(plain, file as never).fragmentSlot, undefined, "no slot, no settings");
    assert.equal(computeBindingHash(plain, window), computeBindingHash({ ...plain, crm_kind: "template", fragment_slot_json: null }, window), "earlier approvals keep their hash");
  });

  it("a published fragment goes to the fragment receiver, never as a sendable template", async () => {
    const lc = await approve(await submit("frag_efficacy", "Frag_F-2026-0001"));
    const published = await publish(lc);
    assert.equal(published.crm_status, "published");
    const push = calls.at(-1)!;
    assert.match(push.url, /\/cms\/v1\/email-fragment$/);
    assert.equal(push.body.cmsDocumentId, "Frag_F-2026-0001");
    assert.equal(push.body.fragmentName, "Frag_F-2026-0001");
    assert.equal(push.body.productCode, "PRODA");
    assert.equal(push.body.contentType, "non_promotional");
    assert.ok(push.body.contentHash, "hash-checked like a template");
    for (const k of ["subject", "templateName", "fragmentSlot", "sender", "consentCheck"]) assert.equal(push.body[k], undefined, `no ${k} on a fragment`);
    // A withdrawal reaches the same receiver.
    await pushLifecycleStatusToCrm(tdb, published, "Withdrawn");
    assert.match(calls.at(-1)!.url, /\/cms\/v1\/email-fragment$/);
    assert.deepEqual(calls.at(-1)!.body, { cmsDocumentId: "Frag_F-2026-0001", fragmentName: "Frag_F-2026-0001", approvalStatus: "Withdrawn", version: "1.0" });
  });

  it("an org whose template URL does not show where the fragment receiver is refuses to guess", async () => {
    assert.equal(fragmentEndpointFrom({}, "https://x.my.salesforce.com/services/apexrest/cms/v1/email-template"), "https://x.my.salesforce.com/services/apexrest/cms/v1/email-fragment");
    assert.equal(fragmentEndpointFrom({ email_fragment: "https://x/frag" }, "https://x/other"), "https://x/frag");
    assert.equal(fragmentEndpointFrom({}, "https://x.example/custom/receiver"), "");
    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_api_url = 'https://sf.mock/custom/receiver'");
    const lc = await approve(await submit("frag_efficacy", "Frag_F-2026-0001"));
    await assert.rejects(publish(lc), (e) => code(e) === "crm_not_configured");
    assert.equal(calls.length, 0, "nothing was sent to the template URL");
  });

  it("a fragment is not staged on its own", async () => {
    await saveTestAddresses(tdb, ["qa@frag.test"], authorId);
    const lc = await submit("frag_efficacy", "Frag_F-2026-0001");
    await assert.rejects(stageTemplateInCrm(rawDb, { tenantId, lifecycleId: lc.id, actorId: authorId, baseUrl: "https://cms.example.test" }), (e) => code(e) === "not_stageable");
  });

  it("a template whose slot needs a fragment but has none usable is flagged once, and cleared when one is back", async () => {
    const email = await approve(await submit("email_with_slot", "Frag_E-2026-0001", { fragmentSlot: { min: 1, max: 2 } }));
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?", [email.id]);
    const notes = async () => Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM in_app_notifications WHERE message LIKE '%needs at least 1 email fragment%'"))!.n);
    assert.equal(await sweepFragmentSlots(tdb), 1);
    assert.equal(await sweepFragmentSlots(tdb), 0, "told once");
    assert.ok((await notes()) >= 1, "the owner is told");
    const frag = await approve(await submit("frag_efficacy", "Frag_F-2026-0001"));
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?", [frag.id]);
    await sweepFragmentSlots(tdb);
    const row = (await tdb.get<{ fragment_slot_alerted_at: string | null }>("SELECT fragment_slot_alerted_at FROM crm_email_template_lifecycle WHERE id = ?", [email.id]))!;
    assert.equal(row.fragment_slot_alerted_at, null, "usable again: cleared");
  });
});
