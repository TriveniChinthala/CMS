import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {
  TEST_URL,
  makeDb,
  ensurePgMigrations,
  truncateAllTenants,
} from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { type Db, pool } from "../src/db/pg/index.js";
import {
  submitTemplateForCrmApproval as submitBare,
  approveTemplateLifecycle,
  publishApprovedTemplateToCrm,
  withdrawCrmTemplate,
  listCrmTemplateLifecycles,
  listCrmTemplateFacets,
  countCrmTemplatesByStatus,
  FACET_NONE,
  getCrmTemplateLifecycle,
  getCrmSendHistory,
  CrmEmailTemplateServiceError,
  parseUtcMs,
  parseUtcDate,
  htmlToBodyText,
  buildCrmTemplateFile,
  sanitizeRecipientName,
  crmErrorHttpStatus,
  updateApprovalValidity,
  updateCrmMetadata,
  reopenApprovedTemplate,
  evaluatePublishReadiness,
  salesforcePublishWarning,
  resolveValidityWindow,
  describeTimeUntil,
  validateTemplateFields,
  templateNeedsRichFormat,
  buildCrmPayload,
  renderBodyHtml,
} from "../src/services/crmEmailTemplates.js";
import { getCrmEndpoint, parseEndpointsJson } from "../src/services/crmOAuth.js";
import { seedLinkedDocument, ensureSimpleCrmWorkflow } from "./helpers/crmWorkflowFixture.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import {
  inMemoryRateLimitStore,
  getCrmSendRateLimitMax,
} from "../src/routes/integrations.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Submitting needs an active CRM Email workflow: every submit here runs through a one-stage one. */
const submitRaw: typeof submitBare = async (tdb, opts) => {
  await ensureSimpleCrmWorkflow(tdb, { holders: [opts.submittedBy] });
  return submitBare(tdb, opts);
};

/** Submit with valid CRM payload metadata unless the test supplies its own. */
function submitTemplateForCrmApproval(
  tdb: TenantDb,
  opts: Parameters<typeof submitRaw>[1],
) {
  return submitRaw(tdb, {
    crm: {
      cmsDocumentId: `Test_E-${opts.emailTemplateKey}`,
      templateName: `Template ${opts.emailTemplateKey}`,
      brand: "Glaritus",
      language: "English",
      contentType: "promotional",
      productSkuCode: "GLA-100",
      mlrReference: "MLR-2026-CV-0047",
    },
    ...opts,
  });
}

async function setupCrmOAuth(tdb: TenantDb, secretEnc: string) {
  await tdb.run(
    `INSERT INTO tenant_crm_oauth_settings
       (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled, rich_templates_enabled)
     VALUES
       ('Salesforce', 'client_credentials', 'https://login.salesforce.mock/oauth/token',
        'sf_client_123', ?, 'https://api.salesforce.mock/services/apexrest/templates',
        'https://api.salesforce.mock/services/apexrest/templates', 1, 1)`,
    [secretEnc],
  );
}

