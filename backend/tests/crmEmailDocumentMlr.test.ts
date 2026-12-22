import "./helpers/loadTestEnv.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { advanceToFinalReview, ensureSimpleCrmWorkflow, type CrmReviewWorkflow } from "./helpers/crmWorkflowFixture.js";
import {
  submitTemplateForCrmApproval,
  CrmEmailTemplateServiceError,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";
import { createDocument, listTransitionCandidates, performTransition, TransitionValidationError } from "../src/services/document.js";
import { getStorageDriver } from "../src/services/storageConfig.js";
import { REVIEW_ASSET_FILE_NAME, reviewDocumentsFor } from "../src/services/crmEmailDocument.js";

// Migration 182: an Approved Email template is MLR-reviewed by the DOCUMENT engine. A submission is a version of a
// review document whose asset is the frozen email; the document workflow's transitions drive the template.

const CRM = {
  cmsDocumentId: "Test_E-0001",
  templateName: "Follow-up email",
  brand: "Glaritus",
  language: "English",
  contentType: "promotional",
  productSkuCode: "GLA-100",
  mlrReference: "MLR-2026-CV-0047",
};
const SIGN = { meaning: "general", statementText: "I approve this email template.", intent: "approve" as const };

describe("Approved Email on the document MLR engine (migration 182)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let creatorId: number;
  let reviewerId: number;
  let wf: CrmReviewWorkflow;

  before(async () => {
    await ensurePgMigrations(pool);
  });
  after(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('AE Pharma', 'ae-pharma') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    // The platform admin has Approved Email on for this tenant.
    await enableCrmEmailFeature(tdb);
    creatorId = (await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'creator@ae.test', 'x', 'Creator', 'active') RETURNING id",
      [tenantId],
    ))!.id;
    reviewerId = (await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'reviewer@ae.test', 'x', 'Reviewer', 'active') RETURNING id",
      [tenantId],
    ))!.id;
    // The creator needs a role for the Draft stage's "Submit" grant; the reviewer holds the MLR review role.
    const creatorRole = (await tdb.get<{ id: number }>("INSERT INTO roles (name, slug) VALUES ('Author', 'author') RETURNING id"))!.id;
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [creatorId, creatorRole]);
    wf = await ensureSimpleCrmWorkflow(tdb, { holders: [reviewerId] });
    await tdb.run(
      `INSERT INTO email_templates (event_type, is_custom, label, subject_template, body_html_template, headline_template, preheader_template, cta_label, enabled)
       VALUES ('rep_followup_call', 1, 'HCP Rep Follow-up', 'Follow-up regarding {{Product Name}}',
               '<p>Dear Dr. {{HCP Name}}, thank you for our meeting.</p>', 'Meeting Follow-up', 'Notes', 'View', 1)`,
    );
  });

  const submit = () =>
    submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: creatorId,
      tenantId,
      crm: CRM,
      reviewBaseUrl: "https://cms.example.test",
    });
  /** The email's claims are linked on its review document before it leaves Draft (CMS-79, as for any promo piece). */
  const linkClaim = async (documentId: number) => {
    const claimId = Number((await tdb.run(
      "INSERT INTO claims (claim_text, claim_type, approval_status, version, created_by) VALUES ('Reduces symptoms in 2 weeks.', 'efficacy', 'approved', 1, ?)",
      [creatorId],
    )).lastInsertRowid);
    await tdb.run("INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [documentId, claimId, creatorId]);
  };
  /** Draft → MLR Review by the creator. */
  const sendToReview = async (documentId: number) => {
    await linkClaim(documentId);
    await performTransition(rawDb, tenantId, creatorId, { documentId, transitionId: wf.submitTransitionId, assignedUserId: reviewerId });
  };
  const lifecycle = async (id: number) =>
    (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [id]))!;
  const stageOf = async (documentId: number) =>
    (await tdb.get<{ current_stage_id: number }>("SELECT current_stage_id FROM documents WHERE id = ?", [documentId]))!.current_stage_id;

  it("submit creates a review document in Draft whose asset is the frozen email", async () => {
    const lc = await submit();
    assert.equal(lc.crm_status, "in_mlr_review");
    assert.ok(lc.document_id, "the submission is linked to a review document");
    const doc = (await tdb.get<{ object_type_id: number; current_version_id: number; title: string }>(
      "SELECT object_type_id, current_version_id, title FROM documents WHERE id = ?",
      [lc.document_id],
    ))!;
    assert.equal(doc.object_type_id, wf.objectTypeId, "reviewed as the tenant's promotional content type");
    assert.equal(doc.current_version_id, lc.document_version_id);
    assert.match(doc.title, /Follow-up email \(Approved Email\)/);
    assert.equal(await stageOf(lc.document_id!), wf.draftStageId);

    const asset = (await tdb.get<{ id: number; file_name: string; mime_type: string; file_path: string; document_version_id: number }>(
      "SELECT id, file_name, mime_type, file_path, document_version_id FROM assets WHERE document_id = ?",
      [lc.document_id],
    ))!;
    assert.equal(asset.id, lc.review_asset_id);
    assert.equal(asset.file_name, REVIEW_ASSET_FILE_NAME);
    assert.equal(asset.mime_type, "text/html");
    assert.equal(asset.document_version_id, lc.document_version_id);
    const bytes = await (await getStorageDriver(tenantId, tdb)).read(asset.file_path);
    const html = bytes.toString("utf8");
    assert.ok(html.includes("thank you for our meeting"), "the reviewers see the email");
    assert.match(html, /^<!DOCTYPE html>/, "a complete document");
    assert.ok(html.includes("Follow-up regarding {{Product Name}}"), "the subject is part of what MLR approves");
    assert.ok(html.includes("version 1"), "the review copy names the submission");

    const review = (await reviewDocumentsFor(tdb, [lc.id])).get(lc.id)!;
    assert.equal(review.documentId, lc.document_id);
    assert.equal(review.stageName, "Draft");
  });

  it("the review document gets the metadata captured at submit; a required field must be filled", async () => {
    await tdb.run(
      "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 'Audience', 'audience', 'text', 1, 1, '{}')",
      [wf.objectTypeId],
    );
    await assert.rejects(
      () => submitTemplateForCrmApproval(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: creatorId, tenantId, crm: CRM }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "review_metadata_invalid"
        && (err.details as { fields?: Record<string, string> })?.fields?.audience === "Audience is required",
    );
    assert.equal(Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM crm_email_template_lifecycle"))!.n), 0, "nothing written");

    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call", submittedBy: creatorId, tenantId, crm: CRM,
      reviewDocument: { title: "Glaritus follow-up email — DE", data: { audience: "Prescribers" } },
    });
    const doc = (await tdb.get<{ title: string; data_json: string }>(
      "SELECT d.title, v.data_json FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = ?",
      [lc.document_id],
    ))!;
    assert.equal(doc.title, "Glaritus follow-up email — DE");
    const data = JSON.parse(doc.data_json) as Record<string, unknown>;
    assert.equal(data.audience, "Prescribers");
    assert.equal(data.content_type, "promotional", "an email's review document is always promotional");
  });

  it("the review document gets the New Document form's details: document type, division, priority, methods of delivery", async () => {
    const division = (await tdb.get<{ id: number }>("INSERT INTO divisions (name, slug, status) VALUES ('Allergy', 'allergy', 'active') RETURNING id"))!.id;
    const email = (await tdb.get<{ id: number }>("INSERT INTO methods_of_delivery (name, slug, status) VALUES ('Email', 'email', 'active') RETURNING id"))!.id;
    await tdb.run("INSERT INTO methods_of_delivery (name, slug, status) VALUES ('Print', 'print', 'active')");
    await assert.rejects(
      () => submitTemplateForCrmApproval(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: creatorId, tenantId, crm: CRM }),
      (err: unknown) => {
        const f = (err as CrmEmailTemplateServiceError).details as { fields?: Record<string, string> };
        return err instanceof CrmEmailTemplateServiceError && err.code === "review_metadata_invalid"
          && !!f?.fields?.__division && !!f?.fields?.__method_ids;
      },
      "division and a method of delivery are required when the tenant has them",
    );
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call", submittedBy: creatorId, tenantId, crm: CRM,
      reviewDocument: { divisionId: division, methodIds: [email], priority: "high" },
    });
    const doc = (await tdb.get<{ division_id: number; priority: string; document_type_id: number; content_type: string }>(
      "SELECT division_id, priority, document_type_id, content_type FROM documents WHERE id = ?", [lc.document_id],
    ))!;
    assert.equal(doc.division_id, division);
    assert.equal(doc.priority, "high");
    assert.equal(doc.content_type, "promotional");
    const emailType = (await tdb.get<{ id: number }>("SELECT id FROM content_taxonomy WHERE type_code = 'email'"))!.id;
    assert.equal(doc.document_type_id, emailType, "the Email document type by default");
    const methods = await tdb.all<{ method_id: number }>("SELECT method_id FROM document_methods_of_delivery WHERE document_id = ?", [lc.document_id]);
    assert.deepEqual(methods.map((m) => Number(m.method_id)), [email]);
  });

  it("the document workflow's approval approves the template and binds it to the frozen email", async () => {
    const lc = await submit();
    await sendToReview(lc.document_id!);
    assert.equal((await lifecycle(lc.id)).crm_status, "in_mlr_review");

    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, {
      documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, comment: "Looks good", signing: SIGN,
    });
    const approved = await lifecycle(lc.id);
    assert.equal(approved.crm_status, "approved");
    assert.equal(approved.approved_by, reviewerId);
    assert.ok(approved.render_hash || approved.approved_render_hash === null, "plain templates keep a null render hash");
    assert.equal(approved.approved_render_hash, approved.render_hash);
    const doc = (await tdb.get<{ approved_at: string | null; expires_at: string | null }>(
      "SELECT approved_at, expires_at FROM documents WHERE id = ?", [lc.document_id],
    ))!;
    assert.ok(doc.approved_at, "the document carries the approval");
    const code = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM approval_codes WHERE document_id = ?", [lc.document_id]);
    assert.equal(Number(code!.n), 1, "the approval code is the document's own");
    assert.ok(approved.valid_until, "validity is capped at the document's expiry");
    assert.ok(Date.parse(approved.valid_until!.replace(" ", "T") + "Z") <= Date.parse(doc.expires_at!) + 1000);
    const esig = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM esignatures WHERE document_id = ?", [lc.document_id]);
    assert.equal(Number(esig!.n), 1, "the approval is e-signed through the document flow");
  });

  it("a published email is live on the Publishing dashboards; withdrawn it is recalled, replaced it is expired", async () => {
    const { syncCrmEmailPublications } = await import("../src/services/crmEmailPublication.js");
    const { getPublishingSummary, getPendingQueue } = await import("../src/services/publishing/publishing-analytics.js");
    await tdb.run(
      "INSERT INTO publishing_channels (channel_code, channel_name, channel_type, output_format) VALUES ('email', 'Mass Email (Head Office)', 'email', 'html'), ('approved_email', 'Approved Email (rep-sent via CRM)', 'crm', 'html')",
    );
    // The audit log is never truncated (ids repeat across runs): only rows from this test count below.
    const auditMark = (await rawDb.get<{ m: number | null }>("SELECT MAX(id) AS m FROM system_audit_log"))?.m ?? 0;
    const lc = await submit();
    await sendToReview(lc.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, {
      documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, comment: "ok", signing: SIGN,
    });
    // Approved, not yet in the CRM: ready to publish, nothing live, and no record.
    assert.equal(await syncCrmEmailPublications(tdb), 0, "an approved email that never reached the CRM gets no record");
    assert.deepEqual((await getPendingQueue(tdb)).map((p) => p.document_id), [lc.document_id]);

    // Salesforce accepted it (what publishApprovedTemplateToCrm records).
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published', crm_template_id = 'a0X1', crm_published_at = '2026-12-12 10:00:00' WHERE id = ?",
      [lc.id],
    );
    assert.equal(await syncCrmEmailPublications(tdb), 1);
    assert.equal(await syncCrmEmailPublications(tdb), 0, "running it again changes nothing");
    const rec = (await tdb.get<{ status: string; published_at: string; approval_code: string | null; metadata: { crm_template_id: string } }>(
      "SELECT status, CAST(published_at AS text) AS published_at, approval_code, metadata FROM publication_records WHERE document_id = ?",
      [lc.document_id],
    ))!;
    assert.equal(rec.status, "active");
    assert.match(rec.published_at, /^2026-12-12 1\d:\d\d:00/, "published at the CRM publish time");
    assert.equal(rec.metadata.crm_template_id, "a0X1");
    const onChannel = await tdb.get<{ channel_code: string }>(
      "SELECT c.channel_code FROM publication_records p JOIN publishing_channels c ON c.id = p.channel_id WHERE p.document_id = ?", [lc.document_id],
    );
    assert.equal(onChannel!.channel_code, "approved_email", "rep-sent Approved Email, not Head Office mass email");
    assert.equal((await getPublishingSummary(tdb)).active, 1, "live on the dashboard");
    assert.equal((await getPendingQueue(tdb)).length, 0, "no longer waiting to be published");

    // Publishing Analytics: reps send it from Salesforce (reported to the CMS), a doctor opens a linked document.
    const { getPerformanceReport } = await import("../src/services/publishing/tracking-service.js");
    const sendLog = (requestId: string, status: string, isTest = 0) => tdb.run(
      "INSERT INTO crm_email_send_log (lifecycle_id, request_id, recipient_email, status, is_test, initiated_at) VALUES (?, ?, 'dr@example.test', ?, ?, '2026-12-12 11:00:00')",
      [lc.id, requestId, status, isTest],
    );
    await sendLog("se-1", "sent");
    await sendLog("se-2", "sent");
    await sendLog("se-3", "failed");
    await sendLog("se-test", "sent", 1);
    const assetId = (await tdb.get<{ review_asset_id: number }>("SELECT review_asset_id FROM crm_email_template_lifecycle WHERE id = ?", [lc.id]))!.review_asset_id;
    const link = await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_view_links (token_hash, request_id, document_id, asset_id, cms_document_id, expires_at)
       VALUES ('h-1', 'se-1', ?, ?, 'DOC-1', '2027-12-31 00:00:00') RETURNING id`,
      [lc.document_id, assetId],
    );
    await tdb.run("INSERT INTO crm_email_view_events (link_id, kind, occurred_at) VALUES (?, 'open', '2026-12-12 12:00:00')", [link!.id]);
    await tdb.run("INSERT INTO crm_email_view_events (link_id, kind, occurred_at) VALUES (?, 'denied', '2026-12-12 12:01:00')", [link!.id]);
    const perf = await getPerformanceReport(tdb);
    assert.equal(perf.overall.deliveries, 2, "two real sends delivered (the failed and the test send are not)");
    assert.equal(perf.overall.clicks, 1, "one document opened from the email");
    assert.equal(perf.overall.click_rate, 0.5);
    assert.deepEqual(perf.by_channel.map((c) => [c.channel, c.deliveries]), [["approved_email", 2]]);
    assert.deepEqual(perf.by_document.map((d) => d.document_id), [lc.document_id]);
    assert.deepEqual(perf.engagement_trend, [{ date: "2026-12-12", deliveries: 2, opens: 0, clicks: 1 }]);
    const inDecember = await getPerformanceReport(tdb, { dateFrom: "2026-12-12T11:30:00Z" });
    assert.equal(inDecember.overall.deliveries, 0, "the date filter applies to CRM activity too");
    assert.equal(inDecember.overall.clicks, 1);

    // Withdrawn from the CRM → a recall on the dashboards.
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'withdrawn', withdrawn_by = ?, withdrawn_at = '2026-12-13 09:00:00', withdrawal_reason = 'Label change' WHERE id = ?",
      [reviewerId, lc.id],
    );
    assert.equal(await syncCrmEmailPublications(tdb), 1);
    const recalled = (await tdb.get<{ status: string; recall_reason: string; recalled_by: number }>(
      "SELECT status, recall_reason, recalled_by FROM publication_records WHERE document_id = ?", [lc.document_id],
    ))!;
    assert.deepEqual(recalled, { status: "recalled", recall_reason: "Label change", recalled_by: reviewerId });
    assert.equal((await getPublishingSummary(tdb)).recalled, 1, "a recall on the dashboard");

    // Replaced by a newer version in the CRM → out of market, not a recall.
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'superseded' WHERE id = ?", [lc.id]);
    assert.equal(await syncCrmEmailPublications(tdb), 1);
    assert.equal((await tdb.get<{ status: string }>("SELECT status FROM publication_records WHERE document_id = ?", [lc.document_id]))!.status, "expired");
    const n = await tdb.get<{ n: number }>("SELECT COUNT(*)::int AS n FROM publication_records WHERE document_id = ?", [lc.document_id]);
    assert.equal(n!.n, 1, "one record per published version");
    // Each change is in the audit trail, on the review document's own trail.
    const { listDocumentAuditTrail } = await import("../src/services/documentAuditTrail.js");
    const trail = (await listDocumentAuditTrail(tdb, tenantId, lc.document_id!)).filter((e) => Number(e.id) > Number(auditMark)).map((e) => e.action);
    for (const action of ["crm_email_publication.active", "crm_email_publication.recalled", "crm_email_publication.expired",
                          "crm_email_template.submitted", "crm_email_template.approved"]) {
      assert.ok(trail.includes(action), `${action} is on the document's audit trail`);
    }
  });

  it("an email without documents is submitted with no MLR reference and takes its own approval code when MLR approves it", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: creatorId,
      tenantId,
      crm: { ...CRM, mlrReference: "", allowedContentCmsDocumentIds: [] },
      sourceDocumentId: null,
      reviewBaseUrl: "https://cms.example.test",
    });
    assert.equal(lc.source_document_id, null);
    assert.equal(lc.mlr_reference || "", "", "no document, so no MLR reference yet");
    await sendToReview(lc.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, {
      documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, comment: "Looks good", signing: SIGN,
    });
    const approved = await lifecycle(lc.id);
    assert.equal(approved.crm_status, "approved");
    const code = (await tdb.get<{ code: string }>("SELECT code FROM approval_codes WHERE document_id = ? AND status = 'active'", [lc.document_id]))!.code;
    assert.equal(approved.mlr_reference, code, "the MLR reference is the email's own approval code");
  });

  it("a send-back returns the template to its creator; the resubmission is a new version of the same document", async () => {
    const v1 = await submit();
    await sendToReview(v1.document_id!);
    await performTransition(rawDb, tenantId, reviewerId, {
      documentId: v1.document_id!, transitionId: wf.sendBackTransitionId, comment: "Fix the subject",
    });
    assert.equal((await lifecycle(v1.id)).crm_status, "returned_to_creator");

    await tdb.run("UPDATE email_templates SET subject_template = 'Your follow-up on {{Product Name}}' WHERE event_type = 'rep_followup_call'");
    const v2 = await submit();
    assert.equal(v2.version, 2);
    assert.equal(v2.crm_status, "in_mlr_review");
    assert.equal(v2.document_id, v1.document_id, "same review document");
    assert.notEqual(v2.document_version_id, v1.document_version_id, "a new document version");
    assert.equal((await lifecycle(v1.id)).crm_status, "superseded");
    const assets = await tdb.all<{ id: number; asset_version: number; root_asset_id: number }>(
      "SELECT id, asset_version, root_asset_id FROM assets WHERE document_id = ? ORDER BY id", [v1.document_id],
    );
    assert.equal(assets.length, 2);
    assert.equal(assets[1].asset_version, 2);
    assert.equal(assets[1].root_asset_id, assets[0].root_asset_id, "one asset family: the viewer shows the history");

    await sendToReview(v2.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: v2.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, { documentId: v2.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    assert.equal((await lifecycle(v2.id)).crm_status, "approved");
  });

  it("version management: a change to an approved email is the next version of its review document; the approved one stays until it is replaced", async () => {
    const { reviewSubmitContext } = await import("../src/services/crmEmailDocument.js");
    const approve = async (documentId: number) => {
      await sendToReview(documentId);
      await advanceToFinalReview(tenantId, wf, { documentId, finalReviewerId: reviewerId });
      await performTransition(rawDb, tenantId, reviewerId, { documentId, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    };
    const v1 = await submit();
    await approve(v1.document_id!);
    assert.equal((await lifecycle(v1.id)).crm_status, "approved");

    // The submit dialog says what the change becomes, and starts from v1's review details.
    const ctx = await reviewSubmitContext(tdb, { emailTemplateKey: "rep_followup_call", objectTypeId: wf.objectTypeId });
    assert.equal(ctx.continuesDocument, null);
    assert.equal(ctx.previousVersion?.documentId, v1.document_id);
    assert.equal(ctx.previousVersion?.emailVersion, 1);

    await tdb.run("UPDATE email_templates SET subject_template = 'New follow-up on {{Product Name}}' WHERE event_type = 'rep_followup_call'");
    const v2 = await submit();
    assert.equal(v2.version, 2);
    assert.notEqual(v2.document_id, v1.document_id, "its own review document, as Restart approval workflow makes");
    const doc2 = (await tdb.get<{ parent_document_id: number | null; version_number: number; restart_reason: string | null }>(
      "SELECT parent_document_id, version_number, restart_reason FROM documents WHERE id = ?", [v2.document_id],
    ))!;
    assert.equal(doc2.parent_document_id, v1.document_id, "in v1's version family");
    assert.equal(doc2.version_number, 2);
    assert.match(doc2.restart_reason ?? "", /Approved Email version 2/);
    assert.equal((await lifecycle(v1.id)).crm_status, "approved", "v1 stays approved while v2 is reviewed");

    // v2 is rejected (sent back and abandoned is the same): v1 is still the approved email.
    await sendToReview(v2.document_id!);
    await performTransition(rawDb, tenantId, reviewerId, { documentId: v2.document_id!, transitionId: wf.sendBackTransitionId, comment: "No" });
    assert.equal((await lifecycle(v1.id)).crm_status, "approved", "a change that is not approved never costs the approved email");

    // Resubmitted and approved: now v1 steps aside, and that is audited.
    await tdb.run("UPDATE email_templates SET subject_template = 'Better follow-up on {{Product Name}}' WHERE event_type = 'rep_followup_call'");
    const v3 = await submit();
    assert.equal(v3.document_id, v2.document_id, "the send-back continues v2's document");
    // The audit log is append-only and never truncated (ids repeat across runs): count only rows from here on.
    const auditMark = (await rawDb.get<{ m: number | null }>("SELECT MAX(id) AS m FROM system_audit_log"))?.m ?? 0;
    await approve(v3.document_id!);
    assert.equal((await lifecycle(v3.id)).crm_status, "approved");
    assert.equal((await lifecycle(v1.id)).crm_status, "superseded");
    const audit = await rawDb.get<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM system_audit_log WHERE action = 'crm_email_template.superseded' AND target_id = ? AND id > ?",
      [v1.id, auditMark],
    );
    assert.equal(audit!.n, 1);
  });

  it("version management: a published email stays live while its next version is reviewed and approved", async () => {
    const v1 = await submit();
    await sendToReview(v1.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: v1.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, { documentId: v1.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published', crm_published_at = '2026-12-12 10:00:00' WHERE id = ?", [v1.id]);

    await tdb.run("UPDATE email_templates SET subject_template = 'New follow-up on {{Product Name}}' WHERE event_type = 'rep_followup_call'");
    const v2 = await submit();
    assert.equal((await lifecycle(v1.id)).crm_status, "published", "no withdraw needed to change a live email");
    await sendToReview(v2.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: v2.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, { documentId: v2.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    assert.equal((await lifecycle(v2.id)).crm_status, "approved");
    assert.equal((await lifecycle(v1.id)).crm_status, "published", "v1 stays live until v2 is published (publish supersedes it)");
  });

  it("an approval is refused (and the document does not move) when the email under review changed", async () => {
    const lc = await submit();
    await sendToReview(lc.document_id!);
    const asset = (await tdb.get<{ file_path: string }>("SELECT file_path FROM assets WHERE id = ?", [lc.review_asset_id]))!;
    await (await getStorageDriver(tenantId, tdb)).write(asset.file_path, Buffer.from("<p>Something else</p>"));

    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await assert.rejects(
      () => performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN }),
      (err: unknown) => err instanceof TransitionValidationError && /changed after it was submitted/.test(err.message),
    );
    assert.equal(await stageOf(lc.document_id!), wf.finalReviewStageId, "the transition rolled back");
    assert.equal((await lifecycle(lc.id)).crm_status, "in_mlr_review");
    const codes = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM approval_codes WHERE document_id = ?", [lc.document_id]);
    assert.equal(Number(codes!.n), 0, "no approval code was issued");
  });

  it("a document approved for a template live in the CRM cannot leave approval until the template is withdrawn", async () => {
    const lc = await submit();
    await sendToReview(lc.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?", [lc.id]);
    const reopen = Number((await tdb.get<{ id: number }>(
      "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type) VALUES (?, ?, ?, 'Reopen', 'send_back') RETURNING id",
      [wf.lifecycleId, wf.approvedStageId, wf.draftStageId],
    ))!.id);
    await assert.rejects(
      () => performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: reopen, comment: "Reopen" }),
      (err: unknown) => err instanceof TransitionValidationError && /Withdraw the template from the CRM first/.test(err.message),
    );
    assert.equal(await stageOf(lc.document_id!), wf.approvedStageId);
  });

  const switchOff = () => tdb.run("UPDATE tenant_crm_oauth_settings SET email_template_enabled = 0");

  it("with Approved Email switched off, a live template never holds its document: it is withdrawn and the CRM is told later", async () => {
    const lc = await submit();
    await sendToReview(lc.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?", [lc.id]);
    await switchOff();
    const reopen = Number((await tdb.get<{ id: number }>(
      "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type) VALUES (?, ?, ?, 'Reopen', 'send_back') RETURNING id",
      [wf.lifecycleId, wf.approvedStageId, wf.draftStageId],
    ))!.id);
    await performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: reopen, comment: "Reopen" });
    assert.equal(await stageOf(lc.document_id!), wf.draftStageId);
    assert.equal((await lifecycle(lc.id)).crm_status, "withdrawn");
    const queued = await tdb.get<{ state: string }>("SELECT state FROM crm_email_status_outbox WHERE lifecycle_id = ? AND crm_status = 'Withdrawn'", [lc.id]);
    assert.equal(queued?.state, "pending", "waits until the function is on again");
  });

  it("with Approved Email switched off, the document is approved without any CRM approval", async () => {
    const lc = await submit();
    await sendToReview(lc.document_id!);
    await switchOff();
    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    assert.equal(await stageOf(lc.document_id!), wf.approvedStageId);
    assert.equal((await lifecycle(lc.id)).crm_status, "returned_to_creator");
    const told = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM in_app_notifications WHERE type = 'crm_email_review' AND message LIKE '%publish%'");
    assert.equal(Number(told!.n), 0);
  });

  it("documents with no email template are untouched", async () => {
    const plain = await createDocument(rawDb, tenantId, creatorId, { objectTypeId: wf.objectTypeId, title: "Leave piece", document_type_id: null, data: {} });
    await tdb.run(
      "INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, asset_version, storage_provider, uploaded_by) VALUES (?, 'a.pdf', 'application/pdf', 'x/a.pdf', 10, 1, 'local', ?)",
      [plain.documentId, creatorId],
    );
    await sendToReview(plain.documentId);
    assert.equal(await stageOf(plain.documentId), wf.reviewStageId);
    const linked = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM crm_email_template_lifecycle");
    assert.equal(Number(linked!.n), 0);
  });

  it("a tenant with no active MLR workflow for promotional material cannot submit, and nothing is written", async () => {
    await tdb.run("UPDATE lifecycles SET is_active = 0");
    await assert.rejects(submit, (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "review_workflow_missing");
    const rows = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM crm_email_template_lifecycle");
    assert.equal(Number(rows!.n), 0);
  });

  // ---------------------------------------------------------------- sprint 3: review controls & standard document parity

  it("uses any active document workflow configured on the content type without requiring separate M/L/R stages", async () => {
    // Drop the Legal review flag and turn Medical into an all-in-one review stage — allowed just like normal documents.
    await tdb.run("UPDATE stages SET is_legal_review = 0 WHERE lifecycle_id = ?", [wf.lifecycleId]);
    await tdb.run("UPDATE stages SET is_legal_review = 1 WHERE id = ?", [wf.reviewStageId]);

    const lc = await submit();
    assert.equal(lc.crm_status, "in_mlr_review");
    await sendToReview(lc.document_id!);
    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await performTransition(rawDb, tenantId, reviewerId, {
      documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN,
    });
    assert.equal((await lifecycle(lc.id)).crm_status, "approved");
  });

  it("allows one user (e.g. tenant admin / initiator holding roles) to review and approve all stages without distinct-decider restriction", async () => {
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [creatorId, wf.roleId]);
    const lc = await submit();
    const docRow = (await tdb.get<{ brand_id: number | null; category_id: number | null; division_id: number | null }>(
      "SELECT brand_id, category_id, division_id FROM documents WHERE id = ?",
      [lc.document_id!],
    ))!;

    const medCandidates = await listTransitionCandidates(tdb, docRow, wf.roleId);
    assert.equal(medCandidates.some((c) => c.id === creatorId), true, "holder appears as candidate like normal documents");

    await sendToReview(lc.document_id!);
    await performTransition(rawDb, tenantId, creatorId, {
      documentId: lc.document_id!, transitionId: wf.medicalToLegalTransitionId, assignedUserId: creatorId,
    });
    const legalCandidates = await listTransitionCandidates(tdb, docRow, wf.roleId);
    assert.equal(legalCandidates.some((c) => c.id === creatorId), true, "prior reviewer is not excluded from subsequent stages");

    await performTransition(rawDb, tenantId, creatorId, {
      documentId: lc.document_id!, transitionId: wf.legalToRegulatoryTransitionId, assignedUserId: creatorId,
    });
    await performTransition(rawDb, tenantId, creatorId, {
      documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: creatorId, signing: SIGN,
    });
    assert.equal((await lifecycle(lc.id)).crm_status, "approved");
  });

  it("P1-2: open review comments block the approval until they are resolved or marked won't fix", async () => {
    const lc = await submit();
    await sendToReview(lc.document_id!);
    const note = Number((await tdb.get<{ id: number }>(
      "INSERT INTO annotations (asset_id, x, y, comment, status, author_id) VALUES (?, 0.1, 0.1, 'Fix the claim wording', 'open', ?) RETURNING id",
      [lc.review_asset_id, reviewerId],
    ))!.id);
    await advanceToFinalReview(tenantId, wf, { documentId: lc.document_id!, finalReviewerId: reviewerId });
    await assert.rejects(
      () => performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN }),
      (err: unknown) => err instanceof TransitionValidationError && /1 review comment is still open/.test(err.message),
    );
    assert.equal((await lifecycle(lc.id)).crm_status, "in_mlr_review");
    await tdb.run("UPDATE annotations SET status = 'wont_fix' WHERE id = ?", [note]);
    await performTransition(rawDb, tenantId, reviewerId, { documentId: lc.document_id!, transitionId: wf.approveTransitionId, assignedUserId: reviewerId, signing: SIGN });
    assert.equal((await lifecycle(lc.id)).crm_status, "approved");
  });
});
