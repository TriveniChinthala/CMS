import { readFileSync } from "node:fs";
import { featureResultContract } from "../src/services/agentStudio/workflowContracts.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateTemplateYaml, validateWorkflowTemplates } from "../src/services/agentStudio/templates.js";

describe("Agent Studio canonical template validation", () => {
  it("validates all canonical workflow templates cleanly", () => {
    assert.doesNotThrow(() => validateWorkflowTemplates());
  });

  it("rejects template YAML with invalid schema_version or missing agent", () => {
    assert.throws(
      () =>
        validateTemplateYaml(
          "broken.yaml",
          "schema_version: 2\nagent: broken\nsteps:\n  - id: s1\n    type: pdf_extract\n    tool_version: 2.0.0\n",
        ),
      /Invalid workflow template metadata/,
    );
  });

  it("rejects template YAML with empty or malformed steps", () => {
    assert.throws(
      () => validateTemplateYaml("empty.yaml", "schema_version: 1\nagent: empty\nsteps: []\n"),
      /must define at least one step/,
    );
    assert.throws(
      () => validateTemplateYaml("badstep.yaml", "schema_version: 1\nagent: bad\nsteps:\n  - id: s1\n"),
      /type\/tool_version/,
    );
  });
});

it("adds a writer without changing the validated PI steps or review output", () => {
  const read = (name: string) => validateTemplateYaml(name, readFileSync(
    new URL(`../src/assets/agent-studio/templates/${name}.yaml`, import.meta.url),
    "utf8",
  ));
  const pi = read("pi_extraction_v2");
  const writer = read("pi_extraction_database_writer");
  assert.deepEqual((writer.steps as unknown[]).slice(0, -1), pi.steps);
  const { database_write, ...reviewOutput } = writer.outputs as Record<string, unknown>;
  assert.deepEqual(reviewOutput, pi.outputs);
  assert.equal(database_write, "${save_sections.output}");
  assert.equal(featureResultContract("pi_extraction", writer).mode, "import_capable");
});

it("keeps the existing Harvest import contract when returning a writer receipt", () => {
  const file = "harvest_claims_database_writer.yaml";
  const yaml = readFileSync(new URL(
    `../src/assets/agent-studio/templates/${file}`, import.meta.url,
  ), "utf8");
  const spec = validateTemplateYaml(file, yaml);
  assert.equal(featureResultContract("harvest_claims", spec).mode, "import_capable");
  const outputs = spec.outputs as Record<string, unknown>;
  assert.equal(outputs.database_write, "${save_claims.output}");
  assert.equal(outputs.drafts, "${format_drafts.output.drafts}");
  assert.equal(featureResultContract("harvest_claims", {
    ...spec,
    outputs: { ...outputs, import_executed: false },
  }).mode, null);
});
