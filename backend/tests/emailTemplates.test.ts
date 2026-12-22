import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  escapeHtml,
  substituteTokens,
  findUnknownTokens,
  isKnownEventType,
  getTemplateOverride,
  getEnabledOverride,
  isValidCustomEventKey,
  extractTokens,
  substituteValues,
  getCustomTemplates,
  getCustomTemplate,
  TEMPLATE_TOKENS,
  DEFAULT_EDIT_TEMPLATES,
  sampleContext,
} from "../src/services/emailTemplates.js";
import type { NotificationContext } from "../src/services/notifications.js";

// ---------------------------------------------------------------------------
// Configurable email templates — engine regression tests
//   - token substitution escapes VALUES (XSS injection attempt)
//   - unknown tokens are stripped + reported
//   - per-event allowlists gate which tokens substitute
//   - override lookup: enabled vs disabled vs missing, tenant isolation
// ---------------------------------------------------------------------------

const CTX: NotificationContext = {
  document_number: "HET-2026-0001",
  document_title: 'Launch <script>alert("x")</script> Deck',
  document_url: "https://example.test/doc/1",
};

describe("emailTemplates — substitution", () => {
  it("escapes HTML in token values", () => {
    const r = substituteTokens(
      "<p>{{document_title}}</p>",
      "stage_transition_forward",
      CTX,
      "Dr. A",
    );
    assert.ok(!r.text.includes("<script>"));
    assert.ok(r.text.includes("&lt;script&gt;"));
    assert.equal(r.unknownTokens.length, 0);
  });

  it("substitutes recipient_name and document_number", () => {
    const r = substituteTokens(
      "Hi {{recipient_name}}, [{{document_number}}] moved.",
      "stage_transition_forward",
      CTX,
      "Dr. A",
    );
    assert.equal(r.text, "Hi Dr. A, [HET-2026-0001] moved.");
  });

  it("strips unknown tokens and reports them", () => {
    const r = substituteTokens(
      "X {{bogus_token}} Y",
      "stage_transition_forward",
      CTX,
      "Dr. A",
    );
    assert.equal(r.text, "X  Y");
    assert.deepEqual(r.unknownTokens, ["bogus_token"]);
  });

  it("tokens outside the event allowlist are treated as unknown", () => {
    // approval_code is not in the comment_mention allowlist
    const allowed = TEMPLATE_TOKENS.comment_mention.map((t) => t.token);
    assert.ok(!allowed.includes("approval_code"));
    const r = substituteTokens(
      "Code: {{approval_code}}",
      "comment_mention",
      { ...CTX, approval_code: "MED-001" },
      "Dr. A",
    );
    assert.ok(r.unknownTokens.includes("approval_code"));
    assert.ok(!r.text.includes("MED-001"));
  });

  it("findUnknownTokens scans multiple template parts", () => {
    const u = findUnknownTokens("stage_transition_forward", [
      "{{document_number}} ok",
      "{{nope}} bad",
      null,
      undefined,
    ]);
    assert.deepEqual(u, ["nope"]);
  });

  it("escapeHtml covers the five specials", () => {
    assert.equal(escapeHtml(`<a href="x">&'</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
  });
});

describe("emailTemplates — registry coverage", () => {
  it("all 29 events have tokens, defaults, and sample contexts", () => {
    const keys = Object.keys(TEMPLATE_TOKENS);
    // Count bumped 18 -> 19 by Roadmap #22's pi_updated_rereview, then 19 -> 24
    // by the Publishing module (migration 091): document_published,
    // content_recalled, publication_expiring, publication_unpublished and
    // scheduled_publish_failed. The number is asserted on purpose: adding an
    // EventType without also adding its tokens, default template and sample
    // context is exactly the omission this test exists to catch, and a soft
    // assertion would let it through. 24 -> 25: bulk_job_completed (migration
    // 106, asynchronous bulk document jobs). 25 -> 28: binder_document_filed,
    // binder_document_removed and binder_document_moved (owner notifications
    // for manual binder membership changes). 28 -> 29: bulk_documents_digest
    // (tracker M7, one summary per recipient per bulk action).
    assert.equal(keys.length, 29);
    for (const k of keys) {
      assert.ok(isKnownEventType(k), k);
      assert.ok(DEFAULT_EDIT_TEMPLATES[k as keyof typeof DEFAULT_EDIT_TEMPLATES].subjectTemplate.length > 0, k);
      assert.ok(DEFAULT_EDIT_TEMPLATES[k as keyof typeof DEFAULT_EDIT_TEMPLATES].bodyHtmlTemplate.length > 0, k);
      const ctx = sampleContext(k as keyof typeof TEMPLATE_TOKENS);
      assert.ok(Object.keys(ctx).length > 0, k);
    }
    assert.ok(!isKnownEventType("bogus_event"));
    assert.ok(isKnownEventType("mfa_otp"));
    assert.ok(TEMPLATE_TOKENS.mfa_otp.some((t) => t.token === "verification_code"));
    // AI Feature 2 added ai_precheck_findings to the same enum rather than
    // building a second notification path.
    assert.ok(isKnownEventType("ai_precheck_findings"));
    assert.ok(TEMPLATE_TOKENS.ai_precheck_findings.some((t) => t.token === "finding_count"));
    // Roadmap #22 followed the same pattern: a new union member with its own
    // tokens and template, NOT a second meaning overloaded onto rereview_due.
    assert.ok(isKnownEventType("pi_updated_rereview"));
    assert.ok(isKnownEventType("rereview_due"));
    assert.ok(TEMPLATE_TOKENS.pi_updated_rereview.some((t) => t.token === "pi_label"));
  });
});

const overridePool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const overrideDb = makeDb(overridePool);
let overrideTenant1Id: number;
let overrideTenant2Id: number;

describe("emailTemplates — override lookup", () => {
  before(async () => {
    await ensurePgMigrations(overridePool);
    const t1 = await overridePool.query("INSERT INTO tenants (name, slug) VALUES ('emailtpl-t1','emailtpl-t1') RETURNING id");
    overrideTenant1Id = t1.rows[0].id;
    const t2 = await overridePool.query("INSERT INTO tenants (name, slug) VALUES ('emailtpl-t2','emailtpl-t2') RETURNING id");
    overrideTenant2Id = t2.rows[0].id;

    await overridePool.query(
      "INSERT INTO email_templates (tenant_id, event_type, enabled, subject_template, body_html_template) VALUES ($1,$2,$3,$4,$5)",
      [overrideTenant1Id, "stage_transition_forward", 1, "T1 custom subject", "<p>t1</p>"],
    );
    await overridePool.query(
      "INSERT INTO email_templates (tenant_id, event_type, enabled, subject_template, body_html_template) VALUES ($1,$2,$3,$4,$5)",
      [overrideTenant1Id, "document_created", 0, "T1 disabled subject", "<p>off</p>"],
    );
    await overridePool.query(
      "INSERT INTO email_templates (tenant_id, event_type, enabled, subject_template, body_html_template) VALUES ($1,$2,$3,$4,$5)",
      [overrideTenant2Id, "stage_transition_forward", 1, "T2 custom subject", "<p>t2</p>"],
    );
  });

  after(async () => {
    for (const tenantId of [overrideTenant1Id, overrideTenant2Id]) {
      await overridePool.query("DELETE FROM email_templates WHERE tenant_id = $1", [tenantId]);
      await overridePool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await overridePool.end().catch(() => undefined);
  });

  it("returns the enabled override for the right tenant", async () => {
    const tdb = getTenantDb(overrideDb, overrideTenant1Id);
    const row = await getEnabledOverride(tdb, "stage_transition_forward");
    assert.equal(row?.subject_template, "T1 custom subject");
  });

  it("disabled override: getTemplateOverride sees it, getEnabledOverride does not", async () => {
    const tdb = getTenantDb(overrideDb, overrideTenant1Id);
    assert.equal((await getTemplateOverride(tdb, "document_created"))?.enabled, 0);
    assert.equal(await getEnabledOverride(tdb, "document_created"), null);
  });

  it("missing override returns null (default template path)", async () => {
    const tdb = getTenantDb(overrideDb, overrideTenant1Id);
    assert.equal(await getEnabledOverride(tdb, "stage_transition_sendback"), null);
  });

  it("tenant isolation: tenant 2 never sees tenant 1 rows", async () => {
    const tdb2 = getTenantDb(overrideDb, overrideTenant2Id);
    assert.equal((await getEnabledOverride(tdb2, "stage_transition_forward"))?.subject_template, "T2 custom subject");
    assert.equal(await getEnabledOverride(tdb2, "document_created"), null);
  });
});

// ---------------------------------------------------------------------------
// Custom (admin-created) templates — key validation, token extraction,
// value substitution, and row lookup
// ---------------------------------------------------------------------------

describe("emailTemplates — custom template helpers", () => {
  it("isValidCustomEventKey: accepts snake_case, rejects bad shapes and built-ins", () => {
    assert.equal(isValidCustomEventKey("quarterly_reminder"), true);
    assert.equal(isValidCustomEventKey("a1_b2"), true);
    assert.equal(isValidCustomEventKey("Bad_Key"), false);
    assert.equal(isValidCustomEventKey("1starts_with_digit"), false);
    assert.equal(isValidCustomEventKey("has-dash"), false);
    assert.equal(isValidCustomEventKey("x"), false); // too short
    assert.equal(isValidCustomEventKey("a".repeat(65)), false); // too long
    assert.equal(isValidCustomEventKey("stage_transition_forward"), false); // built-in
    assert.equal(isValidCustomEventKey("document_expired"), false); // built-in
    assert.equal(isValidCustomEventKey("mfa_otp"), false); // built-in
  });

  it("extractTokens: unions tokens across fields, dedupes, ignores null", () => {
    const t = extractTokens([
      "{{quarter}} reminder for {{recipient_name}}",
      "<p>{{message}} — {{quarter}}</p>",
      null,
      undefined,
    ]);
    assert.deepEqual(t.sort(), ["message", "quarter", "recipient_name"]);
  });

  it("substituteValues: escapes values, auto-fills recipient_name, strips+reports missing", () => {
    const r = substituteValues(
      "<p>Hi {{recipient_name}}: {{message}} / {{absent}}</p>",
      { message: '<script>alert("x")</script>' },
      "Dr. <B> Bold",
    );
    assert.ok(!r.text.includes("<script>"));
    assert.ok(r.text.includes("&lt;script&gt;"));
    assert.ok(r.text.includes("Dr. &lt;B&gt; Bold"));
    assert.deepEqual(r.unknownTokens, ["absent"]);
    assert.ok(!r.text.includes("{{absent}}"));
  });

  it("substituteValues: empty-string value is allowed and not treated as missing", () => {
    const r = substituteValues("{{a}}", { a: "" }, "R");
    assert.deepEqual(r.unknownTokens, []);
    assert.equal(r.text, "");
  });
});

const customPool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const customDb = makeDb(customPool);
let customTenant1Id: number;
let customTenant2Id: number;

describe("emailTemplates — custom template rows", () => {
  before(async () => {
    await ensurePgMigrations(customPool);
    const t1 = await customPool.query("INSERT INTO tenants (name, slug) VALUES ('emailtpl-custom-t1','emailtpl-custom-t1') RETURNING id");
    customTenant1Id = t1.rows[0].id;
    const t2 = await customPool.query("INSERT INTO tenants (name, slug) VALUES ('emailtpl-custom-t2','emailtpl-custom-t2') RETURNING id");
    customTenant2Id = t2.rows[0].id;

    const ins = "INSERT INTO email_templates (tenant_id, event_type, is_custom, label, enabled, subject_template, body_html_template) VALUES ($1,$2,$3,$4,$5,$6,$7)";
    await customPool.query(ins, [customTenant1Id, "quarterly_reminder", 1, "Quarterly Reminder", 1, "{{quarter}}", "<p>{{message}}</p>"]);
    await customPool.query(ins, [customTenant1Id, "stage_transition_forward", 0, null, 1, "override", "<p>o</p>"]);
    await customPool.query(ins, [customTenant2Id, "other_custom", 1, "Other", 1, "s", "<p>b</p>"]);
  });

  after(async () => {
    for (const tenantId of [customTenant1Id, customTenant2Id]) {
      await customPool.query("DELETE FROM email_templates WHERE tenant_id = $1", [tenantId]);
      await customPool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await customPool.end().catch(() => undefined);
  });

  it("getCustomTemplates returns only is_custom rows for the tenant", async () => {
    const rows = await getCustomTemplates(getTenantDb(customDb, customTenant1Id));
    assert.deepEqual(rows.map((r) => r.event_type), ["quarterly_reminder"]);
  });

  it("getCustomTemplate: found for own tenant, null cross-tenant and for built-in overrides", async () => {
    assert.equal((await getCustomTemplate(getTenantDb(customDb, customTenant1Id), "quarterly_reminder"))?.label, "Quarterly Reminder");
    assert.equal(await getCustomTemplate(getTenantDb(customDb, customTenant1Id), "other_custom"), null);
    assert.equal(await getCustomTemplate(getTenantDb(customDb, customTenant1Id), "stage_transition_forward"), null);
  });
});
