import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  buildCrmPayload,
  computeBindingHash,
  submitTemplateForCrmApproval,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";
import { requiredContentFor, saveRequiredContent } from "../src/services/crmEmailRequiredContent.js";
import { getStorageDriver } from "../src/services/storageConfig.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";

// Sprint 6, G3: non-promotional Approved Email (medical information, service mail) with a per-template Consent Check.

describe("Approved Email: non-promotional templates and Consent Check (migration 190)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;
  let lifecycleId: number;

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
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
  });

  const crm = (over: Record<string, unknown> = {}) => ({
    cmsDocumentId: "NP_E-0001", templateName: "MI reply", brand: "B", language: "English", contentType: "non_promotional",
    productSkuCode: "S-1", mlrReference: "MI-1", allowedContentCmsDocumentIds: [], ...over,
  });
  const submit = (over: Record<string, unknown> = {}) => submitTemplateForCrmApproval(tdb, {
    emailTemplateKey: "mi_reply", submittedBy: userId, tenantId, crm: crm(over), reviewBaseUrl: "https://cms.example.test",
  });

  it("follows whatever active document workflow is configured on the content type without requiring fixed MLR stage flags", async () => {
    await tdb.run("UPDATE stages SET is_regulatory_review = 0 WHERE lifecycle_id = ?", [lifecycleId]);
    const lc = await submit({ consentCheck: "not_required" });
    const doc = (await tdb.get<{ lifecycle_id: number }>("SELECT lifecycle_id FROM documents WHERE id = ?", [lc.document_id]))!;
    assert.equal(doc.lifecycle_id, lifecycleId);
  });

  it("submit reviews it as non-promotional material, with the chosen Consent Check on the review copy", async () => {
    const lc = await submit({ consentCheck: "not_required" });
    assert.equal(lc.content_type, "non_promotional");
    assert.equal(lc.consent_check, "not_required");
    const doc = (await tdb.get<{ content_type: string; lifecycle_id: number }>("SELECT content_type, lifecycle_id FROM documents WHERE id = ?", [lc.document_id]))!;
    assert.equal(doc.content_type, "non_promotional");
    assert.equal(doc.lifecycle_id, lifecycleId, "the non-promotional workflow reviews it");
    const asset = (await tdb.get<{ file_path: string }>("SELECT file_path FROM assets WHERE id = ?", [lc.review_asset_id]))!;
    const html = (await (await getStorageDriver(tenantId, tdb)).read(asset.file_path)).toString("utf8");
    assert.match(html, /Non-promotional · consent not required \(an opt-out still blocks it\)/);
  });

  it("the CRM is told Approved Non Promotional and Not Required; the approval binds the choice", async () => {
    const lc = await submit({ consentCheck: "not_required" });
    const file = { subject: "S", bodyText: "B", hash: "h", json: "{}", fields: [], attachments: [], documentNumbers: [], inlineLinks: false, placesDocuments: false };
    const payload = buildCrmPayload(lc, file as never);
    assert.equal(payload.approvalStatus, "Approved Non Promotional");
    assert.equal(payload.consentCheck, "Not Required");
    const window = { validFrom: null, validUntil: null, documentVersions: {} };
    assert.notEqual(
      computeBindingHash(lc, window),
      computeBindingHash({ ...lc, consent_check: "required" } as CrmEmailTemplateLifecycle, window),
      "changing the Consent Check after approval breaks the binding",
    );
  });

  it("required content is scoped: a promotional-only item does not apply to non-promotional email", async () => {
    const isi = await seedLinkedDocument(tdb, "NP_ISI-0001", userId);
    await saveRequiredContent(tdb, { productId: null, kind: "fair_balance", documentId: isi, text: "Fair balance.", actorId: userId });
    await saveRequiredContent(tdb, { productId: null, kind: "isi", documentId: isi, text: "Safety.", actorId: userId, contentScope: "both" });
    assert.deepEqual((await requiredContentFor(tdb, null, "promotional")).map((r) => r.kind).sort(), ["fair_balance", "isi"]);
    assert.deepEqual((await requiredContentFor(tdb, null, "non_promotional")).map((r) => r.kind), ["isi"]);
  });
});
