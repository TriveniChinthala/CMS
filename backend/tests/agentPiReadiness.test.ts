import "./helpers/loadTestEnv.js";
import assert from "node:assert/strict";
import { it } from "node:test";
import { redactAgentResultPayload } from "../src/services/agentStudio/jobs.js";
import { matchesSectionTaxonomy } from "../src/services/agentStudio/specValidator.js";

it("uses the published SectionTaxonomy schema and rejects duplicate codes", () => {
  const taxonomy = {
    taxonomy_id: "synthetic",
    version: "1",
    entries: [{ code: "4.1", title: "Synthetic indications", aliases: ["Indications"] }],
  };
  assert.equal(matchesSectionTaxonomy(taxonomy), true);
  for (const invalid of [
    [],
    { ...taxonomy, version: 1 },
    { ...taxonomy, unexpected: true },
    { ...taxonomy, entries: [{ code: "4.1", title: "A", aliases: [4] }] },
    { ...taxonomy, entries: [{ code: "4.1", title: "A", unknown: 1 }] },
    { ...taxonomy, entries: [...taxonomy.entries, { code: "4.1", title: "Duplicate" }] },
  ]) {
    assert.equal(matchesSectionTaxonomy(invalid), false);
  }
});

it("retains PI section text, table cells, taxonomy and warning codes in authorized results", () => {
  const longText = "x".repeat(8100) + " final source fragment";
  const result = {
    overall_eligibility: "pending",
    taxonomy_id: "synthetic",
    taxonomy_version: "1",
    sections: [{ title: "Synthetic", content: longText }],
    warnings: [{ code: "pi_extraction_note", secret: "fixture value" }],
    source: { document: {
      pages: [{ blocks: [{ text: longText, table_rows: [[longText]] }] }],
      warnings: [{ code: "source_note" }],
    } },
    review_policy: { taxonomy: { entries: [{ code: "4.1", title: "Synthetic" }] } },
    access_token: "fixture token",
    unrelated: { content: longText },
  };
  const projected = redactAgentResultPayload(result) as typeof result;
  assert.equal(projected.sections[0]!.content, longText);
  assert.equal(projected.warnings[0]!.code, "pi_extraction_note");
  assert.equal(projected.source.document.warnings[0]!.code, "source_note");
  assert.equal(projected.source.document.pages[0]!.blocks[0]!.text, longText);
  assert.equal(projected.source.document.pages[0]!.blocks[0]!.table_rows[0]![0], longText);
  assert.equal(projected.review_policy.taxonomy.entries[0]!.code, "4.1");
  assert.equal(projected.warnings[0]!.secret, "***REDACTED***");
  assert.equal(projected.access_token, "***REDACTED***");
  assert.equal(projected.unrelated.content, longText.slice(0, 8000) + "…");
  const nonPi = redactAgentResultPayload({ ...result, overall_eligibility: "other" }) as typeof result;
  assert.equal(nonPi.sections[0]!.content, longText.slice(0, 8000) + "…");
});
