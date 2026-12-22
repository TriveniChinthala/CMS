
import "./helpers/loadTestEnv.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { redactAgentResultPayload } from "../src/services/agentStudio/jobs.js";
import { isSharedManifestValue, matchesWorkflowInput } from "../src/services/agentStudio/specValidator.js";

const fixtures = JSON.parse(readFileSync(
  new URL("../integration-fixtures/shared-contracts/workflow-input-parity.json", import.meta.url), "utf8",
)) as { name: string; type: string; value: unknown; cms: boolean; manifest: boolean }[];

it("validates canonical input wire types and the active shared manifest digest subset", () => {
  for (const fixture of fixtures) {
    assert.equal(matchesWorkflowInput(fixture.type, fixture.value), fixture.cms, fixture.name);
    assert.equal(isSharedManifestValue(fixture.value), fixture.manifest, fixture.name);
  }
  assert.equal(matchesWorkflowInput("unknown-object-type", {}), false);
  assert.equal(isSharedManifestValue({nested:[Infinity]}), false);
});

it("returns complete PDF text and table cells while preserving credential masking", () => {
  const text = "synthetic ".repeat(110000) + "end of source";
  const pdf = {
    total_pages: 1, extracted_pages: 1, truncated: false,
    document: {
      document_id: "fixture",
      pages: [{ blocks: [{ text, table_rows: [[text]], bbox: [0, 0.12, 0.95, 1], access_token: "fixture" }] }],
      warnings: [{ code: "long_text", cookie: "fixture" }],
    },
    layout: { document_id: "fixture", lines_by_block: {"p1_b1": [{ text, y: 0.375, secret: "fixture" }]} },
    unrelated: { text, code: "masked" },
  };
  const result = redactAgentResultPayload(pdf) as typeof pdf;
  assert.equal(result.document.pages[0]!.blocks[0]!.text, text);
  assert.equal(result.document.pages[0]!.blocks[0]!.table_rows[0]![0], text);
  assert.deepEqual(result.document.pages[0]!.blocks[0]!.bbox, [0, 0.12, 0.95, 1]);
  assert.equal(result.document.pages[0]!.blocks[0]!.access_token, "***REDACTED***");
  assert.equal(result.document.warnings[0]!.cookie, "***REDACTED***");
  assert.equal(result.document.warnings[0]!.code, "long_text");
  assert.deepEqual(result.layout.lines_by_block.p1_b1, [{ text, y: 0.375, secret: "***REDACTED***" }]);
  assert.equal(result.unrelated.code, "***REDACTED***");
  assert.equal(result.unrelated.text, text.slice(0, 8000) + "\u2026");
});
