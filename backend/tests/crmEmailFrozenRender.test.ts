/**
 * Migration 169 — the approved email is the email that is sent.
 *
 * A branded template's HTML is frozen at submit, refreshed on detail changes, signed at approval, and sent
 * byte-for-byte at publish with only two substitutions (the CMS origin, and the document buttons in inline mode).
 * Documents are re-checked when a person approves, publishes or re-sends.
 */
import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import { makeDb, ensurePgMigrations, truncateAllTenants, TEST_URL } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  submitTemplateForCrmApproval as submitRaw,
  approveTemplateLifecycle,
  publishApprovedTemplateToCrm,
  updateCrmMetadata,
  materializeFrozenRender,
  assertTemplateDocumentsEligible,
  latestLifecycleUnderReview,
  FROZEN_RENDER_ORIGIN,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";
import { ensureSimpleCrmWorkflow } from "./helpers/crmWorkflowFixture.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { getTheme } from "../src/services/crmEmailThemes.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";

const sha256 = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

const THEMED_CRM = {
  cmsDocumentId: "Allergo_E-2026-9001",
  templateName: "Frozen test",
  brand: "ACAROID",
  language: "English",
  contentType: "promotional" as const,
  productSkuCode: "ACA-100",
  mlrReference: "MLR-2026-AC-0001",
  theme: "acaroid",
  // P0-6: a branded email names its sender; there is no address from code any more.
  footer: "Example Pharma GmbH\nMain Street 1, 12345 City",
};