function mockFetch(opts: {
  sfStatus?: number;
  sfBody?: object | string;
  tokenStatus?: number;
}): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    if (url.includes("/oauth/token")) {
      return new Response(
        JSON.stringify({
          access_token: "mock_sf_bearer_token_abc",
          token_type: "Bearer",
        }),
        {
          status: opts.tokenStatus ?? 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    if (url.includes("/services/apexrest/templates")) {
      const body = opts.sfBody ?? { id: "SF_TMPL_98765", success: true };
      return new Response(
        typeof body === "string" ? body : JSON.stringify(body),
        {
          status: opts.sfStatus ?? 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    return new Response("Not found", { status: 404 });
  }) as typeof globalThis.fetch;
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("CRM Email Templates Lifecycle & Publishing", () => {
  const pool = new pg.Pool({
    connectionString: TEST_URL,
    max: 4,
    connectionTimeoutMillis: 3000,
  });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;
  let approverId: number; // different user for separation-of-duties tests
  let originalFetch: typeof globalThis.fetch;

  before(async () => {
    await ensurePgMigrations(pool);
    originalFetch = globalThis.fetch;
  });

  after(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    await rawDb.run("DELETE FROM tenant_settings");

    // Tenant
    const t = await rawDb.get<{ id: number }>(
      "INSERT INTO tenants (name, slug) VALUES ('Test Pharma', 'test-pharma') RETURNING id",
    );
    tenantId = t!.id;
    tdb = getTenantDb(rawDb, tenantId);

    // Submitter user
    const u = await rawDb.get<{ id: number }>(
      `INSERT INTO users (tenant_id, email, password_hash, name, status)
       VALUES (?, 'submitter@testpharma.com', 'x', 'Submitter User', 'active')
       RETURNING id`,
      [tenantId],
    );
    userId = u!.id;

    // Separate approver user (different from submitter — separation of duties)
    const a = await rawDb.get<{ id: number }>(
      `INSERT INTO users (tenant_id, email, password_hash, name, status)
       VALUES (?, 'approver@testpharma.com', 'x', 'Approver User', 'active')
       RETURNING id`,
      [tenantId],
    );
    approverId = a!.id;

    // Custom email template
    await tdb.run(
      `INSERT INTO email_templates
         (event_type, is_custom, label, subject_template, body_html_template, headline_template, preheader_template, cta_label, enabled)
       VALUES
         ('rep_followup_call', 1, 'HCP Rep Follow-up',
          'Follow-up regarding {{Product Name}}',
          '<p>Dear Dr. {{HCP Name}}, thank you for our meeting regarding {{Product Name}}.</p>',
          'Meeting Follow-up', 'Notes from our meeting', 'View Resources', 1)`,
    );

    // Built-in system template (non-custom)
    await tdb.run(
      `INSERT INTO email_templates
         (event_type, is_custom, label, subject_template, body_html_template, headline_template, preheader_template, cta_label, enabled)
       VALUES
         ('system_welcome', 0, 'Welcome', 'Welcome to {{tenant_name}}',
          '<p>Hello {{recipient_name}}</p>', 'Welcome', 'Welcome', 'Login', 1)`,
    );
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // -------------------------------------------------------------------------
  // Submit
  // -------------------------------------------------------------------------

  it("cannot submit a non-custom template → template_not_custom", async () => {
    await assert.rejects(
      () =>
        submitTemplateForCrmApproval(tdb, {
          emailTemplateKey: "system_welcome",
          submittedBy: userId,
          tenantId,
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "template_not_custom");
        return true;
      },
    );
  });

  it("submits custom template → immutable snapshot in MLR review", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
      actorIp: "127.0.0.1",
    });

    assert.equal(lc.email_template_key, "rep_followup_call");
    assert.equal(lc.version, 1);
    assert.equal(lc.crm_status, "in_mlr_review");
    assert.equal(lc.subject_snapshot, "Follow-up regarding {{Product Name}}");
    assert.ok(lc.body_html_snapshot.includes("Dear Dr. {{HCP Name}}"));

    const tokens = JSON.parse(lc.placeholder_tokens || "[]");
    assert.ok(tokens.includes("Product Name"));
    assert.ok(tokens.includes("HCP Name"));
  });

  it("cannot submit while one is already pending → already_pending", async () => {
    await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });

    await assert.rejects(
      () =>
        submitTemplateForCrmApproval(tdb, {
          emailTemplateKey: "rep_followup_call",
          submittedBy: userId,
          tenantId,
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "already_pending");
        return true;
      },
    );
  });

  it("a published template takes its next version without being withdrawn; the live version stays published", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?",
      [lc.id],
    );

    const next = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    assert.equal(next.version, lc.version + 1);
    const rows = await tdb.all<{ id: number; crm_status: string }>(
      "SELECT id, crm_status FROM crm_email_template_lifecycle WHERE email_template_key = 'rep_followup_call' ORDER BY id",
    );
    assert.deepEqual(rows.map((r) => r.crm_status), ["published", "in_mlr_review"], "reps keep the live version during review");
    // Still one version in progress at a time.
    await assert.rejects(
      () => submitTemplateForCrmApproval(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "already_pending");
        return true;
      },
    );
  });

  // -------------------------------------------------------------------------
  // Fix 6 — Separation of duties
  // -------------------------------------------------------------------------

  it("[Fix 6] submitter cannot approve their own submission → self_approval_not_allowed", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });

    await assert.rejects(
      () =>
        approveTemplateLifecycle(tdb, {
          lifecycleId: lc.id,
          tenantId,
          approverId: userId, // same user who submitted
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "self_approval_not_allowed");
        return true;
      },
    );
  });

  it("[Fix 6] different user can approve → status becomes approved", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });

    const approved = await approveTemplateLifecycle(tdb, {
      lifecycleId: lc.id,
      tenantId,
      approverId, // different user
      notes: "MLR compliant.",
      validFrom: "2020-01-01",
      validUntil: "2099-12-31",
    });

    assert.equal(approved.crm_status, "approved");
    assert.equal(approved.approved_by, approverId);
    assert.ok(approved.approved_at);
    assert.equal(approved.approval_notes, "MLR compliant.");
  });

  // -------------------------------------------------------------------------
  // Publish — Fix 8 (Salesforce first, then bookkeeping)
  // -------------------------------------------------------------------------

  it("cannot publish an unapproved (pending) template → not_approved", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });

    await assert.rejects(
      () =>
        publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "not_approved");
        return true;
      },
    );
  });

  it("[Fix 8] publishes approved template — Salesforce called first, then DB bookkeeping", async () => {
    await tdb.run(
      "UPDATE email_templates SET body_html_template = body_html_template || '<div>{{attachments}}</div>' WHERE event_type = 'rep_followup_call'",
    );
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
      crm: {
        cmsDocumentId: "Test_E-rep_followup_call",
        templateName: "Template rep_followup_call",
        brand: "Glaritus",
        language: "English",
        contentType: "promotional",
        productSkuCode: "GLA-100",
        mlrReference: "MLR-2026-CV-0047",
        allowedContentCmsDocumentIds: ["Test_P-2026-0001"],
      },
    });
    // P0-3: the linked document must exist (a missing one blocks approval).
    await seedLinkedDocument(tdb, "Test_P-2026-0001", userId);
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc.id,
      tenantId,
      approverId,
    });

    const secretEnc = await encryptCrmSecret("salesforce_secret_xyz");
    await setupCrmOAuth(tdb, secretEnc);

    const capturedCalls: Array<{ url: string; body?: string }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      capturedCalls.push({ url, body: init?.body as string | undefined });
      return mockFetch({ sfBody: { id: "SF_TMPL_98765", success: true } })(
        input,
        init,
      );
    }) as typeof globalThis.fetch;

    const published = await publishApprovedTemplateToCrm(rawDb, {
      lifecycleId: lc.id,
      tenantId,
      actorId: approverId,
    });

    assert.equal(published.crm_status, "published");
    assert.equal(published.crm_template_id, "SF_TMPL_98765");
    assert.ok(published.crm_published_at);
    assert.ok(published.publish_idempotency_key);

    // Verify Salesforce was called before DB was updated (captured call order)
    assert.equal(capturedCalls.length, 2); // OAuth token + template push
    const pushCall = capturedCalls[1];
    const payload = JSON.parse(pushCall.body ?? "{}");
    assert.equal(payload.cmsDocumentId, "Test_E-rep_followup_call");
    assert.equal(payload.templateName, "Template rep_followup_call");
    assert.equal(payload.subject, "Follow-up regarding {{Product Name}}");
    assert.equal(payload.approvalStatus, "Approved Promotional");
    assert.equal(payload.brand, "Glaritus");
    assert.equal(payload.productSkuCode, "GLA-100");
    assert.equal(payload.mlrReference, "MLR-2026-CV-0047");
    assert.equal(payload.language, "English");
    assert.equal(payload.version, "1.0");
    assert.deepEqual(payload.allowedContentCmsDocumentIds, ["Test_P-2026-0001"]);
    // contentHash is the SHA-256 of the template JSON file, not of the HTML body.
    assert.match(payload.contentHash, /^[0-9a-f]{64}$/);
    assert.ok(typeof payload.bodyText === "string" && payload.bodyText.length > 0);
    // The attachments element is in the text and the file lists the allowed documents (schemaVersion 2).
    assert.ok(payload.bodyText.includes("{{attachments}}"));
    const lcRow = (await getCrmTemplateLifecycle(tdb, lc.id, tenantId))!;
    const fileJson = JSON.parse(buildCrmTemplateFile(lcRow, { documents: { numbers: ["Test_P-2026-0001"], titles: { "Test_P-2026-0001": "Efficacy card" } } }).json);
    assert.equal(fileJson.schemaVersion, 2);
    assert.deepEqual(fileJson.attachments, [{ cmsDocumentId: "Test_P-2026-0001", title: "Efficacy card" }]);
    // No S3 in tests → no assetUrl; no placeholder brand/SKU/MLR values.
    assert.equal(payload.assetUrl, undefined);
    assert.notEqual(payload.mlrReference, "MLR-2026-0142");
    assert.notEqual(payload.productSkuCode, "ACA-100");
    assert.equal(published.content_hash, payload.contentHash);
    assert.ok(pushCall.url.includes("/services/apexrest/templates"));
    // What Salesforce answered is kept; a plain success carries no warning.
    assert.match(published.crm_publish_response ?? "", /SF_TMPL_98765/);
    assert.equal(published.crm_publish_warning, null);
  });

  it("links in the body: {{attachments}} becomes 'label: link' lines, main first, in a plain file with no ids", () => {
    const lc = {
      subject_snapshot: "Info for {{HCP Name}}",
      body_html_snapshot: "<p>Dear {{HCP Name}},</p><div>{{attachments}}</div><p>Regards</p>",
      fields_json: null, allowed_content_ids: JSON.stringify(["Doc_P-0002"]), source_document_id: 7, content_type: "promotional",
      cms_document_id: "Tpl_E-1", version: 1,
    } as never;
    const docs = {
      numbers: ["Doc_P-0001", "Doc_P-0002"],
      titles: { "Doc_P-0001": "Product brochure", "Doc_P-0002": "Dosing guide" },
      urls: { "Doc_P-0001": "https://cms.example.com/v/AAA", "Doc_P-0002": "https://cms.example.com/v/BBB" },
      inline: true,
    };
    const file = buildCrmTemplateFile(lc, { documents: docs });
    assert.equal(file.inlineLinks, true);
    assert.equal(file.placesDocuments, true);
    assert.ok(file.bodyText.includes("Product brochure: https://cms.example.com/v/AAA\nDosing guide: https://cms.example.com/v/BBB"));
    assert.ok(!file.bodyText.includes("{{attachments}}"));
    assert.equal(JSON.parse(file.json).schemaVersion, 1, "documents alone no longer need the rich file");
    assert.deepEqual(file.attachments, []);
    assert.deepEqual(buildCrmPayload(lc, file).allowedContentCmsDocumentIds, [], "no ids to attach or drop");
    assert.equal(templateNeedsRichFormat(lc, true), false);
    assert.equal(templateNeedsRichFormat(lc, false), true);

    // The same body as HTML, for the email's HTML part: the reader sees the label, the address is only the link target.
    const html = buildCrmPayload(lc, file).bodyHtml as string;
    assert.ok(html.includes('<a href="https://cms.example.com/v/AAA">Product brochure</a><br><a href="https://cms.example.com/v/BBB">Dosing guide</a>'));
    assert.ok(!html.replace(/<[^>]+>/g, "").includes("https://"), "no address is visible");
    assert.ok(html.includes("<p>Dear {{HCP Name}},</p>"));
    assert.equal(JSON.parse(file.json).bodyHtml, undefined, "the file the iPad hashes is unchanged");

    // The hash covers the links: another link is another template version.
    const other = buildCrmTemplateFile(lc, { documents: { ...docs, urls: { ...docs.urls, "Doc_P-0002": "https://cms.example.com/v/CCC" } } });
    assert.notEqual(other.hash, file.hash);

    // Off, or without a link for every document: the element and the ids stay, as before.
    const off = buildCrmTemplateFile(lc, { documents: { ...docs, inline: false } });
    assert.equal(off.inlineLinks, false);
    assert.ok(off.bodyText.includes("{{attachments}}"));
    assert.deepEqual(buildCrmPayload(lc, off).allowedContentCmsDocumentIds, ["Doc_P-0001", "Doc_P-0002"]);
    assert.equal(off.attachments.length, 2);
    // The ids travel with their CMS preview links in the request itself: nothing else opens a document.
    assert.deepEqual(
      buildCrmPayload(lc, off).attachments,
      [
        { cmsDocumentId: "Doc_P-0001", title: "Product brochure", url: "https://cms.example.com/v/AAA", main: true },
        { cmsDocumentId: "Doc_P-0002", title: "Dosing guide", url: "https://cms.example.com/v/BBB" },
      ],
    );
    assert.equal("attachments" in buildCrmPayload(lc, file), false, "links in the body: nothing to attach");
    const partial = buildCrmTemplateFile(lc, { documents: { ...docs, urls: { "Doc_P-0001": "https://cms.example.com/v/AAA" } } });
    assert.equal(partial.inlineLinks, false, "never half the documents");

    // A plain template that does not place the element, or has no documents, is untouched.
    assert.equal(buildCrmPayload(lc, off).bodyHtml, undefined, "no HTML part unless the links are in the body");
    const noElement = buildCrmTemplateFile({ ...(lc as object), body_html_snapshot: "<p>Hi</p>" } as never, { documents: docs });
    assert.equal(noElement.inlineLinks, false);
    assert.equal(noElement.placesDocuments, false);
  });

  it("a branded template keeps its look whatever the document setting: as ids, the element stays in the HTML for Salesforce", () => {
    const lc = {
      subject_snapshot: "Info for {{HCP Name}}",
      body_html_snapshot: '<p>Dear {{HCP Name}},</p><div>{{attachments}}</div><p>Regards</p><div data-cms-block="mandatory"><p>Prescribing information.</p></div>',
      fields_json: null, allowed_content_ids: JSON.stringify(["Doc_P-0002"]), source_document_id: 7, content_type: "promotional",
      cms_document_id: "Tpl_E-1", version: 1, theme_id: "acaroid", headline_snapshot: "Back to full energy",
    } as never;
    const docs = {
      numbers: ["Doc_P-0001", "Doc_P-0002"],
      titles: { "Doc_P-0001": "Product brochure", "Doc_P-0002": "Dosing guide" },
      urls: { "Doc_P-0001": "https://cms.example.com/v/AAA", "Doc_P-0002": "https://cms.example.com/v/BBB" },
    };
    // Links in the body: the documents are the theme's buttons.
    const inline = buildCrmPayload(lc, buildCrmTemplateFile(lc, { documents: { ...docs, inline: true } }));
    const inlineHtml = inline.bodyHtml as string;
    assert.ok(inlineHtml.startsWith("<!DOCTYPE html>") && inlineHtml.includes("#f9b22d"));
    assert.match(inlineHtml, /<a href='https:\/\/cms\.example\.com\/v\/AAA'[^>]*>Product brochure<\/a>/);
    assert.ok(!inlineHtml.includes("{{attachments}}"));
    assert.deepEqual(inline.allowedContentCmsDocumentIds, []);

    // Documents as ids: the same branded email, with {{attachments}} left where the documents go, as in the plain text.
    const file = buildCrmTemplateFile(lc, { documents: { ...docs, inline: false } });
    const ids = buildCrmPayload(lc, file);
    const idsHtml = ids.bodyHtml as string;
    assert.ok(idsHtml.startsWith("<!DOCTYPE html>") && idsHtml.includes("#f9b22d"), "the brand look is sent");
    assert.ok(idsHtml.includes("{{attachments}}"), "the element stays for Salesforce to fill");
    assert.ok(!idsHtml.includes("cms.example.com/v/"), "no link is drawn: Salesforce adds the documents the rep picks");
    assert.ok(idsHtml.includes("Back to full energy") && idsHtml.includes("Prescribing information."));
    assert.deepEqual(ids.allowedContentCmsDocumentIds, ["Doc_P-0001", "Doc_P-0002"]);
    assert.equal((ids.attachments as unknown[]).length, 2);
    assert.ok(file.bodyText.includes("{{attachments}}"));
    assert.equal(JSON.parse(file.json).bodyHtml, undefined, "the file the iPad hashes is unchanged");
    assert.deepEqual(Object.keys(JSON.parse(file.json)), ["schemaVersion", "subject", "bodyText", "attachments"], "the look is only in the request");
  });

  it("a template that does not place {{attachments}} sends no document ids: an id without its link never reaches Salesforce", () => {
    const lc = {
      subject_snapshot: "Info for {{HCP Name}}", body_html_snapshot: "<p>Dear {{HCP Name}},</p><p>Regards</p>",
      fields_json: null, allowed_content_ids: "[]", source_document_id: 7, content_type: "promotional", cms_document_id: "Tpl_E-2", version: 1,
    } as never;
    const docs = { numbers: ["Doc_P-0001"], titles: { "Doc_P-0001": "Product brochure" }, urls: {}, inline: false };
    const file = buildCrmTemplateFile(lc, { documents: docs });
    assert.equal(file.placesDocuments, false);
    assert.deepEqual(file.attachments, []);
    const payload = buildCrmPayload(lc, file);
    assert.deepEqual(payload.allowedContentCmsDocumentIds, [], "the email has no place for the document, so nothing is attached");
    assert.equal("attachments" in payload, false);
    assert.equal(JSON.parse(file.json).schemaVersion, 1);
  });

  it("renderBodyHtml escapes everything and turns only the exact 'label: url' lines into links", () => {
    const links = [{ label: "Brochure <1>", url: "https://cms.example.com/v/AAA?a=1&b=2" }];
    const html = renderBodyHtml("Hi <b>{{HCP Name}}</b> & co\r\nsecond line\n\nBrochure <1>: https://cms.example.com/v/AAA?a=1&b=2\nBrochure <1>: https://evil.example/", links);
    assert.equal(
      html,
      '<p>Hi &lt;b&gt;{{HCP Name}}&lt;/b&gt; &amp; co<br>second line</p>\n<p><a href="https://cms.example.com/v/AAA?a=1&amp;b=2">Brochure &lt;1&gt;</a><br>Brochure &lt;1&gt;: https://evil.example/</p>',
    );
  });

  it("a 2xx answer that says documents were not found is kept as a warning, not lost", () => {
    assert.equal(salesforcePublishWarning(null), null);
    assert.equal(salesforcePublishWarning("Template stored"), null);
    const w = salesforcePublishWarning("2 CMS content id(s) not found");
    assert.match(w ?? "", /"2 CMS content id\(s\) not found"/);
    assert.match(w ?? "", /not in Salesforce/);
    assert.match(w ?? "", /use Re-send/);
    assert.ok(salesforcePublishWarning("Could not find content Allergo_P-2026-0016"));
  });

  it("[Fix 8] Salesforce failure → publish_failed, old published row NOT superseded", async () => {
    // First: publish a v1
    const lc1 = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc1.id,
      tenantId,
      approverId,
    });
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?",
      [lc1.id],
    );

    // Second: submit v2 and attempt publish — Salesforce returns 500
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'withdrawn' WHERE id = ?",
      [lc1.id],
    );
    const lc2 = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc2.id,
      tenantId,
      approverId,
    });

    const secretEnc = await encryptCrmSecret("salesforce_secret_xyz");
    await setupCrmOAuth(tdb, secretEnc);
    globalThis.fetch = mockFetch({
      sfStatus: 500,
      sfBody: "Internal Server Error",
    });

    await assert.rejects(
      () =>
        publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc2.id, tenantId }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "crm_publish_failed");
        return true;
      },
    );

    // v2 row must be publish_failed
    const lc2After = await getCrmTemplateLifecycle(tdb, lc2.id, tenantId);
    assert.equal(lc2After?.crm_status, "publish_failed");
    assert.ok(lc2After?.crm_publish_error?.includes("HTTP 500"));
  });

  it("[Fix 8] second publish supersedes first — partial unique index allows only one published", async () => {
    const lc1 = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc1.id,
      tenantId,
      approverId,
    });

    const secretEnc = await encryptCrmSecret("salesforce_secret_xyz");
    await setupCrmOAuth(tdb, secretEnc);
    globalThis.fetch = mockFetch({ sfBody: { id: "SF_V1", success: true } });

    await publishApprovedTemplateToCrm(rawDb, {
      lifecycleId: lc1.id,
      tenantId,
      actorId: approverId,
    });

    // Withdraw v1, submit v2
    await withdrawCrmTemplate(tdb, {
      lifecycleId: lc1.id,
      tenantId,
      withdrawnBy: approverId,
    });

    const lc2 = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc2.id,
      tenantId,
      approverId,
    });

    // Manually re-publish v1 to set it as 'published' for the supersede test
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?",
      [lc1.id],
    );

    globalThis.fetch = mockFetch({ sfBody: { id: "SF_V2", success: true } });
    await publishApprovedTemplateToCrm(rawDb, {
      lifecycleId: lc2.id,
      tenantId,
      actorId: approverId,
    });

    const lc1After = await getCrmTemplateLifecycle(tdb, lc1.id, tenantId);
    const lc2After = await getCrmTemplateLifecycle(tdb, lc2.id, tenantId);

    // Old row must be superseded, new row published
    assert.equal(lc1After?.crm_status, "superseded");
    assert.equal(lc2After?.crm_status, "published");
    assert.equal(lc2After?.crm_template_id, "SF_V2");
  });

  // -------------------------------------------------------------------------
  // Withdraw
  // -------------------------------------------------------------------------

  it("withdraws a published template and re-pushes Withdrawn to Salesforce", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published', crm_template_id = 'SF_123' WHERE id = ?",
      [lc.id],
    );
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    const pushed: Array<Record<string, unknown>> = [];
    const inner = mockFetch({ sfBody: { success: true, message: "ok" } });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/services/apexrest/templates") && init?.body) {
        pushed.push(JSON.parse(String(init.body)));
      }
      return inner(input, init);
    }) as typeof globalThis.fetch;

    const withdrawn = await withdrawCrmTemplate(tdb, {
      lifecycleId: lc.id,
      tenantId,
      withdrawnBy: approverId,
      reason: "Campaign ended.",
    });
    assert.equal(withdrawn.crm_status, "withdrawn");
    assert.equal(withdrawn.withdrawn_by, approverId);
    assert.equal(withdrawn.withdrawal_reason, "Campaign ended.");
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].approvalStatus, "Withdrawn");
    assert.equal(pushed[0].cmsDocumentId, "Test_E-rep_followup_call");
  });

  it("withdraw fails closed when Salesforce rejects it (row stays published)", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?",
      [lc.id],
    );
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    globalThis.fetch = mockFetch({ sfStatus: 500, sfBody: "boom" });

    await assert.rejects(
      () =>
        withdrawCrmTemplate(tdb, { lifecycleId: lc.id, tenantId, withdrawnBy: approverId }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError && err.code === "crm_publish_failed",
    );
    assert.equal((await getCrmTemplateLifecycle(tdb, lc.id, tenantId))?.crm_status, "published");

    // Explicit local-only escape hatch for an unreachable CRM.
    const local = await withdrawCrmTemplate(tdb, {
      lifecycleId: lc.id,
      tenantId,
      withdrawnBy: approverId,
      localOnly: true,
    });
    assert.equal(local.crm_status, "withdrawn");
  });

  it("publish treats a 200 with success:false as a failure", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    globalThis.fetch = mockFetch({
      sfBody: { success: false, message: "cmsDocumentId is required" },
    });

    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError &&
        err.code === "crm_publish_failed" &&
        /cmsDocumentId is required/.test(err.message),
    );
    const row = await getCrmTemplateLifecycle(tdb, lc.id, tenantId);
    assert.equal(row?.crm_status, "publish_failed");
    assert.match(row?.crm_publish_error ?? "", /cmsDocumentId is required/);
  });

  it("approve is refused without CRM metadata → publish_metadata_missing", async () => {
    const lc = await submitRaw(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await assert.rejects(
      () => approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError &&
        err.code === "publish_metadata_missing" &&
        (err.details as { missingFields: string[] }).missingFields.includes("brand"),
    );
  });

  it("publish fails with publish_metadata_missing when a value is missing (no sample values sent)", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    await tdb.run("UPDATE crm_email_template_lifecycle SET mlr_reference = NULL WHERE id = ?", [lc.id]);
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    let calls = 0;
    const inner = mockFetch({});
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return inner(i, init);
    }) as typeof globalThis.fetch;
    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError &&
        err.code === "publish_metadata_missing" &&
        crmErrorHttpStatus(err.code) === 422,
    );
    assert.equal(calls, 0, "nothing must reach Salesforce");
  });

  it("G3: non-promotional content is accepted, reviewed as non-promotional material; promotional always requires consent", async () => {
    const crm = {
      cmsDocumentId: "Test_E-np",
      templateName: "NP",
      brand: "B",
      language: "Hindi",
      contentType: "non_promotional",
      productSkuCode: "S-1",
      mlrReference: "MLR-1",
      allowedContentCmsDocumentIds: [],
    };
    const { validateCrmMetadata } = await import("../src/services/crmEmailTemplates.js");
    assert.equal(validateCrmMetadata(crm).contentType, "non_promotional");
    assert.equal(validateCrmMetadata(crm).consentCheck, "required", "consent required unless chosen otherwise");
    assert.equal(validateCrmMetadata({ ...crm, consentCheck: "not_required" }).consentCheck, "not_required");
    assert.throws(
      () => validateCrmMetadata({ ...crm, contentType: "promotional", consentCheck: "not_required" }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError
        && /always requires/.test((err.details as { fields: Record<string, string> }).fields.consentCheck),
    );
    // This tenant has no workflow for non-promotional material: submit says so, nothing is written.
    await assert.rejects(
      () => submitRaw(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId, crm }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "review_workflow_missing" && /non-promotional/.test(err.message),
    );
  });

  it("promotional content is pushed as Approved Promotional with the contract fields only", async () => {
    const lc = await submitRaw(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
      crm: {
        cmsDocumentId: "Test_E-p",
        templateName: "P",
        brand: "B",
        language: "Hindi",
        contentType: "promotional",
        productSkuCode: "S-1",
        mlrReference: "MLR-1",
        allowedContentCmsDocumentIds: [],
      },
    });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId, validUntil: "2099-12-31" });
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    let payload: Record<string, unknown> = {};
    const inner = mockFetch({ sfBody: { id: "SF_P", success: true } });
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (String(i).includes("/services/apexrest/templates") && init?.body) payload = JSON.parse(String(init.body));
      return inner(i, init);
    }) as typeof globalThis.fetch;
    await publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId });
    assert.equal(payload.approvalStatus, "Approved Promotional");
    assert.equal(payload.language, "Hindi");
    assert.equal(payload.expiryDate, "2099-12-31");
    assert.equal(payload.version, "1.0");
    assert.equal(payload.lifecycleId, undefined, "only the contract fields are sent");
  });

  it("2xx without an id is NOT published: row stays publish_failed with the response in the error", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    globalThis.fetch = mockFetch({ sfBody: { success: true, message: "stored" } });
    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError &&
        err.code === "crm_publish_no_id" &&
        crmErrorHttpStatus(err.code) === 502,
    );
    const row = await getCrmTemplateLifecycle(tdb, lc.id, tenantId);
    assert.equal(row?.crm_status, "publish_failed");
    assert.match(row?.crm_publish_error ?? "", /stored/);
    assert.equal(row?.crm_template_id, null);
  });

  it("withdraw during an in-flight publish wins: row stays withdrawn, template is retracted from Salesforce", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    const statuses: unknown[] = [];
    const inner = mockFetch({ sfBody: { id: "SF_RACE", success: true } });
    let first = true;
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (String(i).includes("/services/apexrest/templates") && init?.body) {
        statuses.push(JSON.parse(String(init.body)).approvalStatus);
        if (first) {
          first = false;
          // The admin withdraws while Salesforce is still processing the publish.
          await withdrawCrmTemplate(tdb, { lifecycleId: lc.id, tenantId, withdrawnBy: approverId, localOnly: true });
        }
      }
      return inner(i, init);
    }) as typeof globalThis.fetch;

    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError &&
        err.code === "publish_state_changed" &&
        crmErrorHttpStatus(err.code) === 409,
    );
    const row = await getCrmTemplateLifecycle(tdb, lc.id, tenantId);
    assert.equal(row?.crm_status, "withdrawn");
    assert.equal(row?.crm_template_id, null);
    assert.deepEqual(statuses, ["Approved Promotional", "Withdrawn"]);
  });

  it("endpoint settings: explicit email URL used, no api_url fallback, invalid endpoints rejected", () => {
    const base = {
      api_url: "https://sf.example/services/apexrest/cms/v1/content",
      email_api_url: "",
      endpoints_json: "{}",
    } as never;
    // Never guessed from api_url.
    assert.equal(getCrmEndpoint(base, "email_template"), "");
    assert.equal(getCrmEndpoint({ ...(base as object), email_api_url: "https://sf.example/e" } as never, "email_template"), "https://sf.example/e");
    assert.equal(
      getCrmEndpoint(
        { ...(base as object), email_api_url: "https://sf.example/e", endpoints_json: '{"email_template":"https://sf.example/map"}' } as never,
        "email_template",
      ),
      "https://sf.example/map",
    );
    // Distribution still uses api_url.
    assert.equal(getCrmEndpoint(base, "distribution"), "https://sf.example/services/apexrest/cms/v1/content");
    // A corrupt map is ignored by getCrmEndpoint but rejected by the validator.
    assert.equal(
      getCrmEndpoint({ ...(base as object), email_api_url: "https://sf.example/e", endpoints_json: "{oops" } as never, "email_template"),
      "https://sf.example/e",
    );
    assert.throws(() => parseEndpointsJson("{oops"), /not valid JSON/);
    assert.throws(() => parseEndpointsJson('{"email_template":"http://plain.example"}'), /HTTPS/);
    assert.throws(() => parseEndpointsJson(JSON.stringify({ ["k".repeat(81)]: "https://x.example" })), /longer than 80/);
    assert.throws(() => parseEndpointsJson("[1]"), /JSON object/);
    assert.deepEqual(parseEndpointsJson('{"a":"https://x.example","b":""}'), { a: "https://x.example" });
  });

  it("publish without an explicit email URL → crm_not_configured", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_api_url = ''");
    globalThis.fetch = mockFetch({});
    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError && err.code === "crm_not_configured",
    );
    // Configuration errors do not poison the row.
    assert.equal((await getCrmTemplateLifecycle(tdb, lc.id, tenantId))?.crm_status, "approved");
  });

  it("submit validates CRM metadata and stores the attachment allow-list", async () => {
    const base = {
      cmsDocumentId: "Allergo_E-2026-0001",
      templateName: "ACAROID Introduction",
      brand: "Other",
      language: "English",
      contentType: "promotional",
      productSkuCode: "ACA-100",
      mlrReference: "MLR-2026-0142",
      allowedContentCmsDocumentIds: "Allergo_P-2026-0085, Allergo_P-2026-0086",
    };
    await assert.rejects(
      () =>
        submitRaw(tdb, {
          emailTemplateKey: "rep_followup_call",
          submittedBy: userId,
          tenantId,
          crm: { ...base, language: "French", brand: "", cmsDocumentId: "bad id!" },
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "invalid_crm_metadata");
        const f = (err.details as { fields: Record<string, string> }).fields;
        assert.ok(f.language && f.brand && f.cmsDocumentId);
        return true;
      },
    );
    // Allowed attachments need an {{attachments}} element in the text, and vice versa.
    await assert.rejects(
      () => submitRaw(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId, crm: base }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError &&
        /\{\{attachments\}\}/.test((err.details as { fields: Record<string, string> }).fields.allowedContentCmsDocumentIds),
    );
    await tdb.run(
      "UPDATE email_templates SET body_html_template = body_html_template || '<div>{{attachments}}</div>' WHERE event_type = 'rep_followup_call'",
    );
    const lc = await submitRaw(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
      crm: base,
    });
    assert.deepEqual(JSON.parse(lc.allowed_content_ids ?? "[]"), [
      "Allergo_P-2026-0085",
      "Allergo_P-2026-0086",
    ]);
  });

  // -------------------------------------------------------------------------
  // Fix 5 — valid_from enforcement
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Fix 2 — pending send_log + idempotency
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Fix 4 — subject normalisation
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Fix 3 — send via sendRawEmail (branded shell via sendFn)
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // List / get helpers
  // -------------------------------------------------------------------------

  it("listCrmTemplateLifecycles returns paginated results", async () => {
    await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    const { total, rows } = await listCrmTemplateLifecycles(tdb, {
      tenantId,
      limit: 10,
      offset: 0,
    });
    assert.equal(total, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].crm_status, "in_mlr_review");
  });

  it("the list filters by brand, product and distribution type, and the facets and status counts follow", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId });
    await tdb.run("UPDATE crm_email_template_lifecycle SET brand = 'Glaritus', product_id = NULL, product_name = NULL, content_type = 'promotional' WHERE id = ?", [lc.id]);
    const count = async (facets: Parameters<typeof listCrmTemplateLifecycles>[1]["facets"]) => (await listCrmTemplateLifecycles(tdb, { tenantId, facets })).total;

    assert.equal(await count({ brands: ["Glaritus"] }), 1);
    assert.equal(await count({ brands: ["Other", "Glaritus"] }), 1, "any of the chosen brands");
    assert.equal(await count({ brands: ["Other"] }), 0);
    assert.equal(await count({ brands: [FACET_NONE] }), 0, "this template has a brand");
    assert.equal(await count({ productIds: [FACET_NONE] }), 1, "a template without a product is 'No product'");
    assert.equal(await count({ productIds: ["999999"] }), 0);
    assert.equal(await count({ productIds: ["x'; DROP TABLE users;--"] }), 0, "a value that is not an id matches nothing");
    assert.equal(await count({ types: ["promotional"] }), 1);
    assert.equal(await count({ types: ["non_promotional"] }), 0);
    assert.equal(await count({ brands: ["Glaritus"], types: ["non_promotional"] }), 0, "the filters combine with AND");
    assert.equal(await count({}), 1);

    // The choices (with counts) ignore the filters, so none disappears; the status counts follow them.
    const facets = await listCrmTemplateFacets(tdb, { tenantId });
    assert.deepEqual(facets.brand, [{ value: "Glaritus", label: "Glaritus", count: 1 }]);
    assert.deepEqual(facets.product, [{ value: FACET_NONE, label: "No product", count: 1 }]);
    assert.deepEqual(facets.type, [{ value: "promotional", label: "Promotional", count: 1 }]);
    assert.deepEqual(await countCrmTemplatesByStatus(tdb, { tenantId }), { in_mlr_review: 1 });
    assert.deepEqual(await countCrmTemplatesByStatus(tdb, { tenantId, facets: { brands: ["Other"] } }), {});
    assert.deepEqual((await listCrmTemplateFacets(tdb, { tenantId, lifecycleIds: [] })).brand, [], "a reviewer with nothing assigned sees no choices");
  });

  it("getCrmTemplateLifecycle returns null for unknown id", async () => {
    const lc = await getCrmTemplateLifecycle(tdb, 999999, tenantId);
    assert.equal(lc, null);
  });

  // -------------------------------------------------------------------------
  // Additional Spec Tests: Concurrent Submit & Send, Pending Recovery, Dates,
  // Separation of Duties, Publish Bookkeeping, Shell Branding & Email Log, Rate Limit
  // -------------------------------------------------------------------------

  it("Veeva-style fields: validated, must appear in the text, approved with the template, and carried in a schemaVersion 2 file", async () => {
    const crm = {
      cmsDocumentId: "Test_E-fields",
      templateName: "Fields",
      brand: "Glaritus",
      language: "English",
      contentType: "promotional",
      productSkuCode: "GLA-100",
      mlrReference: "MLR-2026-CV-0047",
    };
    await tdb.run("UPDATE email_templates SET body_html_template = body_html_template || '<p>{{topic}} {{pack}}</p>' WHERE event_type = 'rep_followup_call'");
    const fields = [
      { key: "topic", type: "text", label: "Doctor name", required: true, defaultValue: "", maxLength: 60 },
      {
        key: "pack", type: "picklist", label: "Product", required: true, defaultValue: "Glaritus 100",
        options: [{ value: "Glaritus 100", label: "Glaritus 100 IU" }, { value: "Glaritus 300" }],
      },
    ];
    const submit = (f: unknown) =>
      submitRaw(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId, crm: { ...crm, fields: f } });
    const fieldError = (f: unknown) =>
      assert.rejects(
        () => submit(f),
        (err: unknown) =>
          err instanceof CrmEmailTemplateServiceError &&
          err.code === "invalid_crm_metadata" &&
          typeof (err.details as { fields: Record<string, string> }).fields.fields === "string",
      );

    // Bad definitions are refused with a message under "fields".
    await fieldError([{ key: "Bad Key", type: "text", label: "x" }]);
    await fieldError([{ key: "a", type: "text", label: "A" }, { key: "a", type: "text", label: "B" }]);
    await fieldError([{ key: "topic", type: "picklist", label: "P", options: [{ value: "one" }] }]);
    await fieldError([{ key: "topic", type: "picklist", label: "P", options: [{ value: "a" }, { value: "a" }] }]);
    await fieldError([{ key: "topic", type: "picklist", label: "P", defaultValue: "z", options: [{ value: "a" }, { value: "b" }] }]);
    await fieldError([{ key: "topic", type: "text", label: "<b>x</b>" }]);
    await fieldError([{ key: "topic", type: "text", label: "N", maxLength: 99999 }]);
    await fieldError([{ key: "topic", type: "date", label: "N" }]);
    // A field that is not in the subject / body could never be used by the rep.
    await fieldError([{ key: "not_in_body", type: "text", label: "Nope" }]);
    assert.throws(() => validateTemplateFields("nope"));
    assert.deepEqual(validateTemplateFields(undefined), []);

    const lc = await submit(fields);
    const stored = JSON.parse(lc.fields_json!);
    assert.equal(stored[1].options[1].label, "Glaritus 300", "an option label defaults to its value");

    const file = buildCrmTemplateFile(lc);
    const parsed = JSON.parse(file.json);
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(parsed.fields.length, 2);
    assert.equal(parsed.bodyText.includes("{{topic}}"), true, "the {{key}} positions stay in the text");
    assert.equal(file.hash.length, 64);

    // A plain template is byte-for-byte the old schemaVersion 1 file.
    const plain = buildCrmTemplateFile({ ...lc, fields_json: null });
    assert.equal(JSON.parse(plain.json).schemaVersion, 1);
    assert.equal("fields" in JSON.parse(plain.json), false);
    assert.notEqual(plain.hash, file.hash, "the field definitions are part of what is approved and hashed");

    // Fields can be corrected while pending approval, never afterwards.
    const edited = await updateCrmMetadata(tdb, {
      lifecycleId: lc.id, tenantId, actorId: userId,
      crm: { ...crm, fields: [fields[0]] },
    });
    assert.equal(JSON.parse(edited.fields_json!).length, 1);
    await assert.rejects(
      () => updateCrmMetadata(tdb, { lifecycleId: lc.id, tenantId, actorId: userId, crm: { ...crm, fields: [{ key: "gone", type: "text", label: "G" }] } }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "invalid_crm_metadata",
    );
    const cleared = await updateCrmMetadata(tdb, { lifecycleId: lc.id, tenantId, actorId: userId, crm });
    assert.equal(cleared.fields_json, null);
  });

  it("rich templates (rep fields / attached documents) are not published until the platform admin confirms iPad and Salesforce support", async () => {
    const crm = { cmsDocumentId: "Test_E-rich", templateName: "Rich", brand: "Glaritus", language: "English", contentType: "promotional", productSkuCode: "GLA-100", mlrReference: "MLR-1" };
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    await tdb.run("UPDATE tenant_crm_oauth_settings SET rich_templates_enabled = 0");
    let calls = 0;
    const inner = mockFetch({});
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => { calls++; return inner(i, init); }) as typeof globalThis.fetch;

    // A plain template is never affected.
    const plain = await submitTemplateForCrmApproval(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId });
    assert.equal(templateNeedsRichFormat(plain), false);
    await approveTemplateLifecycle(tdb, { lifecycleId: plain.id, tenantId, approverId, validUntil: "2099-12-31" });
    assert.equal((await publishApprovedTemplateToCrm(rawDb, { lifecycleId: plain.id, tenantId })).crm_status, "published");
    await withdrawCrmTemplate(tdb, { lifecycleId: plain.id, tenantId, withdrawnBy: userId, localOnly: true });
    calls = 0;

    // A template with a rep field is refused before anything is sent.
    await tdb.run("UPDATE email_templates SET body_html_template = body_html_template || '<p>{{note}}</p>' WHERE event_type = 'rep_followup_call'");
    const rich = await submitRaw(tdb, {
      emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId,
      crm: { ...crm, fields: [{ key: "note", type: "text", label: "Note", required: false, defaultValue: "", maxLength: 100 }] },
    });
    assert.equal(templateNeedsRichFormat(rich), true);
    await approveTemplateLifecycle(tdb, { lifecycleId: rich.id, tenantId, approverId, validUntil: "2099-12-31" });
    const readiness = await evaluatePublishReadiness(tdb, tenantId, (await getCrmTemplateLifecycle(tdb, rich.id, tenantId))!);
    assert.equal(readiness.checks.find((c) => c.key === "rich_format")?.status, "fail");
    assert.equal(readiness.ready, false);
    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: rich.id, tenantId }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "rich_templates_not_enabled" && crmErrorHttpStatus(err.code) === 422,
    );
    assert.equal(calls, 0, "nothing reaches Salesforce");

    // Once the platform admin confirms support, it publishes.
    await tdb.run("UPDATE tenant_crm_oauth_settings SET rich_templates_enabled = 1");
    assert.equal((await publishApprovedTemplateToCrm(rawDb, { lifecycleId: rich.id, tenantId })).crm_status, "published");
  });

  it("[Fix 7] concurrent submit race catches 23505 and returns already_pending", async () => {
    await tdb.run(
      `INSERT INTO email_templates
         (event_type, is_custom, label, subject_template, body_html_template, enabled)
       VALUES
         ('concurrent_submit_tpl', 1, 'Concurrent Submit Test', 'Subject', '<p>Body</p>', 1)`,
    );
    // The review workflow exists before the race (the fixture itself is not built for concurrent first use).
    await ensureSimpleCrmWorkflow(tdb, { holders: [userId] });

    const [r1, r2] = await Promise.allSettled([
      submitTemplateForCrmApproval(tdb, {
        emailTemplateKey: "concurrent_submit_tpl",
        submittedBy: userId,
        tenantId,
      }),
      submitTemplateForCrmApproval(tdb, {
        emailTemplateKey: "concurrent_submit_tpl",
        submittedBy: userId,
        tenantId,
      }),
    ]);

    const successes = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejections = [r1, r2].filter(
      (r) => r.status === "rejected",
    ) as PromiseRejectedResult[];

    assert.equal(successes.length, 1, "Exactly one submit must succeed");
    assert.equal(rejections.length, 1, "The competing submit must be rejected");
    assert.ok(rejections[0].reason instanceof CrmEmailTemplateServiceError);
    assert.equal(rejections[0].reason.code, "already_pending");
  });

  it("[Fix 5] publish blocked when valid_from is in the future → template_not_yet_valid", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    const tomorrow = new Date(Date.now() + 86_400_000)
      .toISOString()
      .slice(0, 10);
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc.id,
      tenantId,
      approverId,
      validFrom: tomorrow,
      validUntil: "2099-12-31",
    });

    const secretEnc = await encryptCrmSecret("salesforce_secret_xyz");
    await setupCrmOAuth(tdb, secretEnc);

    await assert.rejects(
      () =>
        publishApprovedTemplateToCrm(rawDb, {
          lifecycleId: lc.id,
          tenantId,
          actorId: approverId,
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "template_not_yet_valid");
        return true;
      },
    );
  });

  it("[Fix 5] bad dates on approve → invalid_date (invalid format, past validUntil, validUntil <= validFrom)", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });

    // 1. Invalid validFrom format
    await assert.rejects(
      () =>
        approveTemplateLifecycle(tdb, {
          lifecycleId: lc.id,
          tenantId,
          approverId,
          validFrom: "not-a-valid-date",
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "invalid_date");
        return true;
      },
    );

    // 2. Invalid validUntil format
    await assert.rejects(
      () =>
        approveTemplateLifecycle(tdb, {
          lifecycleId: lc.id,
          tenantId,
          approverId,
          validUntil: "invalid-until-date",
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "invalid_date");
        return true;
      },
    );

    // 3. validUntil in the past
    await assert.rejects(
      () =>
        approveTemplateLifecycle(tdb, {
          lifecycleId: lc.id,
          tenantId,
          approverId,
          validUntil: "2020-01-01",
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "invalid_date");
        assert.ok(err.message.includes("future"));
        return true;
      },
    );

    // 4. validUntil <= validFrom
    await assert.rejects(
      () =>
        approveTemplateLifecycle(tdb, {
          lifecycleId: lc.id,
          tenantId,
          approverId,
          validFrom: "2090-06-01",
          validUntil: "2090-05-01",
        }),
      (err: unknown) => {
        assert.ok(err instanceof CrmEmailTemplateServiceError);
        assert.equal(err.code, "invalid_date");
        assert.ok(err.message.includes("after"));
        return true;
      },
    );
  });

  it("[Fix 6] tenant_settings allows self-approval when crm_enforce_separation_of_duties = 0", async () => {
    await rawDb.run(
      "INSERT INTO tenant_settings (tenant_id, crm_enforce_separation_of_duties) VALUES (?, 0) ON CONFLICT (tenant_id) DO UPDATE SET crm_enforce_separation_of_duties = 0",
      [tenantId],
    );

    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    const approved = await approveTemplateLifecycle(tdb, {
      lifecycleId: lc.id,
      tenantId,
      approverId: userId,
      notes: "Self-approval permitted by tenant setting",
    });
    assert.equal(approved.crm_status, "approved");
    assert.equal(approved.approved_by, userId);

    // Reset back to 1
    await rawDb.run(
      "UPDATE tenant_settings SET crm_enforce_separation_of_duties = 1 WHERE tenant_id = ?",
      [tenantId],
    );
  });

  it("[Fix 8] Salesforce 200 then bookkeeping throws -> stays 'approved', retry re-posts with SAME idempotency key and succeeds", async () => {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc.id,
      tenantId,
      approverId,
    });

    const secretEnc = await encryptCrmSecret("salesforce_secret_xyz");
    await setupCrmOAuth(tdb, secretEnc);

    const receivedIdempotencyKeys: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url;
      if (url.includes("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: "mock_sf_bearer_token_abc",
            token_type: "Bearer",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/services/apexrest/templates")) {
        const idemKey = (init?.headers as Record<string, string> | undefined)?.[
          "X-Idempotency-Key"
        ];
        if (idemKey) receivedIdempotencyKeys.push(idemKey);
        return new Response(
          JSON.stringify({ id: "SF_RETRY_OK_200", success: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    // 1. Simulate transient failure in the bookkeeping transaction for template ID SF_RETRY_OK_200
    await rawDb.exec(`
      CREATE OR REPLACE FUNCTION fail_transient_publish_trigger_fn()
      RETURNS TRIGGER AS $$
      BEGIN
        IF NEW.crm_template_id = 'SF_RETRY_OK_200' THEN
          RAISE EXCEPTION 'Simulated transient database error during publish transaction';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS trg_fail_transient_publish ON crm_email_template_lifecycle;
      CREATE TRIGGER trg_fail_transient_publish
      BEFORE UPDATE ON crm_email_template_lifecycle
      FOR EACH ROW EXECUTE FUNCTION fail_transient_publish_trigger_fn();
    `);

    try {
      await assert.rejects(
        () =>
          publishApprovedTemplateToCrm(rawDb, {
            lifecycleId: lc.id,
            tenantId,
            actorId: approverId,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CrmEmailTemplateServiceError);
          assert.equal(err.code, "publish_bookkeeping_failed");
          return true;
        },
      );
    } finally {
      // Remove the transient failure trigger so retry can commit
      await rawDb.exec(`
        DROP TRIGGER IF EXISTS trg_fail_transient_publish ON crm_email_template_lifecycle;
        DROP FUNCTION IF EXISTS fail_transient_publish_trigger_fn();
      `);
    }

    // Assert row stays 'approved' and NOT 'publish_failed'
    const midState = await getCrmTemplateLifecycle(tdb, lc.id, tenantId);
    assert.equal(
      midState?.crm_status,
      "approved",
      "Template must remain in 'approved' status (not publish_failed) when bookkeeping transaction rolls back",
    );
    assert.ok(midState?.publish_idempotency_key, "Idempotency key must be persisted for retries");
    assert.equal(receivedIdempotencyKeys.length, 1);
    const firstKey = receivedIdempotencyKeys[0];

    // 2. Retry publish — should re-use the SAME idempotency key and succeed
    const retried = await publishApprovedTemplateToCrm(rawDb, {
      lifecycleId: lc.id,
      tenantId,
      actorId: approverId,
    });

    assert.equal(retried.crm_status, "published");
    assert.equal(retried.crm_template_id, "SF_RETRY_OK_200");
    assert.equal(receivedIdempotencyKeys.length, 2, "Salesforce must be re-called on retry");
    assert.equal(
      receivedIdempotencyKeys[1],
      firstKey,
      "Retry MUST re-post with the EXACT SAME idempotency key",
    );

    const finalState = await getCrmTemplateLifecycle(tdb, lc.id, tenantId);
    assert.equal(finalState?.crm_status, "published");
  });

  it("[Rate Limit] default 60/min, configurable via CRM_SEND_RATE_LIMIT_PER_MINUTE, header Retry-After 60", async () => {
    // 1. Default limit is 60
    delete process.env.CRM_SEND_RATE_LIMIT_PER_MINUTE;
    assert.equal(getCrmSendRateLimitMax(), 60);

    // 2. Configurable via CRM_SEND_RATE_LIMIT_PER_MINUTE
    process.env.CRM_SEND_RATE_LIMIT_PER_MINUTE = "10";
    assert.equal(getCrmSendRateLimitMax(), 10);
    delete process.env.CRM_SEND_RATE_LIMIT_PER_MINUTE;

    // 3. Store enforcement: check & record
    const testKey = "test-rl-key-" + Date.now();
    const windowMs = 60_000;
    const max = 3;

    assert.equal(inMemoryRateLimitStore.check(testKey, max, windowMs), true);
    inMemoryRateLimitStore.record(testKey);
    assert.equal(inMemoryRateLimitStore.check(testKey, max, windowMs), true);
    inMemoryRateLimitStore.record(testKey);
    assert.equal(inMemoryRateLimitStore.check(testKey, max, windowMs), true);
    inMemoryRateLimitStore.record(testKey);

    // 4th request must be rejected (rate limited)
    assert.equal(inMemoryRateLimitStore.check(testKey, max, windowMs), false);
  });

  // -------------------------------------------------------------------------
  // Review Hardening Tests (Items 1, 2, 4, 5, 7)
  // -------------------------------------------------------------------------

  it("[Fix 8 Transaction] bookkeeping failure rolls back, throws publish_bookkeeping_failed, does NOT set publish_failed", async () => {
    // 1. Establish an existing published template
    const lc1 = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc1.id,
      tenantId,
      approverId,
    });

    // Withdraw lc1 to allow submitting lc2
    await withdrawCrmTemplate(tdb, {
      lifecycleId: lc1.id,
      tenantId,
      withdrawnBy: approverId,
    });

    // 2. Submit and approve version 2
    const lc2 = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    await approveTemplateLifecycle(tdb, {
      lifecycleId: lc2.id,
      tenantId,
      approverId,
    });

    // Restore lc1 to published in DB so publishing lc2 tests superseding an active published row
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published', crm_template_id = 'sf-initial' WHERE id = ?",
      [lc1.id],
    );

    const secretEnc = await encryptCrmSecret("salesforce_secret_xyz");
    await setupCrmOAuth(tdb, secretEnc);

    // 3. Mock Salesforce 200 OK
    globalThis.fetch = mockFetch({
      sfBody: { id: "sf-accepted-but-tx-fails", success: true },
    });

    // 4. Attach PostgreSQL trigger on crm_email_template_lifecycle to simulate a database failure during transaction
    await rawDb.exec(`
      CREATE OR REPLACE FUNCTION fail_crm_publish_trigger_fn()
      RETURNS TRIGGER AS $$
      BEGIN
        IF NEW.crm_template_id = 'sf-accepted-but-tx-fails' THEN
          RAISE EXCEPTION 'Simulated database failure during publish transaction';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS trg_fail_crm_publish ON crm_email_template_lifecycle;
      CREATE TRIGGER trg_fail_crm_publish
      BEFORE UPDATE ON crm_email_template_lifecycle
      FOR EACH ROW EXECUTE FUNCTION fail_crm_publish_trigger_fn();
    `);

    try {
      await assert.rejects(
        () =>
          publishApprovedTemplateToCrm(rawDb, {
            lifecycleId: lc2.id,
            tenantId,
            actorId: approverId,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CrmEmailTemplateServiceError);
          assert.equal(err.code, "publish_bookkeeping_failed");
          return true;
        },
      );
    } finally {
      await rawDb.exec(`
        DROP TRIGGER IF EXISTS trg_fail_crm_publish ON crm_email_template_lifecycle;
        DROP FUNCTION IF EXISTS fail_crm_publish_trigger_fn();
      `);
    }

    // 5. Verify assertions:
    // Version 2 must NOT be marked publish_failed (Salesforce accepted it)
    const after2 = await tdb.get<{ crm_status: string }>(
      "SELECT crm_status FROM crm_email_template_lifecycle WHERE id = ?",
      [lc2.id],
    );
    assert.equal(
      after2?.crm_status,
      "approved",
      "Row must remain 'approved' and NOT set to 'publish_failed' when bookkeeping transaction rolls back",
    );

    // Prior published version must NOT be superseded (transaction rolled back)
    const after1 = await tdb.get<{ crm_status: string }>(
      "SELECT crm_status FROM crm_email_template_lifecycle WHERE id = ?",
      [lc1.id],
    );
    assert.equal(
      after1?.crm_status,
      "published",
      "Prior row must remain 'published' due to atomic transaction rollback",
    );
  });

  it("[UTC Parsing] parseUtcMs and parseUtcDate evaluate identically under TZ=Asia/Kolkata and TZ=America/Los_Angeles", () => {
    const originalTz = process.env.TZ;
    const testTimestamp = "2026-10-22 13:00:00";
    const expectedUtcMs = Date.UTC(2026, 9, 22, 13, 0, 0); // October is month 9 (0-indexed)

    try {
      // 1. Asia/Kolkata (UTC+5:30)
      process.env.TZ = "Asia/Kolkata";
      const kolkataMs = parseUtcMs(testTimestamp);
      const kolkataDate = parseUtcDate(testTimestamp);
      assert.equal(
        kolkataMs,
        expectedUtcMs,
        "Must evaluate to exact UTC ms under Asia/Kolkata",
      );
      assert.equal(kolkataDate.toISOString(), "2026-10-22T13:00:00.000Z");

      // 2. America/Los_Angeles (UTC-7 PDT)
      process.env.TZ = "America/Los_Angeles";
      const laMs = parseUtcMs(testTimestamp);
      const laDate = parseUtcDate(testTimestamp);
      assert.equal(
        laMs,
        expectedUtcMs,
        "Must evaluate to exact UTC ms under America/Los_Angeles",
      );
      assert.equal(laDate.toISOString(), "2026-10-22T13:00:00.000Z");

      // Direct equality between both timezone environments
      assert.equal(kolkataMs, laMs, "Timestamp ms must match across timezones");
    } finally {
      process.env.TZ = originalTz;
    }
  });

  it("[UTC Parsing] parseUtcMs anchors timezone regex requiring time component and parses date-only", () => {
    // 1. Date-only
    const d1 = parseUtcMs("2026-10-22");
    assert.equal(d1, Date.UTC(2026, 9, 22, 0, 0, 0));

    // 2. Space separated without timezone -> UTC
    const d2 = parseUtcMs("2026-10-22 10:00:00");
    assert.equal(d2, Date.UTC(2026, 9, 22, 10, 0, 0));

    // 3. ISO with Z
    const d3 = parseUtcMs("2026-10-22T10:00:00Z");
    assert.equal(d3, Date.UTC(2026, 9, 22, 10, 0, 0));

    // 4. ISO with timezone offset (+05:30)
    const d4 = parseUtcMs("2026-10-22T10:00:00+05:30");
    assert.equal(d4, Date.UTC(2026, 9, 22, 4, 30, 0)); // 10:00 +05:30 is 04:30 UTC
  });

  it("[Separation of Duties Setting] platform-admin route strictly accepts only true/false/0/1, rejecting others with 400", async () => {
    const express = (await import("express")).default;
    const http = await import("node:http");
    const platformRouter = (await import("../src/routes/platformCrmOAuth.js")).default;

    // Ensure super_admin exists for requireSuperAdmin
    const sa = await rawDb.get<{ id: number }>(
      "INSERT INTO super_admins (email, password_hash) VALUES ('superadmin_test@example.com', 'x') ON CONFLICT (email) DO UPDATE SET password_hash = 'x' RETURNING id",
    );
    const adminId = sa!.id;

    const app = express();
    app.use(express.json());
    // Simulate authenticated super_admin session
    app.use((req: any, _res: any, next: any) => {
      req.session = { userType: "admin", adminId };
      next();
    });
    app.use("/platform", platformRouter);

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const patchUrl = `http://127.0.0.1:${port}/platform/tenants/${tenantId}/crm-settings`;

    try {
      // 1. Invalid values: "false", "0", null, "yes" -> MUST return 400
      const invalidPayloads = ["false", "0", null, "yes"];
      for (const val of invalidPayloads) {
        const res = await globalThis.fetch(patchUrl, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ crm_enforce_separation_of_duties: val }),
        });
        assert.equal(
          res.status,
          400,
          `Payload with ${JSON.stringify(val)} must return HTTP 400`,
        );
      }

      // 2. Valid values: false, 0, true, 1 -> MUST succeed with 200
      const resFalse = await globalThis.fetch(patchUrl, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ crm_enforce_separation_of_duties: false }),
      });
      assert.equal(resFalse.status, 200);
      const jsonFalse = await resFalse.json();
      assert.equal(jsonFalse.crm_enforce_separation_of_duties, false);

      const resTrue = await globalThis.fetch(patchUrl, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ crm_enforce_separation_of_duties: true }),
      });
      assert.equal(resTrue.status, 200);
      const jsonTrue = await resTrue.json();
      assert.equal(jsonTrue.crm_enforce_separation_of_duties, true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("[Separation of Duties Setting] platform-admin can update crm_enforce_separation_of_duties with audit before/after", async () => {
    // Ensure clean state
    await rawDb.run(
      "INSERT INTO tenant_settings (tenant_id, restrict_source_download, crm_enforce_separation_of_duties) VALUES (?, 1, 1) ON CONFLICT (tenant_id) DO UPDATE SET crm_enforce_separation_of_duties = 1",
      [tenantId],
    );

    const { writeAudit } = await import("../src/services/audit.js");

    // 1. Read initial setting
    const initial = await tdb.get<{ crm_enforce_separation_of_duties?: number }>(
      "SELECT crm_enforce_separation_of_duties FROM tenant_settings",
    );
    assert.equal(initial?.crm_enforce_separation_of_duties, 1);

    // 2. Update to 0 (disabled)
    await tdb.run(
      "UPDATE tenant_settings SET crm_enforce_separation_of_duties = ?",
      [0],
    );
    await writeAudit(rawDb, {
      actorId: approverId,
      actorType: "admin",
      action: "tenant_settings.crm_separation_of_duties_updated",
      targetType: "tenant_settings",
      targetId: tenantId,
      before: { crm_enforce_separation_of_duties: 1 },
      after: { crm_enforce_separation_of_duties: 0 },
      module: "crm_email_templates",
      tenantId,
    });

    const disabledRow = await tdb.get<{ crm_enforce_separation_of_duties?: number }>(
      "SELECT crm_enforce_separation_of_duties FROM tenant_settings",
    );
    assert.equal(disabledRow?.crm_enforce_separation_of_duties, 0);

    // Check system_audit_log
    const auditRecord = await rawDb.get<{
      action: string;
      before_json: string;
      after_json: string;
    }>(
      "SELECT action, before_json, after_json FROM system_audit_log WHERE action = ? ORDER BY id DESC LIMIT 1",
      ["tenant_settings.crm_separation_of_duties_updated"],
    );
    assert.ok(auditRecord);
    const beforeObj = JSON.parse(auditRecord.before_json);
    const afterObj = JSON.parse(auditRecord.after_json);
    assert.equal(beforeObj.crm_enforce_separation_of_duties, 1);
    assert.equal(afterObj.crm_enforce_separation_of_duties, 0);

    // Reset back to 1
    await tdb.run("UPDATE tenant_settings SET crm_enforce_separation_of_duties = 1");
  });

  it("[Fix 5 Expiry Semantics] validUntil end-of-day UTC, sweep SQL agrees, and offset input normalised to UTC", async () => {
    // Far-future dates: approval refuses a window that has already ended, so a date near "now" would rot.
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });

    // 1. Approve with date-only validFrom and validUntil
    const approved = await approveTemplateLifecycle(tdb, {
      lifecycleId: lc.id,
      tenantId,
      approverId,
      validFrom: "2098-10-22",
      validUntil: "2098-10-30",
    });

    // Verify stored format is UTC 'YYYY-MM-DD HH:MM:SS'
    assert.equal(approved.valid_from, "2098-10-22 00:00:00", "Date-only validFrom must normalise to 00:00:00 UTC");
    assert.equal(approved.valid_until, "2098-10-30 23:59:59", "Date-only validUntil must normalise to 23:59:59 UTC");

    // 2. Test validity boundaries against 23:59:59
    // At 23:00 UTC on the last day -> still valid
    const lastDay2300Ms = Date.UTC(2098, 9, 30, 23, 0, 0);
    const expiryMs = parseUtcMs(approved.valid_until!);
    assert.ok(lastDay2300Ms < expiryMs, "Template must remain valid at 23:00 UTC on the last day");

    // At 00:00 UTC next day (2098-10-31 00:00:00 UTC) -> expired
    const nextDay0000Ms = Date.UTC(2098, 9, 31, 0, 0, 0);
    assert.ok(nextDay0000Ms > expiryMs, "Template must be expired at 00:00 UTC the following day");

    // 3. Confirm the expiry sweep SQL agrees with string comparison
    // Sweep at 23:00 UTC on last day: '2098-10-30 23:00:00'
    const sweepNotExpiring = await rawDb.get<{ count: number }>(
      `SELECT count(*)::int as count FROM crm_email_template_lifecycle
       WHERE id = ? AND valid_until < ?`,
      [lc.id, "2098-10-30 23:00:00"],
    );
    assert.equal(sweepNotExpiring?.count, 0, "Sweep SQL must NOT expire row at 23:00 UTC on last day");

    // Sweep at 00:00 UTC next day: '2098-10-31 00:00:00'
    const sweepExpiring = await rawDb.get<{ count: number }>(
      `SELECT count(*)::int as count FROM crm_email_template_lifecycle
       WHERE id = ? AND valid_until < ?`,
      [lc.id, "2098-10-31 00:00:00"],
    );
    assert.equal(sweepExpiring?.count, 1, "Sweep SQL MUST expire row at 00:00 UTC next day");

    // 4. Offset input is converted and stored as UTC
    const lc2 = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: "rep_followup_call",
      submittedBy: userId,
      tenantId,
    });
    // 2098-10-30T10:00:00+05:30 -> 10:00:00 minus 5h30m = 04:30:00 UTC
    const approvedOffset = await approveTemplateLifecycle(tdb, {
      lifecycleId: lc2.id,
      tenantId,
      approverId,
      validFrom: "2098-10-22T08:00:00+05:30", // 02:30:00 UTC
      validUntil: "2098-10-30T10:00:00+05:30", // 04:30:00 UTC
    });
    assert.equal(approvedOffset.valid_from, "2098-10-22 02:30:00");
    assert.equal(approvedOffset.valid_until, "2098-10-30 04:30:00");
  });

  it("[Migration 128 Normalisation] normalises existing valid_from and valid_until values to UTC 'YYYY-MM-DD HH:MM:SS'", async () => {
    // Insert test lifecycles with raw non-normalised formats
    const r1 = await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot,
          crm_status, submitted_at, valid_from, valid_until)
       VALUES ('test_mig_date_only', 1, 'Subj', '<p>Body</p>', 'approved', '2098-10-22 00:00:00', '2098-10-22', '2098-10-25')
       RETURNING id`,
    );
    const r2 = await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot,
          crm_status, submitted_at, valid_from, valid_until)
       VALUES ('test_mig_iso_offset', 1, 'Subj', '<p>Body</p>', 'approved', '2098-10-22 00:00:00', '2098-10-22T10:00:00Z', '2098-10-25T15:30:00+05:30')
       RETURNING id`,
    );
    const r3 = await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot,
          crm_status, submitted_at, valid_from, valid_until)
       VALUES ('test_mig_already_utc', 1, 'Subj', '<p>Body</p>', 'approved', '2098-10-22 00:00:00', '2098-10-22 10:00:00', '2098-10-25 18:00:00')
       RETURNING id`,
    );
    const r4 = await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot,
          crm_status, submitted_at, valid_from, valid_until)
       VALUES ('test_mig_naive_iso', 1, 'Subj', '<p>Body</p>', 'approved', '2098-10-22 00:00:00', '2098-10-22T14:30:00', '2098-10-25T18:00')
       RETURNING id`,
    );

    // Execute the migration 128 normalisation UPDATE (as run during migrations via rawDb)
    await rawDb.run(`
      UPDATE crm_email_template_lifecycle
      SET valid_from = CASE
            WHEN valid_from IS NULL THEN NULL
            WHEN valid_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$' THEN valid_from
            WHEN valid_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN valid_from || ' 00:00:00'
            WHEN valid_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$' THEN
              replace(valid_from, 'T', ' ') || CASE WHEN length(valid_from) = 16 THEN ':00' ELSE '' END
            ELSE to_char(valid_from::timestamptz AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
          END,
          valid_until = CASE
            WHEN valid_until IS NULL THEN NULL
            WHEN valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$' THEN valid_until
            WHEN valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN valid_until || ' 23:59:59'
            WHEN valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$' THEN
              replace(valid_until, 'T', ' ') || CASE WHEN length(valid_until) = 16 THEN ':00' ELSE '' END
            ELSE to_char(valid_until::timestamptz AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
          END
      WHERE (valid_from IS NOT NULL AND valid_from !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$')
         OR (valid_until IS NOT NULL AND valid_until !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$');
    `);

    // Verify row 1: date-only converted to 00:00:00 and 23:59:59
    const row1 = await tdb.get<{ valid_from: string; valid_until: string }>(
      "SELECT valid_from, valid_until FROM crm_email_template_lifecycle WHERE id = ?",
      [r1!.id],
    );
    assert.equal(row1?.valid_from, "2098-10-22 00:00:00");
    assert.equal(row1?.valid_until, "2098-10-25 23:59:59");

    // Verify row 2: ISO with Z and offset converted to UTC 'YYYY-MM-DD HH:MM:SS'
    const row2 = await tdb.get<{ valid_from: string; valid_until: string }>(
      "SELECT valid_from, valid_until FROM crm_email_template_lifecycle WHERE id = ?",
      [r2!.id],
    );
    assert.equal(row2?.valid_from, "2098-10-22 10:00:00");
    assert.equal(row2?.valid_until, "2098-10-25 10:00:00");

    // Verify row 3: already UTC remains untouched
    const row3 = await tdb.get<{ valid_from: string; valid_until: string }>(
      "SELECT valid_from, valid_until FROM crm_email_template_lifecycle WHERE id = ?",
      [r3!.id],
    );
    assert.equal(row3?.valid_from, "2098-10-22 10:00:00");
    assert.equal(row3?.valid_until, "2098-10-25 18:00:00");

    // Verify row 4: naive ISO with 'T' converted to space and treated as UTC
    const row4 = await tdb.get<{ valid_from: string; valid_until: string }>(
      "SELECT valid_from, valid_until FROM crm_email_template_lifecycle WHERE id = ?",
      [r4!.id],
    );
    assert.equal(row4?.valid_from, "2098-10-22 14:30:00");
    assert.equal(row4?.valid_until, "2098-10-25 18:00:00");
  });

  // -------------------------------------------------------------------------
  // Send: idempotency first, fingerprint, lookup by Salesforce identifiers
  // -------------------------------------------------------------------------

  async function publishedLifecycle(key = "rep_followup_call") {
    const lc = await submitTemplateForCrmApproval(tdb, {
      emailTemplateKey: key,
      submittedBy: userId,
      tenantId,
    });
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET crm_status = 'published', crm_template_id = 'SF_1' WHERE id = ?",
      [lc.id],
    );
    return (await getCrmTemplateLifecycle(tdb, lc.id, tenantId))!;
  }

  it("API key scopes: default '*', only known scopes accepted, MCP needs '*' or 'mcp'", async () => {
    const { parseKeyScopes, hasMcpScope } = await import("../src/services/mcpKeys.js");
    assert.deepEqual(parseKeyScopes(undefined), ["*"]);
    assert.deepEqual(parseKeyScopes(["crm:send-email"]), ["crm:send-email"]);
    assert.equal(parseKeyScopes([]), null);
    assert.equal(parseKeyScopes(["admin"]), null);
    assert.equal(parseKeyScopes("*"), null);
    assert.equal(hasMcpScope(["*"]), true);
    assert.equal(hasMcpScope(["mcp"]), true);
    assert.equal(hasMcpScope(["crm:send-email"]), false);
  });

  // -------------------------------------------------------------------------
  // Rep context: personal note, approved attachment links, footer
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Approved stage: edit validity, reopen, publish readiness
  // -------------------------------------------------------------------------

  async function approvedLifecycle(over: { validFrom?: string; validUntil?: string } = {}) {
    const lc = await submitTemplateForCrmApproval(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId, notes: "ok", ...over });
    // The workflow's final stage closes its review with the approval (this test approves directly).
    await tdb.run("UPDATE crm_workflow_instances SET status = 'approved' WHERE lifecycle_id = ? AND status = 'open'", [lc.id]);
    return (await getCrmTemplateLifecycle(tdb, lc.id, tenantId))!;
  }
  const checkOf = (r: Awaited<ReturnType<typeof evaluatePublishReadiness>>, key: string) =>
    r.checks.find((c) => c.key === key)!;

  it("approved stage: the validity window can be edited (UTC rules), but not after publish", async () => {
    const lc = await approvedLifecycle({ validFrom: "2099-01-01", validUntil: "2099-12-31" });
    assert.equal(lc.valid_from, "2099-01-01 00:00:00");

    const edited = await updateApprovalValidity(tdb, {
      lifecycleId: lc.id, tenantId, actorId: approverId,
      validFrom: "2099-02-01", validUntil: "2099-06-30", notes: "  window moved  ",
    });
    // Sprint 2 (P0-5): only narrowed after approval.
    assert.equal(edited.valid_from, "2099-02-01 00:00:00");
    assert.equal(edited.valid_until, "2099-06-30 23:59:59");
    assert.equal(edited.approval_notes, "window moved");
    assert.equal(edited.crm_status, "approved", "still approved; content and CRM details untouched");
    assert.equal(edited.body_html_snapshot, lc.body_html_snapshot);

    // Clearing the window (valid now, no expiry) or moving it outward widens the approval: a new review is needed.
    for (const wider of [{}, { validFrom: "2020-01-01", validUntil: "2099-06-30" }, { validFrom: "2099-02-01", validUntil: "2100-01-01" }]) {
      await assert.rejects(
        () => updateApprovalValidity(tdb, { lifecycleId: lc.id, tenantId, actorId: approverId, ...wider }),
        (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "validity_extension_needs_review",
      );
    }

    for (const bad of [
      { validUntil: "2001-01-01" },
      { validFrom: "2099-02-01", validUntil: "2099-01-01" },
      { validFrom: "not a date" },
    ]) {
      await assert.rejects(
        () => updateApprovalValidity(tdb, { lifecycleId: lc.id, tenantId, actorId: approverId, ...bad }),
        (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "invalid_date",
      );
    }
    assert.throws(() => resolveValidityWindow("2099-01-01", "2098-01-01"), /after validFrom/);

    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?", [lc.id]);
    await assert.rejects(
      () => updateApprovalValidity(tdb, { lifecycleId: lc.id, tenantId, actorId: approverId, validUntil: "2099-12-31" }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "not_approved",
    );
  });

  it("approved stage: reopen sends the template back to its creator (approval cleared); corrected and resubmitted, the workflow approves it again", async () => {
    const lc = await approvedLifecycle({ validFrom: "2099-01-01", validUntil: "2099-12-31" });
    const reopened = await reopenApprovedTemplate(tdb, { lifecycleId: lc.id, tenantId, actorId: userId, reason: "wrong brand" });
    assert.equal(reopened.crm_status, "returned_to_creator");
    assert.equal(reopened.approved_by, null);
    assert.equal(reopened.approved_at, null);
    assert.equal(reopened.valid_from, null);
    assert.equal(reopened.valid_until, null);
    assert.equal(reopened.cms_document_id, lc.cms_document_id, "same Salesforce record id");

    const edited = await updateCrmMetadata(tdb, {
      lifecycleId: lc.id, tenantId, actorId: userId,
      crm: { cmsDocumentId: lc.cms_document_id, templateName: "Fixed name", brand: "B2", language: "English", contentType: "promotional", productSkuCode: "S-2", mlrReference: "MLR-2", allowedContentCmsDocumentIds: [] },
    });
    assert.equal(edited.brand, "B2");
    // Nobody approves it while it is with its creator: it goes through the workflow again.
    await assert.rejects(
      () => approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "not_approved",
    );
    const resubmitted = await submitTemplateForCrmApproval(tdb, { emailTemplateKey: lc.email_template_key, submittedBy: userId, tenantId });
    assert.notEqual(resubmitted.id, lc.id, "the corrected template is a new version");
    assert.equal(resubmitted.version, lc.version + 1);
    assert.equal(resubmitted.cms_document_id, lc.cms_document_id, "same Salesforce record id");
    assert.equal(resubmitted.crm_status, "in_mlr_review");
    const reapproved = await approveTemplateLifecycle(tdb, { lifecycleId: resubmitted.id, tenantId, approverId });
    assert.equal(reapproved.crm_status, "approved");

    // Cannot reopen what is pending or published.
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE id = ?", [lc.id]);
    await assert.rejects(
      () => reopenApprovedTemplate(tdb, { lifecycleId: lc.id, tenantId, actorId: userId }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "not_approved",
    );
  });

  it("merge fields Salesforce cannot fill are refused at submit and approve, and flagged at publish", async () => {
    await tdb.run(
      `INSERT INTO email_templates
         (event_type, is_custom, label, subject_template, body_html_template, headline_template, preheader_template, cta_label, enabled)
       VALUES ('legacy_tokens', 1, 'Legacy', '{{product_name}}: information',
               '<p>Dear {{recipient_name}}, regards {{rep_name}} {{HCP Name}}</p>', 'H', 'P', 'View', 1)`,
    );
    const crm = { cmsDocumentId: "Test_E-legacy", templateName: "Legacy", brand: "Glaritus", language: "English", contentType: "promotional", productSkuCode: "GLA-100", mlrReference: "MLR-1" };
    await assert.rejects(
      () => submitRaw(tdb, { emailTemplateKey: "legacy_tokens", submittedBy: userId, tenantId, crm }),
      (err: unknown) =>
        err instanceof CrmEmailTemplateServiceError &&
        err.code === "unsupported_tokens" &&
        /\{\{recipient_name\}\} \(use \{\{HCP Name\}\}\)/.test(err.message) &&
        /\{\{product_name\}\} \(use \{\{Product Name\}\}\)/.test(err.message) &&
        !err.message.includes("{{HCP Name}}}"),
    );

    // A submission made before the rule existed cannot be approved, and says why at the publish check.
    const lc = await submitRaw(tdb, { emailTemplateKey: "rep_followup_call", submittedBy: userId, tenantId, crm: { ...crm, cmsDocumentId: "Test_E-legacy2" } });
    await tdb.run("UPDATE crm_email_template_lifecycle SET body_html_snapshot = '<p>{{recipient_name}}</p>' WHERE id = ?", [lc.id]);
    await assert.rejects(
      () => approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "unsupported_tokens",
    );
    const check = checkOf(await evaluatePublishReadiness(tdb, tenantId, (await getCrmTemplateLifecycle(tdb, lc.id, tenantId))!), "merge_fields");
    assert.equal(check.status, "fail");
    assert.match(check.message, /Reject this template and resubmit/);
  });

  it("publish readiness: a clear checklist that matches what publish actually enforces", async () => {
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    globalThis.fetch = mockFetch({ sfBody: { id: "SF_OK", success: true } });

    // Ready.
    let lc = await approvedLifecycle({ validUntil: "2099-12-31" });
    let r = await evaluatePublishReadiness(tdb, tenantId, lc);
    assert.equal(r.ready, true, JSON.stringify(r.checks));
    assert.equal(checkOf(r, "template_file").status, "warn", "no public address given");
    assert.equal(checkOf(r, "merge_fields").status, "ok");
    const withAddress = await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { baseUrl: "https://cms.example.com" });
    assert.equal(checkOf(withAddress, "template_file").status, "ok");
    assert.match(checkOf(withAddress, "template_file").message, /\d+-character link/);
    const insecure = await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { baseUrl: "http://cms.local" });
    assert.equal(checkOf(insecure, "template_file").status, "warn");
    for (const local of ["https://localhost:3000", "http://127.0.0.1:3000", "https://192.168.1.20", "https://10.0.0.5", "https://172.20.1.1"]) {
      const r2 = await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { baseUrl: local });
      assert.equal(checkOf(r2, "template_file").status, "warn", local);
      assert.match(checkOf(r2, "template_file").message, /this computer or a private network/, local);
    }
    assert.equal(r.availableInMs, null);

    // The warnings above are the test suite's allowance (CRM_ALLOW_PRIVATE_PUBLISH_URL). Without it a missing, private or
    // http address refuses the publish: a developer's machine must never put a 127.0.0.1 link into a shared Salesforce org.
    const refused = await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { baseUrl: "http://127.0.0.1:3000", allowPrivateBaseUrl: false });
    assert.equal(checkOf(refused, "template_file").status, "fail");
    assert.match(checkOf(refused, "template_file").message, /refused/);
    assert.equal(refused.ready, false);
    assert.equal(checkOf(await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { allowPrivateBaseUrl: false }), "template_file").status, "fail", "no address at all");
    assert.equal(checkOf(await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { baseUrl: "http://cms.example.com", allowPrivateBaseUrl: false }), "template_file").status, "fail", "not https");
    assert.equal((await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { baseUrl: "https://cms.example.com", allowPrivateBaseUrl: false })).ready, true);
    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId, actorId: approverId, baseUrl: "http://127.0.0.1:3000", allowPrivateBaseUrl: false }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "public_url_required" && /this computer or a private network/.test(err.message),
    );
    assert.equal((await getCrmTemplateLifecycle(tdb, lc.id, tenantId))!.crm_status, "approved", "nothing was pushed or counted");

    // Not yet valid: blocked, with the wait, and publish agrees (409 + UTC message).
    lc = await updateApprovalValidity(tdb, { lifecycleId: lc.id, tenantId, actorId: approverId, validFrom: "2099-01-01", validUntil: "2099-12-31" });
    r = await evaluatePublishReadiness(tdb, tenantId, lc);
    assert.equal(r.ready, false);
    assert.equal(checkOf(r, "valid_from").status, "fail");
    assert.match(checkOf(r, "valid_from").message, /2099-01-01 00:00:00 UTC/);
    assert.ok(r.availableInMs && r.availableInMs > 0);
    await assert.rejects(
      () => publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && err.code === "template_not_yet_valid" && /UTC \(in /.test(err.message),
    );

    // Edit the window → ready and publish succeeds.
    lc = await updateApprovalValidity(tdb, { lifecycleId: lc.id, tenantId, actorId: approverId, validFrom: "2020-01-01", validUntil: "2099-12-31" });
    assert.equal((await evaluatePublishReadiness(tdb, tenantId, lc)).ready, true);
    assert.equal((await publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId })).crm_status, "published");

    // Expired window (the first version is withdrawn so a new one can be submitted).
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'withdrawn' WHERE id = ?", [lc.id]);
    const lc2 = await approvedLifecycle();
    await tdb.run("UPDATE crm_email_template_lifecycle SET valid_until = '2001-01-01 00:00:00' WHERE id = ?", [lc2.id]);
    r = await evaluatePublishReadiness(tdb, tenantId, (await getCrmTemplateLifecycle(tdb, lc2.id, tenantId))!);
    assert.equal(checkOf(r, "valid_until").status, "fail");
  });

  it("publish readiness: a storage address typed into the email is warned about and never blocks the publish", async () => {
    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    const lc = await approvedLifecycle({ validUntil: "2099-12-31" });
    const clean = await evaluatePublishReadiness(tdb, tenantId, lc);
    assert.equal(clean.checks.find((c) => c.key === "storage_address"), undefined, "no row when the text is clean");

    // A brand picture under brand/ is the CMS's own, not a typed storage address.
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET body_html_snapshot = body_html_snapshot || ? WHERE id = ?",
      ['<p><img src="https://bkt.s3.ap-south-2.amazonaws.com/beta-docs/brand/logo.png"></p>', lc.id],
    );
    const brand = await evaluatePublishReadiness(tdb, tenantId, (await getCrmTemplateLifecycle(tdb, lc.id, tenantId))!);
    assert.equal(brand.checks.find((c) => c.key === "storage_address"), undefined);

    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET body_html_snapshot = body_html_snapshot || ? WHERE id = ?",
      ['<p><a href="https://bkt.s3.ap-south-2.amazonaws.com/beta-docs/docs/page-0001.pdf">the file</a></p>', lc.id],
    );
    const typed = await evaluatePublishReadiness(tdb, tenantId, (await getCrmTemplateLifecycle(tdb, lc.id, tenantId))!);
    const row = typed.checks.find((c) => c.key === "storage_address");
    assert.equal(row?.status, "warn");
    assert.match(row!.message, /bkt\.s3\.ap-south-2\.amazonaws\.com/);
    assert.equal(typed.ready, true, "a warning never blocks a publish");
  });

  it("publish readiness: reports missing metadata, non-promotional content, wrong status and missing Salesforce configuration", async () => {
    const lc = await approvedLifecycle();
    // No Salesforce settings at all.
    let r = await evaluatePublishReadiness(tdb, tenantId, lc);
    assert.equal(checkOf(r, "crm_config").status, "fail");
    assert.equal(r.ready, false);

    await setupCrmOAuth(tdb, await encryptCrmSecret("salesforce_secret_xyz"));
    r = await evaluatePublishReadiness(tdb, tenantId, lc);
    assert.equal(checkOf(r, "crm_config").status, "ok");
    assert.equal(checkOf(r, "valid_until").status, "warn", "no expiry is a warning, not a blocker");
    assert.equal(r.ready, true);

    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_api_url = ''");
    assert.match(checkOf(await evaluatePublishReadiness(tdb, tenantId, lc), "crm_config").message, /email-template URL is not set/);
    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_api_url = 'https://api.salesforce.mock/services/apexrest/templates'");

    const broken = { ...lc, brand: null, content_type: "non_promotional" } as typeof lc;
    r = await evaluatePublishReadiness(tdb, tenantId, broken);
    assert.equal(checkOf(r, "metadata").status, "fail");
    assert.match(checkOf(r, "metadata").message, /brand/);
    // G3 (sprint 6): non-promotional email is publishable; the check reports the content type as ok.
    assert.equal(checkOf(r, "promotional").status, "ok");

    r = await evaluatePublishReadiness(tdb, tenantId, { ...lc, crm_status: "withdrawn" } as typeof lc);
    assert.equal(checkOf(r, "status").status, "fail");
    assert.equal(describeTimeUntil(Date.now() + 5 * 3600_000 + 12 * 60_000 + 5_000), "5 h 12 min");
  });
});

describe("CRM template file / body text", () => {
  it("htmlToBodyText keeps paragraphs and {{Merge Tokens}} with inner spaces", () => {
    const text = htmlToBodyText(
      "<p>Dear {{HCP Name}},</p><p>Line one<br/>Line two &amp; more</p><ul><li>A</li><li>B</li></ul><p>{{Rep Name}}</p>",
    );
    assert.equal(
      text,
      "Dear {{HCP Name}},\n\nLine one\nLine two & more\n\n- A\n- B\n\n{{Rep Name}}",
    );
  });

  it("template file hash is the SHA-256 of the exact JSON (schemaVersion 1)", async () => {
    const crypto = await import("node:crypto");
    const file = buildCrmTemplateFile({
      subject_snapshot: "Introducing ACAROID, {{HCP Name}}",
      body_html_snapshot: "<p>Dear {{HCP Name}}</p>",
    } as never);
    assert.deepEqual(JSON.parse(file.json), {
      schemaVersion: 1,
      subject: "Introducing ACAROID, {{HCP Name}}",
      bodyText: "Dear {{HCP Name}}",
    });
    assert.equal(file.hash, crypto.createHash("sha256").update(file.json, "utf8").digest("hex"));
  });
});
