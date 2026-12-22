import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, makeDocument, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { enableProducts } from "./helpers/productsFixture.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";
import { createApiKey } from "../src/services/mcpKeys.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import { resetPublicViewLimits } from "../src/routes/publicView.js";
import { resetPublicTemplateLimits } from "../src/routes/publicTemplate.js";
import crmRouter from "../src/routes/admin/crm-email-templates.js";
import { advanceToFinalReview, approveEmailReview, ensureSimpleCrmWorkflow, sendEmailToReview } from "./helpers/crmWorkflowFixture.js";

// The whole Approved Email journey, through the real routes:
//   admin designs a template for a brand's document  ->  submit  ->  approve  ->  publish to Salesforce
//   Salesforce asks for the doctor's CMS links        ->  doctor verifies by email code  ->  CMS viewer
//   Salesforce reports the send                       ->  the CMS shows usage and document views  ->  recall
const LABELS = { "Alpha_P-0001": "Product brochure", "Alpha_P-0002": "Dosing guide" };
const WATERMARKED = Buffer.from("%PDF-1.4 WATERMARKED-APPROVED-COPY");
const ORIGINAL = Buffer.from("%PDF-1.4 ORIGINAL-UNWATERMARKED");

describe("Approved Email, end to end: template -> Salesforce -> doctor -> CMS viewer", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let adminServer: Server;
  let appServer: Server;
  let admin = "";
  let app = "";
  let key = "";
  let source = 0;
  let attached = 0;
  let foreign = 0;
  const written: string[] = [];
  const sfCalls: Array<{ url: string; body: Record<string, any> }> = [];
  let sfMessage: string | null = "2 CMS content id(s) not found";
  const realFetch = globalThis.fetch;

  const file = (rel: string, bytes: Buffer) => {
    const abs = path.join(UPLOADS_ROOT, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
    written.push(abs);
  };
  async function distributedDoc(number: string, brandId: number) {
    const id = await makeDocument(tdb, fx, { number, stageId: fx.stages.approved, createdBy: fx.users.author, brandId, approvedAt: "2026-01-06 09:00:00" });
    const ver = (await tdb.get<{ current_version_id: number }>("SELECT current_version_id FROM documents WHERE id = ?", [id]))!;
    const ins = await tdb.run(
      `INSERT INTO assets (document_id, document_version_id, file_name, mime_type, file_path, file_size, is_locked, uploaded_by, storage_provider)
       VALUES (?, ?, 'card.pdf', 'application/pdf', '', 10, 1, ?, 'local')`,
      [id, ver.current_version_id, fx.users.author],
    );
    const assetId = Number(ins.lastInsertRowid);
    const rel = `${TENANT_ID}/${id}/${assetId}.pdf`;
    const relWm = `${TENANT_ID}/${id}/${assetId}_wm.pdf`;
    file(rel, ORIGINAL);
    file(relWm, WATERMARKED);
    await tdb.run("UPDATE assets SET file_path = ?, watermarked_file_path = ? WHERE id = ?", [rel, relWm, assetId]);
    await tdb.run("INSERT INTO crm_distribution_log (document_id, initiated_by, status) VALUES (?, ?, 'success')", [id, fx.users.admin]);
    // Product, SKU + MLR code, as the CRM payload needs. The SKU belongs to a product row of the brand, so the document's
    // product is derived from it (a new template needs one).
    const brandRow = (await tdb.get<{ molecule_id: number }>("SELECT molecule_id FROM brands WHERE id = ?", [brandId]))!;
    const mol = (await tdb.get<{ therapy_area_id: number }>("SELECT therapy_area_id FROM molecules WHERE id = ?", [brandRow.molecule_id]))!;
    const product = Number((await tdb.run(
      "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, sku_variant) VALUES (?, ?, ?, ?, ?, 'AB')",
      [brandId, mol.therapy_area_id, brandRow.molecule_id, `Product ${number}`, `PC-${number}`.replace(/_/g, "-").toUpperCase()],
    )).lastInsertRowid);
    const sku = Number((await tdb.run("INSERT INTO skus (brand_id, code, label, product_id) VALUES (?, ?, 'Pack', ?)", [brandId, `SKU-${number}`, product])).lastInsertRowid);
    await tdb.run("UPDATE documents SET sku_id = ? WHERE id = ?", [sku, id]);
    const tpl = await tdb.get<{ id: number }>("SELECT id FROM approval_code_templates ORDER BY id LIMIT 1");
    const tplId = tpl?.id ?? Number((await tdb.run("INSERT INTO approval_code_templates (object_type_id, name, template_string) VALUES (?, 'Default', 'MLR-{SEQ}')", [fx.objectTypeId])).lastInsertRowid);
    await tdb.run("INSERT INTO approval_codes (template_id, document_id, code) VALUES (?, ?, ?)", [tplId, id, `MLR-${number}`]);
    return id;
  }

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    await enableProducts(appDb, TENANT_ID);
    source = await distributedDoc("Alpha_P-0001", fx.brands.alpha);
    attached = await distributedDoc("Alpha_P-0002", fx.brands.alpha);
    foreign = await distributedDoc("Beta_P-0001", fx.brands.beta);
    void source; void attached; void foreign;

    // Salesforce connection: complete and on, both functions on.
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled, rich_templates_enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.sf.mock/oauth/token', 'cid', ?,
               'https://api.sf.mock/services/apexrest/cms/v1/content', 'https://api.sf.mock/services/apexrest/cms/v1/email-template', 1, 0)`,
      [encryptCrmSecret("secret")],
    );
    key = (await createApiKey(tdb, { name: "sf", createdBy: fx.users.admin, scopes: ["crm:send-email"] })).rawKey;

    // Admin routes behind a stand-in for the session (the user comes from a header).
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      (req as any).tenantDb = tdb;
      (req as any).tenantId = TENANT_ID;
      (req as any).session = { userId: Number(req.get("x-user")) };
      next();
    });
    a.use("/crm", crmRouter);
    adminServer = await new Promise<Server>((r) => { const s = a.listen(0, "127.0.0.1", () => r(s)); });
    admin = `http://127.0.0.1:${(adminServer.address() as AddressInfo).port}`;

    const { default: real } = await import("../src/app.js");
    appServer = await new Promise<Server>((r) => { const s = real.listen(0, "127.0.0.1", () => r(s)); });
    app = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

    // Salesforce is a mock; our own servers are real.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "t", token_type: "Bearer" }), { status: 200 });
      if (url.includes("/email-template")) {
        sfCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ id: "a0TSF000001", success: true, ...(sfMessage ? { message: sfMessage } : {}) }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  });
  after(async () => {
    globalThis.fetch = realFetch;
    await new Promise((r) => adminServer.close(r));
    await new Promise((r) => appServer.close(r));
    for (const f of written) fs.rmSync(f, { force: true });
    fs.rmSync(path.join(UPLOADS_ROOT, "crm-email-templates", String(TENANT_ID)), { recursive: true, force: true });
    await resetDb(pool);
    await pool.end();
  });

  const adminCall = async (method: string, p: string, body?: unknown, user = fx.users.author) => {
    const r = await fetch(`${admin}${p}`, { method, headers: { "Content-Type": "application/json", "x-user": String(user) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const sfCall = async (p: string, body: unknown) => {
    const r = await fetch(`${app}/api/integrations${p}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const doctor = (p: string, init: RequestInit = {}) =>
    fetch(`${app}/api/public-view/${p}`, { ...init, headers: { "User-Agent": "doctor-browser", ...(init.headers as Record<string, string>) } });

  let templateKey = "";
  let lifecycleId = 0;
  let cmsId = "";
  let token = "";
  let templateToken = "";
  let adminOrigin = "";

  it("1. the admin designs a template for a brand's document, with a document attached", async () => {
    const docs = (await adminCall("GET", "/crm/distributed-documents")).json.rows as Array<{ id: number; documentNumber: string; brand: string }>;
    assert.equal(docs.length, 3);
    const alpha = docs.filter((d) => d.brand === docs.find((x) => x.id === source)!.brand);
    assert.equal(alpha.length, 2, "the brand's documents are listed together");

    const created = await adminCall("POST", "/crm/templates", {
      label: "Alpha product information",
      subject: "{{product_name}}: the information you asked for",
      headline: "Product information",
      bodyHtml: "<p>Dear Dr. {{HCP Name}},</p>\n<p>Please find {{product_name}} below.</p>\n<div>{{attachments}}</div>\n<p>Regards,<br/>{{Rep Name}}</p>",
    });
    assert.equal(created.status, 201);
    templateKey = created.json.eventType;

    const draft = {
      sourceDocumentId: source,
      templateName: "Alpha product information",
      allowedContentCmsDocumentIds: ["Alpha_P-0002"],
      attachmentLabels: LABELS,
      fields: [{ key: "product_name", type: "text", label: "Product name", required: true, defaultValue: "", maxLength: 80 }],
    };
    assert.equal((await adminCall("PUT", `/crm/templates/${templateKey}/draft`, { ...draft, attachmentLabels: { "Alpha_P-0001": "<b>x</b>" } })).status, 400, "a label is plain text");
    assert.equal((await adminCall("PUT", `/crm/templates/${templateKey}/draft`, draft)).status, 200);
    assert.deepEqual((await adminCall("GET", `/crm/templates/${templateKey}`)).json.draft.attachmentLabels, LABELS, "the draft keeps the labels");
    const lib = (await adminCall("GET", "/crm/library")).json.templates as any[];
    const card = lib.find((t) => t.eventType === templateKey);
    assert.equal(card.lifecycle, null);
    assert.ok(card.brand, "a draft shows its brand, taken from its document");
    assert.equal(card.sourceDocument.documentNumber, "Alpha_P-0001");
    assert.equal(card.fieldsCount, 1);
    assert.equal(card.attachmentsCount, 2, "the document the email is about plus one extra");
  });

  it("2. another brand's document cannot be attached", async () => {
    const r = await adminCall("POST", "/crm", {
      emailTemplateKey: templateKey,
      crm: { sourceDocumentId: source, templateName: "X", allowedContentCmsDocumentIds: ["Beta_P-0001"] },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.details.fields.allowedContentCmsDocumentIds, /another brand/);
  });

  it("2b. a tenant without a brand theme sees the plain email only; the text designer stays for everyone", async () => {
    // The test tenant is "Hetero": brand themes belong to the Allergopharma tenants (decided by slug and name).
    const info = (await adminCall("GET", "/crm/themes?brand=ACAROID", undefined, fx.users.admin)).json as { themes: unknown[]; suggested: string | null; plainColors: { text: string[] }; fontSizes: number[] };
    assert.deepEqual(info.themes, []);
    assert.equal(info.suggested, null);
    assert.ok(info.plainColors.text.length > 0 && info.fontSizes.length > 0, "the toolbar's colours and sizes are for every tenant");
    const refused = await adminCall("POST", "/crm", {
      emailTemplateKey: templateKey,
      crm: { sourceDocumentId: source, templateName: "X", allowedContentCmsDocumentIds: ["Alpha_P-0002"], theme: "acaroid" },
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.match(refused.json.details.fields.theme, /not available for your organisation/);
    const prev = (await adminCall("POST", "/crm/preview", { themeId: "acaroid", subject: "s", bodyHtml: "<p>Hi</p>" }, fx.users.admin)).json as { html: string };
    assert.ok(!prev.html.includes("#f9b22d"), "an unavailable theme is ignored: the plain layout");
  });

  it("3. submit, approve and publish: Salesforce receives the 14 fields and a hashed template file", async () => {
    // Migration 182: the review runs on the DOCUMENT workflow of the review content type; the admin reviews.
    const wf = await ensureSimpleCrmWorkflow(tdb, { holders: [fx.users.admin] });
    const submitted = await adminCall("POST", "/crm", {
      emailTemplateKey: templateKey,
      crm: {
        sourceDocumentId: source,
        templateName: "Alpha product information",
        allowedContentCmsDocumentIds: ["Alpha_P-0002"],
        attachmentLabels: { ...LABELS, "Beta_P-0001": "Not this template's document" },
        fields: [{ key: "product_name", type: "text", label: "Product name", required: true, defaultValue: "", maxLength: 80 }],
      },
    });
    assert.equal(submitted.status, 201, JSON.stringify(submitted.json));
    assert.deepEqual(JSON.parse(submitted.json.attachment_labels), LABELS, "only the template's own documents keep a label");
    lifecycleId = submitted.json.id;
    cmsId = submitted.json.cms_document_id;
    assert.match(cmsId, /_E-\d{4}-\d{4}$/, "the CRM id is generated, never typed");
    assert.equal(submitted.json.crm_status, "in_mlr_review", "submitted into MLR review");
    assert.ok(submitted.json.document_id, "a review document holds the email");

    const documentId = await sendEmailToReview(tdb, TENANT_ID, wf, { lifecycleId, creatorId: fx.users.author, reviewerId: fx.users.admin });
    // Medical and Legal are decided by the fixture's own reviewers; the admin is assigned the Regulatory approval (P1-1).
    await advanceToFinalReview(TENANT_ID, wf, { documentId, finalReviewerId: fx.users.admin });
    // Only the review role decides: the author holds no part of the review stages.
    await assert.rejects(() => approveEmailReview(TENANT_ID, wf, { documentId, reviewerId: fx.users.author }));
    await approveEmailReview(TENANT_ID, wf, { documentId, reviewerId: fx.users.admin });
    const approved = await adminCall("GET", `/crm/${lifecycleId}`, undefined, fx.users.admin);
    assert.equal(approved.json.crm_status, "approved", JSON.stringify(approved.json.crm_status));
    assert.equal(approved.json.review.documentId, documentId);
    // The expiry date Salesforce receives is set on the approved template, before it is published.
    // Sprint 2 (P0-5): after approval the validity may only be shortened; extending it needs a new MLR review.
    const extended = await adminCall("PATCH", `/crm/${lifecycleId}/validity`, { validUntil: "2099-12-31" }, fx.users.admin);
    assert.equal(extended.status, 409, JSON.stringify(extended.json));
    assert.equal((extended.json as { error: string }).error, "validity_extension_needs_review");
    const shorter = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
    const validity = await adminCall("PATCH", `/crm/${lifecycleId}/validity`, { validUntil: shorter }, fx.users.admin);
    assert.equal(validity.status, 200, JSON.stringify(validity.json));
    // The checklist shows what the distribution log says about each document (the CMS cannot ask Salesforce).
    const checkOf = async () => (((await adminCall("GET", `/crm/${lifecycleId}/publish-check`, undefined, fx.users.admin)).json.checks ?? []) as Array<{ key: string; status: string; message: string }>).find((c) => c.key === "documents_in_crm")!;
    const inCrm = await checkOf();
    assert.equal(inCrm.status, "warn", "distributed, but the test log has no Salesforce record id");
    assert.match(inCrm.message, /Alpha_P-0001.*no record id.*Alpha_P-0002.*no record id/);
    await tdb.run("UPDATE crm_distribution_log SET salesforce_id = 'a06C100000TEST' WHERE salesforce_id IS NULL");
    assert.equal((await checkOf()).status, "ok");
    assert.match((await checkOf()).message, /Salesforce a06C100000TEST/);
    const failedRow = await tdb.run(
      "INSERT INTO crm_distribution_log (document_id, initiated_by, initiated_at, status, error) VALUES (?, ?, '2099-01-01 00:00:00', 'failed', 'HTTP 500')",
      [attached, fx.users.admin],
    );
    assert.match((await checkOf()).message, /Alpha_P-0002: the latest distribution failed \(HTTP 500\)/);
    await tdb.run("DELETE FROM crm_distribution_log WHERE id = ?", [Number(failedRow.lastInsertRowid)]);

    // Before publishing, the dry run already shows what will be sent, links included.
    const dry = (await adminCall("GET", `/crm/${lifecycleId}/crm-payload`, undefined, fx.users.admin)).json;
    assert.match(dry.payload.assetUrl, /\/api\/public-template\//, "the template file link is known before publishing");
    // The links go into the email body itself (the default): no attachments for Salesforce or the iPad to handle.
    assert.equal(dry.templateFile.attachments, undefined, "the file lists no attachments");
    assert.deepEqual(dry.payload.allowedContentCmsDocumentIds, [], "no document ids are sent: none can go missing");
    assert.ok(!dry.payload.bodyText.includes("{{attachments}}"), "the element is replaced by the links");
    const bodyLinks = (text: string) => [...text.matchAll(/^(.+): (https?:\/\/\S+\/v\/[A-Za-z0-9_-]{30,})$/gm)].map((m) => [m[1], m[2]] as [string, string]);
    assert.deepEqual(bodyLinks(dry.payload.bodyText).map(([label]) => label), [LABELS["Alpha_P-0001"], LABELS["Alpha_P-0002"]], "the main document first, each under its label");
    // The template has rep fields and documents: refused until iPad and Salesforce support them is confirmed.
    const blocked = await adminCall("POST", `/crm/${lifecycleId}/publish`, {}, fx.users.admin);
    assert.equal(blocked.status, 422);
    assert.equal(blocked.json.error, "rich_templates_not_enabled");
    assert.equal(sfCalls.length, 0);
    await tdb.run("UPDATE tenant_crm_oauth_settings SET rich_templates_enabled = 1");
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/publish`, {}, fx.users.admin)).status, 200);

    assert.equal(sfCalls.length, 1);
    const p = sfCalls[0].body;
    // What was sent is kept with the template and equals the dry run, so a test can read it back and compare.
    const stored = (await adminCall("GET", `/crm/${lifecycleId}`, undefined, fx.users.admin)).json;
    assert.deepEqual(JSON.parse(stored.crm_publish_payload), p, "the stored request body is exactly what Salesforce received");
    // Salesforce stored the template but could not find some documents: the CMS keeps its answer and says so.
    assert.match(stored.crm_publish_response, /2 CMS content id\(s\) not found/);
    assert.match(stored.crm_publish_warning, /not in Salesforce/);
    assert.equal(p.assetUrl, dry.payload.assetUrl, "the dry run predicted the file link");
    assert.equal(p.contentHash, dry.payload.contentHash, "and the hash");
    assert.equal(p.cmsDocumentId, cmsId);
    assert.equal(p.approvalStatus, "Approved Promotional");
    assert.equal(p.mlrReference, "MLR-Alpha_P-0001");
    // The product of the source document (here derived from its SKU); productSkuCode stays the SKU's code.
    assert.equal(p.productName, "Product Alpha_P-0001");
    assert.equal(p.productCode, "PC-ALPHA-P-0001", "the product code of the document's product row");
    assert.equal(p.productSkuCode, "SKU-Alpha_P-0001");
    assert.deepEqual(p.allowedContentCmsDocumentIds, [], "the documents are in the body, so no ids are sent");
    assert.ok(!p.bodyText.includes("{{attachments}}") && p.bodyText.includes("{{product_name}}"), "a rep field stays a token; the documents are links");
    // The HTML part: the reader sees the label, the address is only the link target.
    assert.match(p.bodyHtml, /<a href="https?:\/\/[^"]+\/v\/[A-Za-z0-9_-]{30,}">Product brochure<\/a>/);
    assert.ok(!p.bodyHtml.replace(/<[^>]+>/g, "").includes("/v/"), "no address is visible in the HTML part");
    assert.match(p.contentHash, /^[0-9a-f]{64}$/);

    // The template file link: short enough for Salesforce's Asset_URL__c (255), permanent, and it serves exactly
    // the bytes contentHash was computed from, so the iPad's and Salesforce's integrity checks pass.
    assert.ok(typeof p.assetUrl === "string" && p.assetUrl.length <= 255, `assetUrl is ${p.assetUrl?.length} characters`);
    assert.match(p.assetUrl, /\/api\/public-template\/\d+-\d+-[0-9a-f]{16}-[\w-]{22}$/);
    const asApp = (url: string) => url.replace(/^https?:\/\/[^/]+/, app);
    const served = await fetch(asApp(p.assetUrl));
    assert.equal(served.status, 200);
    assert.match(served.headers.get("content-type") ?? "", /application\/json/);
    const bytes = Buffer.from(await served.arrayBuffer());
    assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), p.contentHash, "the file hashes to the contentHash we sent");
    const templateFile = JSON.parse(bytes.toString("utf8"));
    assert.equal(templateFile.schemaVersion, 2, "a rep field makes it schemaVersion 2");
    assert.equal(templateFile.attachments, undefined, "but it lists no attachments: the links are in the text");
    assert.equal(templateFile.subject, p.subject);
    assert.equal(templateFile.bodyText, p.bodyText);
    // Each document of the template has its own permanent CMS preview link, on this application's address, written
    // into the body: nothing is attached and no call to the CMS is needed when the email is sent.
    const origin = new URL(p.assetUrl).origin;
    adminOrigin = origin;
    const idOfLabel = Object.fromEntries(Object.entries(LABELS).map(([id, label]) => [label, id]));
    const linkPairs = bodyLinks(p.bodyText);
    const previewUrls = Object.fromEntries(linkPairs.map(([label, url]) => [idOfLabel[label], url])) as Record<string, string>;
    assert.deepEqual(Object.keys(previewUrls), ["Alpha_P-0001", "Alpha_P-0002"], "the main document first, then the attachable one");
    for (const url of Object.values(previewUrls)) {
      assert.match(url, new RegExp(`^${origin}/v/[A-Za-z0-9_-]{30,}$`), "on the application's own address");
      assert.ok(!/s3|amazonaws|\.pdf/i.test(url), "never a storage address");
    }
    templateToken = previewUrls["Alpha_P-0002"].split("/v/")[1];
    // The review screen offers the same links to try, so an admin can check this server shows the document.
    const shown = ((await adminCall("GET", `/crm/${lifecycleId}`, undefined, fx.users.admin)).json.previewLinks ?? []) as Array<{ cmsDocumentId: string; label: string; url: string }>;
    assert.deepEqual(shown.map((l) => [l.cmsDocumentId, l.label, l.url.split("/v/")[1]]), [
      ["Alpha_P-0001", LABELS["Alpha_P-0001"], previewUrls["Alpha_P-0001"].split("/v/")[1]],
      ["Alpha_P-0002", LABELS["Alpha_P-0002"], templateToken],
    ]);
    const forged = p.assetUrl.slice(0, -1) + (p.assetUrl.endsWith("A") ? "B" : "A");
    assert.equal((await fetch(asApp(forged))).status, 404, "a link with a wrong signature opens nothing");
    assert.equal((await fetch(`${app}/api/public-template/not-a-token`)).status, 404);

    const lib = (await adminCall("GET", "/crm/library")).json.templates as any[];
    assert.equal(lib.find((t) => t.eventType === templateKey).lifecycle.status, "published");
  });

  it("4. Salesforce asks for the doctor's links: only allowed documents", async () => {
    const r = await sfCall("/crm/view-links", {
      requestId: "email-e2e-1",
      templateCmsDocumentId: cmsId,
      documents: ["Alpha_P-0002", "Alpha_P-0001", "Beta_P-0001"],
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const by = Object.fromEntries((r.json.links as any[]).map((l) => [l.cmsDocumentId, l]));
    assert.equal(by["Alpha_P-0002"].ok, true);
    assert.equal(by["Alpha_P-0001"].ok, true, "the document the email is about is always linkable");
    assert.equal(by["Beta_P-0001"].error, "not_allowed");
    assert.match(by["Alpha_P-0002"].url, /\/v\/[A-Za-z0-9_-]{30,}$/);
    assert.ok(!/s3|amazonaws|uploads|\.pdf/i.test(by["Alpha_P-0002"].url), "a CMS link, never a storage address");
    token = by["Alpha_P-0002"].url.split("/v/")[1];

    // Each link comes with the text the doctor reads (the designer's label), ready for an HTML or a plain email.
    for (const [number, label] of Object.entries(LABELS)) {
      assert.equal(by[number].label, label);
      assert.equal(by[number].html, `<a href="${by[number].url}">${label}</a>`);
      assert.equal(by[number].text, `${label}: ${by[number].url}`);
    }
    assert.equal(by["Alpha_P-0001"].main, true);
  });

  it("5. the doctor opens the link and the CMS viewer shows the approved copy straight away", async () => {
    resetPublicViewLimits();
    const meta = (await (await doctor(token)).json()) as Record<string, string>;
    assert.equal(meta.title !== undefined, true);
    assert.equal(meta.documentNumber, "Alpha_P-0002");
    assert.equal(meta.kind, "pdf");
    const f = await doctor(`${token}/file`);
    assert.equal(f.status, 200);
    assert.deepEqual(Buffer.from(await f.arrayBuffer()), WATERMARKED, "the watermarked approved copy, never the original");
    assert.equal(f.headers.get("content-disposition"), "inline");
    assert.equal((await doctor(`${token}/file`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 404, "not from another site");
    assert.equal((await doctor(`${token}/file`, { headers: { "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document" } })).status, 404, "not from the address bar");
  });

  it("5b. the doctor opens the template's own link: no call to the CMS was made for this email", async () => {
    resetPublicViewLimits();
    const meta = (await (await doctor(templateToken)).json()) as Record<string, string>;
    assert.equal(meta.documentNumber, "Alpha_P-0002");
    const f = await doctor(`${templateToken}/file`);
    assert.equal(f.status, 200);
    assert.deepEqual(Buffer.from(await f.arrayBuffer()), WATERMARKED, "the watermarked approved copy");
    assert.notEqual(templateToken, token, "a different link from a per-email one");

    // An admin can paste a link from an email and be told whether it opens, and why not.
    const verdict = (u: string) => adminCall("POST", "/crm/check-link", { url: u }, fx.users.admin);
    const goodVerdict = await verdict(`${adminOrigin}/v/${templateToken}`);
    assert.equal(goodVerdict.json.ok, true, JSON.stringify(goodVerdict.json));
    assert.equal(goodVerdict.json.document.documentNumber, "Alpha_P-0002");
    assert.equal((await verdict("https://allegopharma-cms.s3.ap-south-2.amazonaws.com/allegpharma-dev/3/13/12.pdf")).json.code, "storage_address");
    assert.equal((await verdict(`${adminOrigin}/v/`)).json.code, "no_token");
    assert.equal((await adminCall("POST", "/crm/check-link", {}, fx.users.admin)).status, 400);

    const stats = ((await adminCall("GET", `/crm/${lifecycleId}`, undefined, fx.users.admin)).json.templateViewStats ?? []) as Array<{ cmsDocumentId: string; viewCount: number }>;
    assert.ok((stats.find((v) => v.cmsDocumentId === "Alpha_P-0002")?.viewCount ?? 0) >= 1, "opens through the template's links are counted per document");
    assert.equal(stats.find((v) => v.cmsDocumentId === "Alpha_P-0001")?.viewCount, 0);
  });

  it("5c. the documents reach Salesforce later: sending the published template again refreshes it, same version, no new approval", async () => {
    const before = (await adminCall("GET", `/crm/${lifecycleId}`, undefined, fx.users.admin)).json;
    assert.ok(before.crm_publish_warning, "the first answer said documents were missing");
    const callsBefore = sfCalls.length;

    sfMessage = null; // the documents exist in Salesforce now
    const again = await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(sfCalls.length, callsBefore + 1, "one more push to Salesforce");
    assert.equal(sfCalls.at(-1)!.body.cmsDocumentId, cmsId);
    assert.equal(again.json.crm_status, "published", "still published");
    assert.equal(again.json.version, before.version, "the same version: nothing to approve again");
    assert.equal(again.json.crm_publish_warning, null, "the warning is gone once Salesforce answers cleanly");
    assert.equal(again.json.content_hash, before.content_hash, "the same file");
    assert.deepEqual(JSON.parse(again.json.crm_publish_payload), sfCalls.at(-1)!.body, "the stored request body is what was sent");
    resetPublicViewLimits();
    assert.equal((await doctor(templateToken)).status, 200, "the preview links are unchanged");

    // The payload self-check: green when the CMS side is right, specific when it is not.
    const verify = async () => (await adminCall("GET", `/crm/${lifecycleId}/verify-payload`, undefined, fx.users.admin)).json as { ok: boolean; checks: Array<{ key: string; status: string; message: string }> };
    const healthy = await verify();
    assert.equal(healthy.ok, true, JSON.stringify(healthy.checks.filter((c) => c.status !== "ok")));
    assert.equal(healthy.checks.find((c) => c.key === "file_link")!.status, "warn", "a local http address is flagged, not failed");
    assert.equal(healthy.checks.find((c) => c.key === "file_attachments"), undefined, "no attachments to list when the links are in the body");
    assert.equal(healthy.checks.find((c) => c.key === "body_html")?.status, "ok");
    for (const key of ["fields", "rep_fields", "approval_status", "file_hash", "documents", "placement", "file_text", "preview_links", "merge_fields", "documents_in_crm", "salesforce_answer"]) {
      assert.equal(healthy.checks.find((c) => c.key === key)?.status, "ok", key);
    }
    // The stored file disappears: the link at assetUrl would answer 404.
    const key = (await tdb.get<{ asset_key: string }>("SELECT asset_key FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]))!.asset_key;
    const abs = path.join(UPLOADS_ROOT, key);
    const bytes = fs.readFileSync(abs);
    fs.rmSync(abs);
    const noFile = await verify();
    assert.equal(noFile.ok, false);
    assert.match(noFile.checks.find((c) => c.key === "file_hash")!.message, /not in storage/);
    fs.writeFileSync(abs, bytes);
    // The stored request body lists other documents than the template has.
    const original = (await tdb.get<{ crm_publish_payload: string }>("SELECT crm_publish_payload FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]))!.crm_publish_payload;
    const tampered = JSON.parse(original);
    tampered.allowedContentCmsDocumentIds = ["Alpha_P-0002"];
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify(tampered), lifecycleId]);
    // A link missing from the body is a defect.
    const cut = JSON.parse(original);
    cut.bodyText = cut.bodyText.replace(/^.*Dosing guide.*$/m, "");
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify(cut), lifecycleId]);
    const cutVerdict = await verify();
    assert.equal(cutVerdict.checks.find((c) => c.key === "placement")!.status, "fail");
    assert.match(cutVerdict.checks.find((c) => c.key === "placement")!.message, /Alpha_P-0002/);
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify(tampered), lifecycleId]);
    assert.equal((await verify()).checks.find((c) => c.key === "documents")!.status, "warn", "ids were sent although the links are in the body");
    // An HTML part that shows an address, or differs from the body, is a defect.
    const loud = JSON.parse(original);
    loud.bodyHtml = loud.bodyHtml.replace(/>Product brochure</, ">https://x.example/v/zzz<");
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify(loud), lifecycleId]);
    assert.equal((await verify()).checks.find((c) => c.key === "body_html")!.status, "fail");
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [original, lifecycleId]);
    assert.equal((await verify()).ok, true, "and green again once restored");
    // The rep fields travel in the request too: sent without them, or with other ones, the self-check says so.
    assert.deepEqual(JSON.parse(original).fields.map((f: { key: string }) => f.key), ["product_name"], "the request carries the template's fields");
    const noFields = JSON.parse(original);
    delete noFields.fields;
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify(noFields), lifecycleId]);
    assert.equal((await verify()).checks.find((c) => c.key === "rep_fields")!.status, "warn", "a request without the fields list is flagged");
    const otherFields = JSON.parse(original);
    otherFields.fields[0].label = "Something else";
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify(otherFields), lifecycleId]);
    assert.equal((await verify()).checks.find((c) => c.key === "rep_fields")!.status, "fail", "and so are different fields");
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [original, lifecycleId]);
    assert.equal((await verify()).ok, true, "green again");

    // A rejected push leaves the published template as it was.
    sfMessage = "rejected";
    const failing = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.includes("/email-template")) return new Response(JSON.stringify({ success: false, message: "boom" }), { status: 200 });
      return failing(input, init);
    }) as typeof fetch;
    try {
      const refused = await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin);
      assert.equal(refused.status, 502);
    } finally {
      globalThis.fetch = failing;
      sfMessage = null;
    }
    assert.equal((await adminCall("GET", `/crm/${lifecycleId}`, undefined, fx.users.admin)).json.crm_status, "published");
  });

  it("5d. with the switch off the earlier way still works: the element, ids and links in the template file", async () => {
    await tdb.run("UPDATE tenant_crm_oauth_settings SET inline_document_links_enabled = 0");
    sfMessage = null;
    const resent = await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin);
    assert.equal(resent.status, 200, JSON.stringify(resent.json));
    const sent = sfCalls.at(-1)!.body;
    assert.deepEqual(sent.allowedContentCmsDocumentIds, ["Alpha_P-0001", "Alpha_P-0002"]);
    assert.ok(sent.bodyText.includes("{{attachments}}"));
    assert.equal(sent.bodyHtml, undefined, "no HTML part when the links are not in the body");
    const file = (await (await fetch(sent.assetUrl.replace(/^https?:\/\/[^/]+/, app))).json()) as { attachments: Array<{ cmsDocumentId: string; url: string; main?: boolean }> };
    assert.deepEqual(file.attachments.map((a) => [a.cmsDocumentId, a.main === true, /\/v\/[A-Za-z0-9_-]{30,}$/.test(a.url)]), [["Alpha_P-0001", true, true], ["Alpha_P-0002", false, true]]);
    // The request itself carries the same ids with their CMS preview links: a document opens only through the CMS.
    assert.deepEqual(sent.attachments, file.attachments);
    assert.ok(!JSON.stringify(sent).includes("amazonaws"), "no storage address anywhere in the request");
    const verdict = (await adminCall("GET", `/crm/${lifecycleId}/verify-payload`, undefined, fx.users.admin)).json as { ok: boolean; checks: Array<{ key: string; status: string }> };
    assert.equal(verdict.ok, true, JSON.stringify(verdict.checks.filter((c) => c.status === "fail")));
    assert.equal(verdict.checks.find((c) => c.key === "file_attachments")?.status, "ok");
    assert.equal(verdict.checks.find((c) => c.key === "payload_attachments")?.status, "ok");
    // Documents as ids while Salesforce is not confirmed to use the preview links: a warning, never a failure.
    assert.equal(verdict.checks.find((c) => c.key === "id_mode_links")?.status, "warn");
    assert.equal(verdict.checks.find((c) => c.key === "storage_address")?.status, "ok");
    await tdb.run("UPDATE tenant_crm_oauth_settings SET salesforce_preview_links_enabled = 1");
    const confirmed = (await adminCall("GET", `/crm/${lifecycleId}/verify-payload`, undefined, fx.users.admin)).json as { ok: boolean; checks: Array<{ key: string; status: string }> };
    assert.equal(confirmed.checks.find((c) => c.key === "id_mode_links")?.status, "ok");
    await tdb.run("UPDATE tenant_crm_oauth_settings SET salesforce_preview_links_enabled = 0");

    // Only in this way does a sent email without a per-email link call mean its documents went out as storage addresses.
    const { documentLinkReport } = await import("../src/services/crmEmailLog.js");
    const { getCrmTemplateLifecycle } = await import("../src/services/crmEmailTemplates.js");
    const lcA = (await getCrmTemplateLifecycle(tdb, lifecycleId, TENANT_ID))!;
    const reportA = await documentLinkReport(tdb, TENANT_ID, lcA, "req-without-links", "sent");
    assert.deepEqual(reportA.documentLinks, { expected: 2, issued: 0 });
    assert.deepEqual(reportA.warnings, ["no_cms_document_links"]);

    await tdb.run("UPDATE tenant_crm_oauth_settings SET inline_document_links_enabled = 1");
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin)).status, 200);
    assert.deepEqual(sfCalls.at(-1)!.body.allowedContentCmsDocumentIds, [], "and back to links in the body");
  });

  it("5e. a branded template: the published bodyHtml is the theme's email, the documents are labels, the checks agree", async () => {
    // An Allergopharma tenant (slug allergopharma): it has the five brand themes.
    await appDb.run("UPDATE tenants SET slug = 'allergopharma' WHERE id = ?", [TENANT_ID]);
    try {
      await brandedTemplateSteps();
    } finally {
      await appDb.run("UPDATE tenants SET slug = 'hetero' WHERE id = ?", [TENANT_ID]);
    }
  });

  async function brandedTemplateSteps() {
    const resign = async () => {
      const { computeBindingHash } = await import("../src/services/crmEmailTemplates.js");
      const r = (await tdb.get<Record<string, any>>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]))!;
      const signed = computeBindingHash(r as never, {
        validFrom: r.approved_valid_from ?? null, validUntil: r.approved_valid_until ?? null,
        documentVersions: JSON.parse(r.approved_document_versions ?? "{}"),
      });
      await tdb.run("UPDATE crm_email_template_lifecycle SET approved_binding_hash = ? WHERE id = ?", [signed, lifecycleId]);
    };
    const themes = (await adminCall("GET", "/crm/themes?brand=ACAROID", undefined, fx.users.admin)).json as { themes: Array<{ id: string; primary: string }>; suggested: string | null };
    assert.equal(themes.suggested, "acaroid");
    assert.ok(themes.themes.some((t) => t.id === "allergovit" && t.primary === "#004f9f"));

    const prev = (await adminCall("POST", "/crm/preview", { themeId: "acaroid", subject: "Hi {{HCP Name}}", headline: "Back to full energy", bodyHtml: "<p>Dear {{HCP Name}}</p>{{attachments}}", documents: ["Product brochure"] }, fx.users.admin)).json as { html: string };
    assert.ok(prev.html.includes("#f9b22d") && prev.html.includes("Dr. Recipient") && prev.html.includes(">Product brochure</a>"));
    const plain = (await adminCall("POST", "/crm/preview", { subject: "Hi", bodyHtml: "<p>Plain</p>" }, fx.users.admin)).json as { html: string };
    assert.ok(!plain.html.includes("#f9b22d"), "no theme, no themed look");

    const row = (await tdb.get<{ body_html_snapshot: string }>("SELECT body_html_snapshot FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]))!;
    const mandatory = '<div data-cms-block="mandatory"><p>Prescribing information: see the local summary of product characteristics.</p></div>';
    const argument = '<div data-cms-block="argument" data-title="Efficacious">Proven in trials.</div>';
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET theme_id = 'acaroid', headline_snapshot = 'Back to full energy', body_html_snapshot = ?, footer_text = ? WHERE id = ?",
      [row.body_html_snapshot + argument + mandatory, "Example Pharma GmbH\nMain Street 1, 12345 City", lifecycleId],
    );
    // The test edits the approved email in place. For real, a change goes through a new approval, which signs the new
    // binding hash (P0-5); resign() stands in for that approval.
    await resign();

    const resent = await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin);
    assert.equal(resent.status, 200, JSON.stringify(resent.json));
    const sent = sfCalls.at(-1)!.body;
    assert.ok(typeof sent.bodyHtml === "string" && sent.bodyHtml.startsWith("<!DOCTYPE html>"));
    assert.ok(sent.bodyHtml.includes("#f9b22d"));
    assert.match(sent.bodyHtml, /<a href='https?:\/\/[^']+\/v\/[A-Za-z0-9_-]{30,}'[^>]*>Product brochure<\/a>/);
    // What Salesforce receives has nothing JSON escapes: no \" and no \n, so a receiver that keeps the raw text still shows images and colours.
    assert.ok(!JSON.stringify(sent).includes('\\"') && !sent.bodyHtml.includes("\n") && !sent.bodyHtml.includes("\\"), "bodyHtml is free of JSON escapes");
    assert.ok(!sent.bodyHtml.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").includes("/v/"), "no address is visible");
    assert.deepEqual(sent.allowedContentCmsDocumentIds, []);
    assert.match(sent.bodyHtml, /<img src='https?:\/\/[^']+\/api\/public-brand\/logo-acaroid\.png'/);
    assert.match(sent.bodyHtml, /\/api\/public-brand\/hero-acaroid\.jpg/);
    assert.match(sent.bodyHtml, /\/api\/public-brand\/logo-allergopharma\.png/);
    // The images are public (an email client has no session), and only the fixed set of files.
    const logo = await fetch(`${app}/api/public-brand/logo-acaroid.png`);
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get("content-type"), "image/png");
    // helmet's default (same-origin) would make a browser refuse the picture in the sandboxed preview and in webmail.
    assert.equal(logo.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal((await fetch(`${app}/api/public-brand/hero-acaroid.jpg`)).headers.get("content-type"), "image/jpeg");
    for (const bad of ["nope.png", "..%2f..%2fpackage.json", "logo-acaroid.svg", "LOGO-ACAROID.png"]) {
      assert.equal((await fetch(`${app}/api/public-brand/${bad}`)).status, 404, bad);
    }
    assert.ok(sent.bodyText.startsWith("Back to full energy\n\n"), "the plain text says the headline too");
    assert.ok(sent.bodyText.includes("Efficacious") && sent.bodyText.includes("Prescribing information"), "block titles and the mandatory text are in the plain text");

    // The designer's footer replaces the standard address, and a styled word reaches the doctor.
    await tdb.run("UPDATE crm_email_template_lifecycle SET footer_text = 'Acme Pharma, Main Street 1', body_html_snapshot = body_html_snapshot || ? WHERE id = ?", ['<p><span style="font-size:18px">Big</span></p>', lifecycleId]);
    await resign();
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin)).status, 200);
    const footed = sfCalls.at(-1)!.body;
    assert.ok(footed.bodyHtml.includes("Acme Pharma, Main Street 1") && !footed.bodyHtml.includes("Hermann-Körner"));
    assert.ok(footed.bodyHtml.includes("font-size:18px"));
    const prevFooter = (await adminCall("POST", "/crm/preview", { themeId: "acaroid", subject: "s", bodyHtml: "<p>x</p>", footer: "Preview footer" }, fx.users.admin)).json as { html: string };
    assert.ok(prevFooter.html.includes("Preview footer"));
    const detail = (await adminCall("GET", `/crm/${lifecycleId}`, undefined, fx.users.admin)).json as { previewHtml: string };
    assert.ok(detail.previewHtml.includes("#f9b22d") && detail.previewHtml.includes("/api/public-brand/logo-acaroid.png"));

    const verify = async () => (await adminCall("GET", `/crm/${lifecycleId}/verify-payload`, undefined, fx.users.admin)).json as { ok: boolean; checks: Array<{ key: string; status: string; message: string }> };
    const good = await verify();
    // The test server is on http: the pictures would not load in a mail app, which is a warning to fix the address.
    const look = good.checks.find((c) => c.key === "body_html")!;
    assert.equal(look.status, /^https:/.test(process.env.PUBLIC_BASE_URL ?? "") ? "ok" : "warn", look.message);
    assert.match(look.message, /HTTPS|designed/);
    assert.equal(good.ok, true);

    // Documents sent as ids: the brand look is still sent, with the element kept in the HTML for Salesforce to fill.
    await tdb.run("UPDATE tenant_crm_oauth_settings SET inline_document_links_enabled = 0");
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin)).status, 200);
    const asIds = sfCalls.at(-1)!.body;
    assert.deepEqual(asIds.allowedContentCmsDocumentIds, ["Alpha_P-0001", "Alpha_P-0002"]);
    assert.ok(typeof asIds.bodyHtml === "string" && asIds.bodyHtml.startsWith("<!DOCTYPE html>") && asIds.bodyHtml.includes("#f9b22d"), "the brand look does not depend on the setting");
    assert.ok(asIds.bodyHtml.includes("{{attachments}}") && asIds.bodyText.includes("{{attachments}}"), "the element is in both parts");
    assert.ok(!asIds.bodyHtml.includes("/v/"), "no document link is drawn: Salesforce adds the ones the rep picks");
    const idsLook = (await verify()).checks.find((c) => c.key === "body_html")!;
    assert.equal(idsLook.status, look.status, idsLook.message);
    // On http the message is about the pictures' address; on https it says what the HTML carries.
    assert.match(idsLook.message, /HTTPS|Attached documents element kept/);
    // The element taken out of the sent HTML: Salesforce would have nothing to fill, which the check reports.
    const storedIds = JSON.parse((await tdb.get<{ crm_publish_payload: string }>("SELECT crm_publish_payload FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]))!.crm_publish_payload);
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify({ ...storedIds, bodyHtml: storedIds.bodyHtml.replace(/\{\{\s*attachments\s*\}\}/i, "") }), lifecycleId]);
    const noElement = (await verify()).checks.find((c) => c.key === "body_html")!;
    assert.equal(noElement.status, "fail");
    assert.match(noElement.message, /\{\{attachments\}\} is missing/);
    await tdb.run("UPDATE tenant_crm_oauth_settings SET inline_document_links_enabled = 1");
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin)).status, 200);

    // A stored request whose HTML shows an address is a defect.
    const stored = JSON.parse((await tdb.get<{ crm_publish_payload: string }>("SELECT crm_publish_payload FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]))!.crm_publish_payload);
    const loud = { ...stored, bodyHtml: stored.bodyHtml.replace(">Product brochure<", ">https://x.example.com/v/zzz<") };
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ?", [JSON.stringify(loud), lifecycleId]);
    const bad = await verify();
    assert.equal(bad.checks.find((c) => c.key === "body_html")?.status, "fail");

    // Back to the plain layout: no theme, and the checks follow.
    await tdb.run("UPDATE crm_email_template_lifecycle SET theme_id = NULL, footer_text = NULL, headline_snapshot = NULL, body_html_snapshot = ? WHERE id = ?", [row.body_html_snapshot, lifecycleId]);
    await resign();
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin)).status, 200);
    assert.ok(!String(sfCalls.at(-1)!.body.bodyHtml).startsWith("<!DOCTYPE"), "the plain layout again");
    assert.equal((await verify()).ok, true);
  }

  it("6. Salesforce reports the send; the CMS shows which template was used and that the document was viewed", async () => {
    const r = await sfCall("/crm/email-log", { requestId: "email-e2e-1", cmsDocumentId: cmsId, status: "sent", recipientEmail: "dr.rao@clinic.example" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.matched, true);
    // The documents' links are in the body of this template: nothing is expected from a per-email call, so no warning.
    assert.equal(r.json.documentLinks, undefined);
    assert.equal(r.json.warnings, undefined);
    const bare = await sfCall("/crm/email-log", { requestId: "email-e2e-nolinks", cmsDocumentId: cmsId, status: "sent", recipientEmail: "dr.rao@clinic.example" });
    assert.equal(bare.status, 200);
    assert.equal(bare.json.documentLinks, undefined);
    assert.equal(bare.json.warnings, undefined, "an email without a per-email link call is normal when the links are in the body");
    const history = ((await adminCall("GET", `/crm/${lifecycleId}`)).json.sendHistory as any[]);
    assert.equal(history.find((h) => (h.request_id ?? h.requestId) === "email-e2e-nolinks").viewLinksMissing, false);
    assert.equal(history.find((h) => (h.request_id ?? h.requestId) === "email-e2e-1").viewLinksMissing, false);

    const lib = (await adminCall("GET", "/crm/library")).json.templates as any[];
    assert.equal(lib.find((t) => t.eventType === templateKey).lifecycle.emailsSent, 2, "both reported emails count");
    const detail = (await adminCall("GET", `/crm/${lifecycleId}`)).json;
    const row = (detail.sendHistory as any[]).find((h) => h.requestId === "email-e2e-1" || h.request_id === "email-e2e-1");
    assert.ok(row, "the email is in the history");
    const views = (row.documentViews ?? []) as Array<{ cmsDocumentId: string; viewCount: number }>;
    assert.equal(views.length, 2, "one link per document of the email");
    assert.ok((views.find((v) => v.cmsDocumentId === "Alpha_P-0002")?.viewCount ?? 0) >= 1, "the document the doctor opened shows its view");
    assert.equal(views.find((v) => v.cmsDocumentId === "Alpha_P-0001")?.viewCount, 0, "the one never opened shows none");
  });

  it("6b. the review list filters by brand, product and type; it reports the choices and the counts per status", async () => {
    const list = async (qs = "") => (await adminCall("GET", `/crm${qs ? `?${qs}` : ""}`, undefined, fx.users.admin)).json as {
      total: number; rows: Array<{ id: number }>;
      statusCounts: Record<string, number>;
      facets: { brand: Array<{ value: string; label: string; count: number }>; product: Array<{ value: string; count: number }>; type: Array<{ value: string; count: number }> };
    };
    const all = await list();
    assert.ok(all.rows.some((r) => r.id === lifecycleId));
    assert.ok((all.statusCounts.published ?? 0) >= 1, "the counts per status come with the list");
    const brand = all.facets.brand.find((b) => b.count > 0)!;
    const product = all.facets.product.find((p) => p.count > 0)!;
    assert.ok(brand && product && all.facets.type.length > 0, "the choices of the three filters come with the list");

    const byBrand = await list(`brand=${encodeURIComponent(brand.value)}`);
    assert.ok(byBrand.rows.some((r) => r.id === lifecycleId));
    // Several values of one filter: any of them; the repeated parameter is the API's list syntax.
    assert.ok((await list(`brand=Nope&brand=${encodeURIComponent(brand.value)}`)).rows.some((r) => r.id === lifecycleId));
    const none = await list("brand=Nope");
    assert.equal(none.total, 0);
    assert.deepEqual(none.statusCounts, {}, "the status counts follow the filters");
    assert.deepEqual(none.facets.brand, all.facets.brand, "the choices do not shrink with the filters");
    assert.ok((await list(`product=${encodeURIComponent(product.value)}&type=${encodeURIComponent(all.facets.type[0].value)}`)).rows.some((r) => r.id === lifecycleId), "the filters combine");
    assert.equal((await list("type=non_promotional")).total, 0);
    assert.equal((await list("product=1;DROP")).total, 0, "a value that is no product id matches nothing, and runs nothing");
  });

  it("7. recalling the email ends the doctor's access at once", async () => {
    assert.equal((await sfCall("/crm/view-links/revoke", { requestId: "email-e2e-1", reason: "wrong recipient" })).json.revoked, 2, "every link of the email");
    resetPublicViewLimits();
    assert.equal((await doctor(token)).status, 404);
    assert.equal((await doctor(`${token}/file`)).status, 404);
  });

  it("8. withdrawing the template closes its file link", async () => {
    const link = sfCalls[0].body.assetUrl as string;
    const open = () => fetch(link.replace(/^https?:\/\/[^/]+/, app));
    resetPublicTemplateLimits();
    assert.equal((await open()).status, 200, "open while published");
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/withdraw`, { localOnly: true, reason: "retired" }, fx.users.admin)).status, 200);
    assert.equal((await open()).status, 404, "closed once withdrawn");
    assert.equal((await adminCall("POST", `/crm/${lifecycleId}/resync`, {}, fx.users.admin)).status, 409, "a withdrawn template cannot be sent again");
    resetPublicViewLimits();
    assert.equal((await doctor(templateToken)).status, 404, "so are the template's own preview links");
    assert.equal((await doctor(`${templateToken}/file`)).status, 404);
  });

  it("9. switching Approved Email off hides the workspace and refuses Salesforce", async () => {
    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_template_enabled = 0");
    assert.equal((await adminCall("GET", "/crm/library")).status, 404);
    assert.equal((await sfCall("/crm/view-links", { requestId: "x", templateCmsDocumentId: cmsId, documents: ["Alpha_P-0002"] })).json.error, "crm_email_disabled");
    await tdb.run("UPDATE tenant_crm_oauth_settings SET email_template_enabled = 1");
  });
});
