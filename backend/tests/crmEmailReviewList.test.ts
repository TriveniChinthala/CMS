import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const page = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../frontend/src/pages/distribution/EmailDistributionTab.tsx"),
  "utf8",
);

describe("CRM Email review list", () => {
  it("names each template, not only its CMS document ID, and finds it by that name", () => {
    assert.ok(page.includes("titleTestId={`template-name-${r.id}`}"), "the table row shows the template name");
    assert.ok(page.includes("(r.template_name && r.template_name.toLowerCase().includes(q))"), "search matches the template name");
  });
});
