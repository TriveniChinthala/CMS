import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  encryptCrmSecret,
  decryptCrmSecret,
  formatNetworkError,
  hasStoredCrmSecret,
  isCrmOAuthComplete,
  isAnyCrmOAuthReady,
  isHttpsUrl,
  toPublicCrmOAuth,
  tryDecryptCrmSecret,
  type CrmOAuthRow,
} from "../src/services/crmOAuth.ts";

function row(over: Partial<CrmOAuthRow> = {}): CrmOAuthRow {
  return {
    tenant_id: 1,
    token_name: "Salesforce",
    grant_type: "client_credentials",
    access_token_url: "https://example.my.salesforce.com/services/oauth2/token",
    client_id: "cid",
    client_secret_enc: encryptCrmSecret("super-secret"),
    scope: "",
    client_auth: "basic",
    api_url: "https://example.my.salesforce.com/services/apexrest/presentations",
    enabled: 1,
    created_at: "2026-08-25 00:00:00",
    updated_at: null,
    ...over,
  };
}

describe("crmOAuth secrets", () => {
  it("round-trips AES-256-GCM with the CRM salt", () => {
    const enc = encryptCrmSecret("hello-crm");
    assert.match(enc, /^v1:/);
    assert.equal(decryptCrmSecret(enc), "hello-crm");
  });

  it("toPublicCrmOAuth never includes the secret or ciphertext", () => {
    const pub = toPublicCrmOAuth(row());
    assert.equal(pub.has_client_secret, true);
    assert.equal(pub.has_client_id, true);
    assert.equal("client_secret" in pub, false);
    assert.equal("client_secret_enc" in pub, false);
    assert.equal(JSON.stringify(pub).includes("super-secret"), false);
  });

  it("isCrmOAuthComplete requires token URL, client id, secret, and api URL", () => {
    assert.equal(isCrmOAuthComplete(row()), true);
    assert.equal(isCrmOAuthComplete(row({ client_secret_enc: null })), false);
    assert.equal(isCrmOAuthComplete(row({ client_secret_enc: "" })), false);
    assert.equal(isCrmOAuthComplete(row({ client_secret_enc: "not-encrypted" })), false);
    assert.equal(isCrmOAuthComplete(row({ api_url: "" })), false);
    assert.equal(isCrmOAuthComplete(null), false);
  });

  it("treats only v1 ciphertext as a stored Client Secret", () => {
    const pub = toPublicCrmOAuth(row({ client_secret_enc: " " }));
    assert.equal(pub.has_client_secret, false);
    assert.equal(toPublicCrmOAuth(row()).has_client_secret, true);
    assert.equal(hasStoredCrmSecret("not-encrypted"), false);
    assert.equal(tryDecryptCrmSecret("v1:bad"), null);
    assert.equal(tryDecryptCrmSecret(encryptCrmSecret("keep-me")), "keep-me");
  });

  it("isHttpsUrl rejects non-https", () => {
    assert.equal(isHttpsUrl("https://org.my.salesforce.com/services/oauth2/token"), true);
    assert.equal(isHttpsUrl("http://org.my.salesforce.com/services/oauth2/token"), false);
    assert.equal(isHttpsUrl("not-a-url"), false);
  });

  it("formatNetworkError unwraps undici fetch failed cause", () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND example.invalid"), { code: "ENOTFOUND" });
    const err = Object.assign(new TypeError("fetch failed"), { cause });
    const msg = formatNetworkError(err, "salesforce_token");
    assert.match(msg, /salesforce_token/);
    assert.match(msg, /fetch failed/);
    assert.match(msg, /ENOTFOUND/);
  });
});

describe("rich email templates switch", () => {
  it("is on unless the platform admin turned it off", async () => {
    const { isRichTemplatesEnabled } = await import("../src/services/crmOAuth.js");
    assert.equal(isRichTemplatesEnabled(null), true);
    assert.equal(isRichTemplatesEnabled({ rich_templates_enabled: null } as never), true);
    assert.equal(isRichTemplatesEnabled({ rich_templates_enabled: 1 } as never), true);
    assert.equal(isRichTemplatesEnabled({ rich_templates_enabled: 0 } as never), false);
  });

  it("isAnyCrmOAuthReady returns true when OAuth is enabled for either CLM or Email", () => {
    assert.equal(isAnyCrmOAuthReady(row({ distribution_enabled: 1, email_template_enabled: 0 })), true);
    assert.equal(isAnyCrmOAuthReady(row({ distribution_enabled: 0, email_template_enabled: 1 })), true);
    assert.equal(isAnyCrmOAuthReady(row({ distribution_enabled: 0, email_template_enabled: 0 })), false);
    assert.equal(isAnyCrmOAuthReady(row({ enabled: 0 })), false);
    assert.equal(isAnyCrmOAuthReady(row({ client_secret_enc: "" })), false);
    assert.equal(isAnyCrmOAuthReady(null), false);
  });
});
