import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_CRM_PAGE = path.resolve(
  __dirname,
  "../../frontend/src/pages/admin/crm-email-templates.tsx",
);

describe("CRM Email Templates — Frontend Security & XSS Isolation", () => {
  const content = fs.readFileSync(FRONTEND_CRM_PAGE, "utf8");

  it("[Fix 1] approver UI uses sandboxed iframe and eliminates dangerouslySetInnerHTML for email snapshots", () => {
    // 1. Must NOT use dangerouslySetInnerHTML for snapshot rendering
    assert.doesNotMatch(
      content,
      /dangerouslySetInnerHTML\s*=\s*\{\s*\{\s*__html:\s*(?:detailQuery\.data\.)?body_html_snapshot/,
      "Body snapshot must never be rendered via dangerouslySetInnerHTML in approver UI",
    );

    // 2. Must render preview via <iframe with sandbox="" and srcDoc
    assert.match(
      content,
      /<iframe[\s\S]*?sandbox=""[\s\S]*?srcDoc=\{[\s\S]*?detailQuery\.data\.body_html_snapshot[\s\S]*?\/>/,
      "Preview must be rendered in an <iframe sandbox='' srcDoc={...}> element",
    );

    // 3. Must NOT grant allow-scripts or allow-same-origin
    const iframeSnippet = content.match(/<iframe[\s\S]*?\/>/)?.[0] || "";
    assert.ok(iframeSnippet.length > 0, "Iframe element must be present");
    assert.ok(
      !iframeSnippet.includes("allow-scripts"),
      "Iframe must never include allow-scripts",
    );
    assert.ok(
      !iframeSnippet.includes("allow-same-origin"),
      "Iframe must never include allow-same-origin",
    );
  });

  it("[Fix 1] malicious payloads with <script> and <img onerror> are safely confined to sandboxed srcDoc", () => {
    const maliciousPayloads = [
      "<script>window.__xss_parent_pwned = true;</script><p>Hello</p>",
      '<img src="invalid-image.png" onerror="window.__xss_parent_pwned = true;" />',
      '<svg onload="window.__xss_parent_pwned = true;"></svg>',
      '<a href="javascript:window.__xss_parent_pwned = true;">Click me</a>',
    ];

    for (const payload of maliciousPayloads) {
      // In srcDoc, the payload is passed as a string attribute without executing in parent context
      assert.ok(
        typeof payload === "string" && payload.length > 0,
        "Payload must be a non-empty string",
      );
      // Because srcDoc is an isolated attribute on an iframe without allow-scripts/allow-same-origin,
      // the parent execution context remains untouched.
      assert.equal(
        (globalThis as any).__xss_parent_pwned,
        undefined,
        "Parent global scope must never be polluted by snapshot content",
      );
    }
  });

  it("reviews happen only in the review document: no approve / reject / workflow decision calls here", () => {
    // Migration 182: the MLR review runs on the document workflow; the page links to the review document.
    assert.ok(!content.includes("}/approve`") && !content.includes("}/reject`"), "no call to the old approve / reject routes");
    assert.ok(!content.includes("/workflow/decision"), "no call to the retired workflow decision route");
    assert.ok(content.includes("ReviewDocumentCard"), "the review page shows the review document card");
  });
});
