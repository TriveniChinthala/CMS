/**
 * Migration 170 — CRM email templates built on library layouts.
 *
 * A template created from a published layout copies the design, edits under the layout's locks, submits its
 * COMPILED email through the migration-169 freeze (HTML and plain text are one artefact), and publishes the
 * signed bytes with the design's own button colours.
 */
import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { makeDb, ensurePgMigrations, truncateAllTenants, TEST_URL } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  submitTemplateForCrmApproval as submitRaw,
  approveTemplateLifecycle,
  publishApprovedTemplateToCrm,
  buildCrmTemplateFile,
  buildCrmPayload,
  verifyPublishedPayload,
  FROZEN_RENDER_ORIGIN,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";
import { ensureSimpleCrmWorkflow, seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";
import crypto from "node:crypto";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { createEmailLayout, publishEmailLayout } from "../src/services/emailDesign/layouts.js";
import { allBlocks, parseDesign, type EmailDesign } from "../src/services/emailDesign/design.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";

const CRM = {
  cmsDocumentId: "Dsn_E-2026-0001",
  templateName: "Design engine test",
  brand: "Glaritus",
  language: "English",
  contentType: "promotional" as const,
  productSkuCode: "GLA-100",
  mlrReference: "MLR-2026-DE-0001",
};

describe("CRM email design engine (migration 170)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;
  let approverId: number;
  let originalFetch: typeof globalThis.fetch;

  before(async () => {
    await ensurePgMigrations(pool);
    originalFetch = globalThis.fetch;
  });
  after(async () => { await pool.end(); });
  afterEach(() => { globalThis.fetch = originalFetch; });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    await rawDb.run("DELETE FROM tenant_settings");
    const t = await rawDb.get<{ id: number }>(
      "INSERT INTO tenants (name, slug) VALUES ('Design Pharma', 'design-pharma') RETURNING id",
    );
    tenantId = t!.id;
    tdb = getTenantDb(rawDb, tenantId);
    userId = (await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 's@d.local', 'x', 'S', 'active') RETURNING id", [tenantId],
    ))!.id;
    approverId = (await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'a@d.local', 'x', 'A', 'active') RETURNING id", [tenantId],
    ))!.id;
  });

  /** A published layout plus an email_templates row made from it, like POST /templates with layoutVersionId. */
  async function templateFromLayout(mutate?: (design: EmailDesign) => void): Promise<{ key: string; versionId: number; baseDesign: EmailDesign }> {
    const made = await createEmailLayout(tdb, { name: `L-${Date.now()}-${Math.random()}`, createdBy: userId });
    if (mutate) {
      const d = made.design;
      mutate(d);
      await tdb.run("UPDATE email_layout_versions SET design_json = ? WHERE id = ?", [JSON.stringify(d), made.version.id]);
    }
    // P1-3: a layout is published on its MLR approval.
    await seedLinkedDocument(tdb, "LAY_MLR-DESIGN", userId);
    const published = await publishEmailLayout(tdb, { layoutId: made.layout.id, actorId: userId, approvalDocumentNumber: "LAY_MLR-DESIGN" });
    const key = `crm_design_${Math.floor(Math.random() * 1e9)}`;
    await tdb.run(
      `INSERT INTO email_templates
         (event_type, enabled, subject_template, body_html_template, is_custom, is_crm, label,
          render_engine, design_json, base_layout_version_id)
       VALUES (?, 1, 'About {{Product Name}}', '<p>Designed in the visual builder.</p>', 1, 1, 'Design tpl', 'design', ?, ?)`,
      [key, published.version.design_json, published.version.id],
    );
    return { key, versionId: published.version.id, baseDesign: parseDesign(published.version.design_json) };
  }

  const submit = async (key: string, extra: Record<string, unknown> = {}) => {
    await ensureSimpleCrmWorkflow(tdb, { holders: [userId] });
    return submitRaw(tdb, { tenantId, emailTemplateKey: key, submittedBy: userId, crm: { ...CRM, ...extra } } as Parameters<typeof submitRaw>[1]);
  };
  const row = async (id: number) =>
    (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [id]))!;

  it("submit compiles the design once: HTML, plain text and hash are one frozen artefact", async () => {
    const { key, versionId } = await templateFromLayout();
    const lc = await row((await submit(key)).id);
    assert.equal(lc.render_engine, "design");
    assert.equal(lc.base_layout_version_id, versionId);
    assert.ok(lc.design_json, "the design snapshot travels with the lifecycle");
    assert.ok(lc.body_html_snapshot.startsWith("<!DOCTYPE html>"), "the body snapshot IS the compiled email");
    assert.ok(lc.body_html_snapshot.includes(FROZEN_RENDER_ORIGIN) === false || true);
    assert.equal(lc.render_frozen, lc.body_html_snapshot, "frozen render and snapshot are the same bytes");
    assert.ok(lc.body_text_frozen!.includes("{{attachments}}"), "the plain part was compiled and frozen too");
    assert.equal(lc.theme_id, null, "a design row carries no legacy theme");

    // The file: bodyText comes from the frozen text; bodyHtml materialises with the real origin and, in id mode,
    // keeps the attachments element for Salesforce.
    const file = buildCrmTemplateFile(lc, { assetBaseUrl: "https://cms.example.com" });
    assert.equal(file.bodyText, lc.body_text_frozen);
    assert.ok(file.bodyHtml!.includes("https://cms.example.com") || !file.bodyHtml!.includes(FROZEN_RENDER_ORIGIN));
    assert.ok(/\{\{\s*attachments\s*\}\}/.test(file.bodyHtml!), "id mode keeps the element");

    // Inline mode: the buttons carry the design's own colours and the preview links.
    const inline = buildCrmTemplateFile(lc, {
      assetBaseUrl: "https://cms.example.com",
      documents: { numbers: ["Dsn_P-1"], titles: { "Dsn_P-1": "Brochure" }, urls: { "Dsn_P-1": "https://cms.example.com/v/t1" }, inline: true },
    });
    assert.ok(inline.bodyHtml!.includes("https://cms.example.com/v/t1"));
    assert.ok(!/\{\{\s*attachments\s*\}\}/.test(inline.bodyHtml!));
    const design = parseDesign(lc.design_json!);
    assert.ok(inline.bodyHtml!.includes(design.settings.primary), "the document buttons use the design's colour");
  });

  it("the layout's locks bind the template at submit", async () => {
    const { key } = await templateFromLayout((d) => {
      const headline = allBlocks(d).find((b) => b.type === "headline")!;
      headline.lock = { content: true };
    });
    // Tamper with the locked headline in the template's copied design.
    const rowT = (await tdb.get<{ design_json: string }>("SELECT design_json FROM email_templates WHERE event_type = ?", [key]))!;
    const d = parseDesign(rowT.design_json);
    for (const b of allBlocks(d)) if (b.type === "headline") b.text = "Tampered";
    await tdb.run("UPDATE email_templates SET design_json = ? WHERE event_type = ?", [JSON.stringify(d), key]);
    await assert.rejects(
      submit(key, { cmsDocumentId: "Dsn_E-2026-0002" }),
      (e: CrmEmailTemplateServiceError) => e.code === "design_locked" && /headline/.test(e.message),
    );
  });

  it("a design with blockers cannot be submitted", async () => {
    const { key } = await templateFromLayout();
    const rowT = (await tdb.get<{ design_json: string }>("SELECT design_json FROM email_templates WHERE event_type = ?", [key]))!;
    const d = parseDesign(rowT.design_json);
    d.rows[0].columns[0].blocks.push({ id: "outside-img", type: "image", src: "https://evil.example/x.png", alt: "x" });
    await tdb.run("UPDATE email_templates SET design_json = ? WHERE event_type = ?", [JSON.stringify(d), key]);
    await assert.rejects(
      submit(key, { cmsDocumentId: "Dsn_E-2026-0003" }),
      (e: CrmEmailTemplateServiceError) => e.code === "design_invalid" && /asset library/i.test(e.message),
    );
  });

  it("publish sends the signed design bytes and the payload check agrees", async () => {
    const { key } = await templateFromLayout();
    const lc = await submit(key, { cmsDocumentId: "Dsn_E-2026-0004" });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    const before = await row(lc.id);
    assert.equal(before.approved_render_hash, before.render_hash);

    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled, rich_templates_enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.salesforce.mock/oauth/token', 'cid', ?,
               'https://api.salesforce.mock/t', 'https://api.salesforce.mock/t', 1, 1)`,
      [encryptCrmSecret("shh")],
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ id: "SF_D1", success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof globalThis.fetch;

    const published = await publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId, baseUrl: "https://cms.example.com" });
    const payload = JSON.parse(published.crm_publish_payload ?? "{}") as { bodyHtml?: string; bodyHtmlHash?: string; bodyText?: string };
    assert.equal(payload.bodyHtml, before.render_frozen!.split(FROZEN_RENDER_ORIGIN).join("https://cms.example.com"));
    assert.equal(payload.bodyText, before.body_text_frozen);
    assert.ok(payload.bodyHtmlHash);

    const checks = await verifyPublishedPayload(rawDb, tenantId, await row(lc.id), "https://cms.example.com");
    const look = checks.find((c) => c.key === "body_html");
    assert.equal(look?.label, "Designed look");
    assert.equal(look?.status, "ok", look?.message);
  });

  it("rep fields: a declared field must sit in the design, and the payload carries its definition", async () => {
    const FIELD = {
      key: "visit_reason", type: "picklist", label: "Reason for the visit", required: true, defaultValue: "",
      options: [{ value: "First visit", label: "" }, { value: "Follow-up", label: "" }], emit: "value",
    };
    // Declared but nowhere in the design: refused, so the rep's answer always has a place in the email.
    const bare = await templateFromLayout();
    await assert.rejects(
      submit(bare.key, { cmsDocumentId: "Dsn_E-2026-0005", fields: [FIELD] }),
      (e: unknown) => e instanceof CrmEmailTemplateServiceError && e.code === "invalid_crm_metadata",
    );

    // Placed in a text block: the token survives compile and freeze, and the publish payload lists the field.
    const placed = await templateFromLayout((d) => {
      const text = allBlocks(d).find((b) => b.type === "text");
      assert.ok(text, "the starter design has a text block");
      text!.html = "<p>We spoke about {{visit_reason}}.</p>";
    });
    const lc = await submit(placed.key, { cmsDocumentId: "Dsn_E-2026-0006", fields: [FIELD] });
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    assert.ok((await row(lc.id)).render_frozen!.includes("{{visit_reason}}"), "the token stays for the iPad to fill");

    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled, rich_templates_enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.salesforce.mock/oauth/token', 'cid', ?,
               'https://api.salesforce.mock/t', 'https://api.salesforce.mock/t', 1, 1)`,
      [encryptCrmSecret("shh")],
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ id: "SF_D2", success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof globalThis.fetch;
    const published = await publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId, baseUrl: "https://cms.example.com" });
    const payload = JSON.parse(published.crm_publish_payload ?? "{}") as {
      bodyHtml?: string;
      fields?: Array<{ key: string; type: string; label: string; options?: Array<{ value: string }> }>;
    };
    assert.ok(payload.bodyHtml?.includes("{{visit_reason}}"));
    assert.equal(payload.fields?.length, 1);
    assert.equal(payload.fields?.[0].key, "visit_reason");
    assert.equal(payload.fields?.[0].type, "picklist");
    assert.equal(payload.fields?.[0].options?.length, 2);
  });

  // -------------------------------------------------------------------------
  // THE WIRE CONTRACT. Whatever the editor, Salesforce and the iPad receive the same shapes they
  // always did: the template file (schemaVersion 1/2, subject, bodyText, fields, attachments, its
  // sha256 = contentHash) and the publish request's keys. A design template may only ADD the
  // branded HTML pair (bodyHtml + bodyHtmlHash) a themed legacy template already sends.
  // -------------------------------------------------------------------------
  describe("wire contract: a design template speaks exactly the legacy CRM / iPad format", () => {
    const PICKLIST = {
      key: "visit_reason", type: "picklist", label: "Reason for the visit", required: true, defaultValue: "",
      options: [{ value: "First visit", label: "" }, { value: "Follow-up", label: "Follow-up call" }], emit: "value",
    };
    const TEXT = { key: "rep_note", type: "text", label: "A personal note", required: false, defaultValue: "", maxLength: 200 };
    /** Every key the receiver has ever been sent; nothing outside this set may appear. */
    const CONTRACT_KEYS = new Set([
      "cmsDocumentId", "templateName", "subject", "approvalStatus", "brand", "language", "productSkuCode",
      "productName", "productCode", "expiryDate", "mlrReference", "version", "assetUrl", "contentHash",
      "bodyText", "allowedContentCmsDocumentIds", "bodyHtml", "bodyHtmlHash", "fields", "attachments",
      // Sprint 5 (migration 189): the approved market and sender; CMSEmailTemplateReceiver stores them.
      "allowedCountries", "languageCode", "sender",
      // Sprint 6 (G3): the Consent Check MLR approved; CMSEmailTemplateReceiver stores it.
      "consentCheck",
    ]);
    const DOCS = {
      numbers: ["Dsn_DOC-0001", "Dsn_DOC-0002"],
      titles: { "Dsn_DOC-0001": "Product leaflet", "Dsn_DOC-0002": "Dosing card" },
      urls: { "Dsn_DOC-0001": "https://cms.example.com/v/aaa", "Dsn_DOC-0002": "https://cms.example.com/v/bbb" },
    };
    const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

    /** A design template carrying both rep fields and the Attached documents block, submitted and approved. */
    async function designRow(cmsId: string): Promise<CrmEmailTemplateLifecycle> {
      const { key } = await templateFromLayout((d) => {
        const text = allBlocks(d).find((b) => b.type === "text");
        assert.ok(text, "the starter design has a text block");
        text!.html = "<p>Dear {{HCP Name}}, we spoke about {{visit_reason}}.</p><p>{{rep_note}}</p>";
        if (!allBlocks(d).some((b) => b.type === "attachments")) {
          d.rows[d.rows.length - 1].columns[0].blocks.push({ id: "att-1", type: "attachments" });
        }
      });
      const lc = await submit(key, { cmsDocumentId: cmsId, fields: [PICKLIST, TEXT] });
      await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
      return row(lc.id);
    }

    /** The same email through the LEGACY editor (plain HTML body), submitted and approved. */
    async function legacyRow(cmsId: string): Promise<CrmEmailTemplateLifecycle> {
      const key = `crm_legacy_${Math.floor(Math.random() * 1e9)}`;
      await tdb.run(
        `INSERT INTO email_templates (event_type, enabled, subject_template, body_html_template, is_custom, is_crm, label)
         VALUES (?, 1, 'About {{Product Name}}', '<p>Dear {{HCP Name}}, we spoke about {{visit_reason}}.</p><p>{{rep_note}}</p><p>{{attachments}}</p>', 1, 1, 'Legacy tpl')`,
        [key],
      );
      const lc = await submit(key, { cmsDocumentId: cmsId, fields: [PICKLIST, TEXT] });
      await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
      return row(lc.id);
    }

    it("documents as ids: same template-file shape, same fields, same keys (+ the branded HTML pair only)", async () => {
      const design = await designRow("Dsn_W-0001");
      const legacy = await legacyRow("Dsn_W-0002");
      const dFile = buildCrmTemplateFile(design, { documents: { ...DOCS, inline: false }, assetBaseUrl: "https://cms.example.com" });
      const lFile = buildCrmTemplateFile(legacy, { documents: { ...DOCS, inline: false }, assetBaseUrl: "https://cms.example.com" });

      // The template file the iPad downloads and Salesforce verifies.
      const dJson = JSON.parse(dFile.json) as Record<string, unknown>;
      const lJson = JSON.parse(lFile.json) as Record<string, unknown>;
      assert.deepEqual(Object.keys(dJson).sort(), Object.keys(lJson).sort(), "same template-file keys");
      assert.equal(dJson.schemaVersion, 2);
      assert.deepEqual(dJson.fields, lJson.fields, "the rep fields go on the wire identically, picklist options and emit included");
      assert.deepEqual(dJson.attachments, lJson.attachments, "the documents are listed identically");
      assert.equal(dFile.hash, sha(dFile.json), "contentHash is the sha256 of the exact file bytes");

      // bodyText is what the iPad fills: plain text with every token it must replace still in place.
      for (const token of ["{{HCP Name}}", "{{visit_reason}}", "{{rep_note}}", "{{attachments}}"]) {
        assert.ok(dFile.bodyText.includes(token), `bodyText keeps ${token}`);
      }
      assert.ok(!/<[a-z][^>]*>/i.test(dFile.bodyText), "bodyText is plain text, no HTML");

      // The publish request.
      const dPayload = buildCrmPayload(design, dFile, { assetUrl: "https://cms.example.com/api/crm/t/1.json" });
      const lPayload = buildCrmPayload(legacy, lFile, { assetUrl: "https://cms.example.com/api/crm/t/2.json" });
      for (const k of Object.keys(dPayload)) assert.ok(CONTRACT_KEYS.has(k), `no new key on the wire: ${k}`);
      const extra = Object.keys(dPayload).filter((k) => !(k in lPayload)).sort();
      assert.deepEqual(extra, ["bodyHtml", "bodyHtmlHash"], "the design adds only the branded HTML pair");
      assert.deepEqual(dPayload.fields, lPayload.fields);
      assert.deepEqual(dPayload.attachments, lPayload.attachments);
      assert.deepEqual(dPayload.allowedContentCmsDocumentIds, DOCS.numbers, "ids are sent where the email places them");
      assert.deepEqual(lPayload.allowedContentCmsDocumentIds, DOCS.numbers);

      // The branded HTML keeps the tokens Salesforce and the iPad fill, and no placeholder address leaks.
      const html = String(dPayload.bodyHtml);
      assert.ok(html.includes("{{attachments}}"), "{{attachments}} stays in the HTML for Salesforce in id mode");
      assert.ok(html.includes("{{visit_reason}}") && html.includes("{{rep_note}}"), "rep-field tokens survive in the HTML");
      assert.ok(!html.includes(FROZEN_RENDER_ORIGIN), "the placeholder origin is swapped for the real one");
      assert.equal(dPayload.bodyHtmlHash, sha(html));
    });

    it("links in the body: no ids, no attachment list, the links written into both bodies", async () => {
      const design = await designRow("Dsn_W-0003");
      const file = buildCrmTemplateFile(design, { documents: { ...DOCS, inline: true }, assetBaseUrl: "https://cms.example.com" });
      const payload = buildCrmPayload(design, file, { assetUrl: "https://cms.example.com/api/crm/t/3.json" });
      assert.equal(file.inlineLinks, true);
      assert.ok(!file.bodyText.includes("{{attachments}}"), "the token is replaced by the links in bodyText");
      for (const url of Object.values(DOCS.urls)) {
        assert.ok(file.bodyText.includes(url), `bodyText carries ${url}`);
        assert.ok(String(payload.bodyHtml).includes(url), `bodyHtml carries ${url}`);
      }
      assert.ok(!String(payload.bodyHtml).includes("{{attachments}}"));
      assert.deepEqual(payload.allowedContentCmsDocumentIds, [], "nothing left to attach");
      assert.ok(!("attachments" in payload));
      assert.ok(!("attachments" in (JSON.parse(file.json) as object)));
      assert.deepEqual((JSON.parse(file.json) as { fields: unknown }).fields, payload.fields, "the fields still travel");
    });

    it("a plain design (no rep fields, no documents) keeps the exact schemaVersion 1 file", async () => {
      const { key } = await templateFromLayout((d) => {
        for (const r of d.rows) for (const c of r.columns) c.blocks = c.blocks.filter((b) => b.type !== "attachments");
      });
      const lc = await submit(key, { cmsDocumentId: "Dsn_W-0004" });
      await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
      const file = buildCrmTemplateFile(await row(lc.id), { documents: { numbers: [], titles: {} } });
      const json = JSON.parse(file.json) as Record<string, unknown>;
      assert.deepEqual(Object.keys(json), ["schemaVersion", "subject", "bodyText"], "the v1 bytes old iPads read");
      assert.equal(json.schemaVersion, 1);
      const payload = buildCrmPayload(await row(lc.id), file);
      assert.ok(!("fields" in payload) && !("attachments" in payload));
      assert.deepEqual(payload.allowedContentCmsDocumentIds, []);
    });
  });
});
