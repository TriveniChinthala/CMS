import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const page = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../frontend/src/pages/platform/salesforce-oauth.tsx"),
  "utf8",
);
const initial = (name: string) => new RegExp(`const \\[\\w+, set${name}\\] = useState\\(([^)]*)\\)`).exec(page)?.[1];

// A page that starts "unlocking" or "saving" shows a spinner on the password and Save buttons forever.
describe("Platform Salesforce page: initial state", () => {
  it("starts locked and idle, so the password and Save buttons are usable", () => {
    for (const busy of ["Unlocking", "Saving", "Testing"]) assert.equal(initial(busy), "false", `${busy} starts false`);
    assert.equal(initial("Unlocked"), "false", "the page starts locked until the password is confirmed");
    assert.equal(initial("Loading"), "true", "it loads on arrival");
  });

  it("starts with nothing stored, configured or enabled until the server says so", () => {
    for (const flag of ["HasClientId", "HasClientSecret", "Enabled", "Complete"]) assert.equal(initial(flag), "false", `${flag} starts false`);
  });

  it("leaves rich templates and document links in the body on by default, matching the server", () => {
    assert.equal(initial("RichTemplatesOn"), "true");
    assert.equal(initial("InlineLinksOn"), "true");
  });

  it("starts with Salesforce not confirmed to use the preview links of documents sent as ids, matching the server", () => {
    assert.equal(initial("PreviewLinksOn"), "false");
  });
});