describe("CRM email frozen render (migration 169)", () => {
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
    // The slug grants the Allergopharma brand themes (themesForTenant).
    const t = await rawDb.get<{ id: number }>(
      "INSERT INTO tenants (name, slug) VALUES ('Allergopharma Frozen', 'allergopharma-frozen') RETURNING id",
    );
    tenantId = t!.id;
    tdb = getTenantDb(rawDb, tenantId);
    const u = await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'sub@frozen.local', 'x', 'Sub', 'active') RETURNING id",
      [tenantId],
    );
    userId = u!.id;
    const a = await rawDb.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'app@frozen.local', 'x', 'App', 'active') RETURNING id",
      [tenantId],
    );
    approverId = a!.id;
    await tdb.run(
      `INSERT INTO email_templates
         (event_type, is_custom, label, subject_template, body_html_template, headline_template, preheader_template, cta_label, enabled)
       VALUES ('frozen_tpl', 1, 'Frozen', 'About {{Product Name}}',
               '<p>Dear {{HCP Name}}.</p><div data-cms-block="mandatory"><p>Prescribing information: see the local SmPC.</p></div>',
               'Hello', 'Pre', 'Go', 1)`,
    );
  });

  const submit = async (extra: Record<string, unknown> = {}) => {
    await ensureSimpleCrmWorkflow(tdb, { holders: [userId] });
    return submitRaw(tdb, {
      tenantId,
      emailTemplateKey: "frozen_tpl",
      submittedBy: userId,
      crm: { ...THEMED_CRM, ...extra },
    } as Parameters<typeof submitRaw>[1]);
  };

  const row = async (id: number) =>
    (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [id]))!;

  it("submit freezes the themed HTML with the placeholder origin; approval signs its hash", async () => {
    const lc = await submit();
    const r = await row(lc.id);
    assert.ok(r.render_frozen, "the branded HTML is frozen at submit");
    assert.ok(r.render_frozen!.includes(FROZEN_RENDER_ORIGIN), "the CMS address is frozen as the placeholder");
    assert.equal(r.render_hash, sha256(r.render_frozen!));
    assert.equal(r.approved_render_hash, null, "nothing signed yet");

    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    const approved = await row(lc.id);
    assert.equal(approved.approved_render_hash, approved.render_hash, "the approver signed exactly the frozen bytes");
  });

  it("a plain template freezes nothing and behaves as before", async () => {
    const lc = await submit({ theme: null, cmsDocumentId: "Allergo_E-2026-9002" });
    const r = await row(lc.id);
    assert.equal(r.render_frozen, null);
    assert.equal(r.render_hash, null);
  });

  it("changing the CRM details refreshes the frozen HTML before anyone signs it", async () => {
    const lc = await submit();
    const before = await row(lc.id);
    await updateCrmMetadata(tdb, {
      lifecycleId: lc.id, tenantId, actorId: userId,
      crm: { ...THEMED_CRM, footer: "New Originator Line\nStreet 1, Town" },
    } as Parameters<typeof updateCrmMetadata>[1]);
    const after = await row(lc.id);
    assert.notEqual(after.render_hash, before.render_hash, "the frozen bytes follow the footer change");
    assert.ok(after.render_frozen!.includes("New Originator Line"));
  });

  it("materialize substitutes only the origin and the document buttons", () => {
    const theme = getTheme("acaroid")!;
    const frozen = `<html><img src='${FROZEN_RENDER_ORIGIN}/api/public-brand/logo-acaroid.png'><p style='x'>{{attachments}}</p></html>`;
    const inline = materializeFrozenRender(frozen, {
      palette: theme, baseUrl: "https://cms.example.com/",
      links: [{ label: "Brochure", url: "https://cms.example.com/v/tok1" }], inline: true,
    });
    assert.ok(!inline.includes(FROZEN_RENDER_ORIGIN), "the placeholder origin is gone");
    assert.ok(inline.includes("https://cms.example.com/api/public-brand/logo-acaroid.png"));
    assert.ok(inline.includes("https://cms.example.com/v/tok1"), "the document button carries the preview link");
    assert.ok(!/\{\{\s*attachments\s*\}\}/.test(inline), "the element was filled");
    assert.ok(!inline.includes('"'), "the spliced buttons are wire-safe like the rest");

    const idMode = materializeFrozenRender(frozen, { palette: theme, baseUrl: "https://cms.example.com", links: [{ label: "B" }], inline: false });
    assert.ok(/\{\{\s*attachments\s*\}\}/.test(idMode), "in id mode the element stays for Salesforce to fill");
  });

  it("publish sends the signed bytes and refuses when they changed after approval", async () => {
    const lc = await submit();
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    const secretEnc = encryptCrmSecret("shh");
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled, rich_templates_enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.salesforce.mock/oauth/token', 'cid', ?,
               'https://api.salesforce.mock/services/apexrest/templates', 'https://api.salesforce.mock/services/apexrest/templates', 1, 1)`,
      [secretEnc],
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ id: "SF_1", success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof globalThis.fetch;

    // Freeze tampering is visible: a different render_hash than the signed one refuses to publish.
    await tdb.run("UPDATE crm_email_template_lifecycle SET render_hash = 'not-what-was-signed' WHERE id = ?", [lc.id]);
    await assert.rejects(
      publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId, baseUrl: "https://cms.example.com" }),
      (e: CrmEmailTemplateServiceError) => e.code === "render_changed",
    );

    // With a consistent frozen artefact, what Salesforce receives is exactly those bytes, origin substituted.
    const sentinel = `<html><body><img src='${FROZEN_RENDER_ORIGIN}/api/public-brand/logo-acaroid.png'>SENTINEL-FROZEN</body></html>`;
    const h = sha256(sentinel);
    await tdb.run(
      "UPDATE crm_email_template_lifecycle SET render_frozen = ?, render_hash = ?, approved_render_hash = ? WHERE id = ?",
      [sentinel, h, h, lc.id],
    );
    // Stand in for the approval of that artefact: it signs the binding hash too (P0-5).
    {
      const { computeBindingHash } = await import("../src/services/crmEmailTemplates.js");
      const r = (await row(lc.id)) as unknown as Record<string, any>;
      await tdb.run("UPDATE crm_email_template_lifecycle SET approved_binding_hash = ? WHERE id = ?", [
        computeBindingHash(r as never, { validFrom: r.approved_valid_from ?? null, validUntil: r.approved_valid_until ?? null, documentVersions: JSON.parse(r.approved_document_versions ?? "{}") }),
        lc.id,
      ]);
    }

    const published = await publishApprovedTemplateToCrm(rawDb, { lifecycleId: lc.id, tenantId, baseUrl: "https://cms.example.com" });
    assert.equal(published.crm_status, "published");
    const payload = JSON.parse(published.crm_publish_payload ?? "{}") as { bodyHtml?: string; bodyHtmlHash?: string };
    assert.equal(payload.bodyHtml, sentinel.split(FROZEN_RENDER_ORIGIN).join("https://cms.example.com"),
      "the doctor gets the signed bytes, with only the CMS address filled in");
    assert.ok(payload.bodyHtml!.includes("SENTINEL-FROZEN"));
    assert.equal(payload.bodyHtmlHash, sha256(payload.bodyHtml!), "the payload names the exact HTML it carries");
  });

  it("a document recalled after submission blocks approval", async () => {
    // A document that was fine at submit and has been superseded since — the recall the re-check exists for.
    const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
    const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'ALG')");
    const wf = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
    const stage = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)", [wf]);
    await tdb.run(
      `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, superseded_at)
       VALUES (?, ?, 'Allergo_P-2026-7777', 'Dead doc', ?, ?, 'promotional', NOW())`,
      [ot, wf, stage, userId],
    );
    // The body must place {{attachments}} for ids to be accepted at submit.
    await tdb.run("UPDATE email_templates SET body_html_template = ? WHERE event_type = 'frozen_tpl'", [
      "<p>Dear {{HCP Name}}.</p><p>{{attachments}}</p>",
    ]);
    const lc = await submit({
      cmsDocumentId: "Allergo_E-2026-9003",
      allowedContentCmsDocumentIds: ["Allergo_P-2026-7777"],
    });
    await assert.rejects(
      approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId }),
      (e: CrmEmailTemplateServiceError) => e.code === "document_not_eligible" && /7777/.test(e.message),
    );
    await assert.rejects(
      assertTemplateDocumentsEligible(tdb, await row(lc.id), "publish"),
      (e: CrmEmailTemplateServiceError) => e.code === "document_not_eligible",
    );
  });

  it("the review lock: a pending submission locks the draft; a decision unlocks it", async () => {
    assert.equal(await latestLifecycleUnderReview(tdb, "frozen_tpl"), null, "no submission, no lock");
    const lc = await submit({ cmsDocumentId: "Allergo_E-2026-9004" });
    assert.equal(await latestLifecycleUnderReview(tdb, "frozen_tpl"), "in_mlr_review", "a version in MLR review locks editing");
    await approveTemplateLifecycle(tdb, { lifecycleId: lc.id, tenantId, approverId });
    assert.equal(await latestLifecycleUnderReview(tdb, "frozen_tpl"), null, "the decision unlocks the draft (edits become the next version)");
  });
});
