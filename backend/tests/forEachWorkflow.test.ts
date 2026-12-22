import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseSafeYaml, validateSpecStructure, validateSpecSemantics } from "../src/services/agentStudio/specValidator.js";
import { featureResultContract } from "../src/services/agentStudio/workflowContracts.js";
import { loadLocalCandidateRecords, loadSeedCatalogRecords } from "../src/services/agentStudio/toolSeed.js";
import { toolAvailability } from "../src/services/agentStudio/catalog.js";

const allTools = [...loadSeedCatalogRecords(), ...loadLocalCandidateRecords()].map((t) => ({
  name: t.name,
  version: t.version,
  is_active: true,
  config_schema: t.config_schema ?? null,
}));

const templatesDir = path.resolve(process.cwd(), "src/assets/agent-studio/templates");

test("harvest_claims_composable.yaml passes structural, semantic, and import_capable contract checks", () => {
  const raw = fs.readFileSync(path.join(templatesDir, "harvest_claims_composable.yaml"), "utf8");
  const spec = parseSafeYaml(raw);
  assert.deepEqual(validateSpecStructure(spec), []);
  assert.deepEqual(validateSpecSemantics(spec, allTools), []);
  const contract = featureResultContract("harvest_claims", spec);
  assert.equal(contract.mode, "import_capable");
  assert.deepEqual(contract.reasons, []);
  const stepTypes = (spec.steps as Array<{ type: string }>).map((s) => s.type);
  assert.ok(stepTypes.includes("for_each"));
  assert.ok(stepTypes.includes("collect"));
  assert.ok(!stepTypes.includes("harvest_read_documents"));
  assert.ok(!stepTypes.includes("harvest_ground_claims"));
  assert.ok(!stepTypes.includes("harvest_review_drafts"));
  assert.ok(!stepTypes.includes("human_approval"));
  const fmt = (spec.steps as Array<{ id: string; config?: { require_approval?: boolean } }>).find((s) => s.id === "format_drafts");
  assert.equal(fmt?.config?.require_approval, false);
});

test("composable Harvest rejects omitted human_approval when require_approval is not false", () => {
  const raw = fs.readFileSync(path.join(templatesDir, "harvest_claims_composable.yaml"), "utf8");
  const spec = parseSafeYaml(raw);
  const fmt = (spec.steps as Array<{ id: string; config?: Record<string, unknown> }>).find((s) => s.id === "format_drafts")!;
  fmt.config = { require_approval: true };
  const contract = featureResultContract("harvest_claims", spec);
  assert.equal(contract.mode, null);
  assert.ok(contract.reasons.some((r) => r.includes("require_approval: false")));
});

test("composable Harvest still supports optional human_approval@1.0.0", () => {
  const raw = fs.readFileSync(path.join(templatesDir, "harvest_claims_composable.yaml"), "utf8");
  const spec = parseSafeYaml(raw);
  const steps = spec.steps as Array<Record<string, unknown>>;
  const fmtIdx = steps.findIndex((s) => s.id === "format_drafts");
  steps.splice(fmtIdx, 0, {
    id: "approve",
    type: "human_approval",
    tool_version: "1.0.0",
    input: { summary: "Optional review", review_items: "${collect_evidence_claims.output.items}" },
  });
  const fmt = steps[fmtIdx + 1] as { config?: Record<string, unknown>; input: Record<string, unknown> };
  fmt.config = { require_approval: true };
  fmt.input.approval_result = "${approve.output}";
  const contract = featureResultContract("harvest_claims", spec);
  assert.equal(contract.mode, "import_capable");
  assert.deepEqual(contract.reasons, []);
});

test("legacy harvest_claims_approval_candidate.yaml remains backward compatible", () => {
  const raw = fs.readFileSync(path.join(templatesDir, "harvest_claims_approval_candidate.yaml"), "utf8");
  const spec = parseSafeYaml(raw);
  assert.deepEqual(validateSpecStructure(spec), []);
  assert.deepEqual(validateSpecSemantics(spec, allTools), []);
  const contract = featureResultContract("harvest_claims", spec);
  assert.equal(contract.mode, "import_capable");
});

test("nested for_each groups are rejected", () => {
  const bad = {
    agent: "nested-bad",
    schema_version: 1,
    version: 1,
    trigger: { type: "manual", feature: "test_nested" },
    inputs: { documents: "array" },
    steps: [
      {
        id: "outer",
        type: "for_each",
        for_each: "${inputs.documents}",
        steps: [
          {
            id: "inner",
            type: "for_each",
            for_each: "${item.pages}",
            steps: [{ id: "read", type: "pdf_extract", tool_version: "2.0.0", input: { document: "${item}" } }],
            output: "${read.output}",
          },
        ],
        output: "${inner.output}",
      },
    ],
    outputs: "${outer.output}",
  };
  assert.ok(validateSpecStructure(bad).length > 0 || validateSpecSemantics(bad, allTools).length > 0);
});

test("generic toolAvailability marks inactive tools unavailable and core tools available", () => {
  const inactive = toolAvailability({ name: "pdf_extract", version: "2.0.0", is_active: false });
  assert.equal(inactive.designer_available, false);
  const core = toolAvailability({ name: "pdf_extract", version: "2.0.0", is_active: true });
  assert.equal(core.designer_available, true);
  assert.equal(core.restriction_reason, null);
});
