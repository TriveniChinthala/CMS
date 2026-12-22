import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SALESFORCE_TOKENS, isSalesforceToken, unsupportedTokens, unsupportedTokensMessage } from "../src/services/crmTemplateTokens.js";
import { MAX_ATTACHMENT_LABEL_LENGTH, parseAttachmentLabels, validateAttachmentLabels } from "../src/services/crmEmailTemplates.js";
import { parseTemplateFileToken, templateFileKey, templateFileUrl } from "../src/services/crmTemplateFileLinks.js";

const HASH = "9f2c1e7ab3d4410f8e6a5c2b7d90a41b3c5e8f20d6a7b19c4e3f2a1b0c9d8e7f";

describe("Salesforce merge fields", () => {
  it("knows Salesforce's names in any case and spacing, and its first-version HCP / REP", () => {
    for (const t of SALESFORCE_TOKENS) assert.equal(isSalesforceToken(t), true, t);
    assert.equal(isSalesforceToken("  hcp name "), true);
    assert.equal(isSalesforceToken("HCP"), true);
    assert.equal(isSalesforceToken("rep"), true);
    assert.equal(isSalesforceToken("recipient_name"), false);
  });

  it("flags only what nothing fills: not a Salesforce name, a declared rep field, or the document list", () => {
    assert.deepEqual(unsupportedTokens(["HCP Name", "attachments", "topic", "recipient_name"], ["topic"]), ["recipient_name"]);
    assert.deepEqual(unsupportedTokens(["Topic"], ["topic"]), [], "field keys compare like Salesforce does: trimmed, any case");
    assert.deepEqual(unsupportedTokens([], []), []);
  });

  it("names the right replacement for a former CMS name", () => {
    const m = unsupportedTokensMessage(["rep_email", "mystery"]);
    assert.match(m, /\{\{rep_email\}\} \(use \{\{Rep Email\}\}\)/);
    assert.match(m, /\{\{mystery\}\}(?! \()/);
  });
});

describe("template file link", () => {
  const url = templateFileUrl("https://cms.allergopharma.com/", 3, 15, HASH);

  it("is short enough for Salesforce's 255-character Asset_URL__c, however long the key", () => {
    assert.ok(url.length < 150, `${url.length}`);
    assert.ok(url.startsWith("https://cms.allergopharma.com/api/public-template/"), "one slash between base and path");
    assert.throws(() => templateFileUrl(`https://${"a".repeat(260)}.example.com`, 3, 15, HASH), /255/);
  });

  it("carries the signed (tenant, template, hash prefix) and nothing else", () => {
    const token = url.split("/").pop()!;
    assert.deepEqual(parseTemplateFileToken(token), { tenantId: 3, lifecycleId: 15, hashPrefix: HASH.slice(0, 16) });
  });

  it("rejects a forged, altered or malformed token", () => {
    const token = url.split("/").pop()!;
    assert.equal(parseTemplateFileToken(token.replace(/^3-/, "4-")), null, "another tenant");
    assert.equal(parseTemplateFileToken(token.replace("-15-", "-16-")), null, "another template");
    assert.equal(parseTemplateFileToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")), null, "wrong signature");
    for (const bad of ["", "x", "3-15-zz-abc", `${token}x`, "../etc/passwd"]) assert.equal(parseTemplateFileToken(bad), null, bad);
  });

  it("stores the file under the same key at publish time and when it is served", () => {
    assert.equal(templateFileKey(3, "Allergo_E-2026-0009", 2, HASH), "crm-email-templates/3/Allergo_E-2026-0009/v2-9f2c1e7ab3d4410f.json");
  });
});

describe("attachment labels", () => {
  it("keeps plain, trimmed labels by document number and drops blank ones", () => {
    assert.deepEqual(validateAttachmentLabels({ "Doc_P-1": "  Product   brochure ", "Doc_P-2": "   " }), { labels: { "Doc_P-1": "Product brochure" } });
    assert.deepEqual(validateAttachmentLabels(undefined), { labels: {} });
    assert.deepEqual(validateAttachmentLabels(null), { labels: {} });
  });

  it("refuses markup, braces, control characters, over-long labels and bad shapes", () => {
    for (const bad of ["<b>x</b>", "a {{HCP Name}}", "line\u0000break"]) assert.ok(validateAttachmentLabels({ "Doc_P-1": bad }).error, bad);
    assert.ok(validateAttachmentLabels({ "Doc_P-1": "x".repeat(MAX_ATTACHMENT_LABEL_LENGTH + 1) }).error);
    assert.ok(validateAttachmentLabels({ "Doc_P-1": "x".repeat(MAX_ATTACHMENT_LABEL_LENGTH) }).error === undefined);
    assert.ok(validateAttachmentLabels({ "bad id": "x" }).error);
    assert.ok(validateAttachmentLabels({ "Doc_P-1": 5 }).error);
    assert.ok(validateAttachmentLabels(["x"]).error);
  });

  it("reads stored labels leniently", () => {
    assert.deepEqual(parseAttachmentLabels('{"Doc_P-1":"A","Doc_P-2":""}'), { "Doc_P-1": "A" });
    assert.deepEqual(parseAttachmentLabels(null), {});
    assert.deepEqual(parseAttachmentLabels("not json"), {});
    assert.deepEqual(parseAttachmentLabels("[1]"), {});
  });
});
