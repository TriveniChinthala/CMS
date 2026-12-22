import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addStep,
  availableTool,
  draftFrom,
  editableSpec,
  moveStep,
  parseMapping,
  workflowIssues,
} from "./designerModel";
import type { DesignerSpec, DesignerTool } from "./designerModel";

const ref = (path: string) => "$" + "{" + path + "}";
const pdf: DesignerTool = {
  name: "pdf_extract",
  version: "2.0.0",
  description: "PDF fixture",
  is_active: true,
  uses_llm: false,
  timeout_seconds: 30,
  metadata_sha256: "fixture",
  input_schema: {},
  output_schema: {},
  config_schema: null,
};
const spec: DesignerSpec = {
  agent: "fixture",
  schema_version: 1,
  version: 4,
  description: "Synthetic",
  trigger: { type: "schedule", feature: "fixture", schedule: "0 3 * * *" },
  inputs: { file: "DocumentRef", enabled: "boolean" },
  steps: [
    {
      id: "extract",
      type: pdf.name,
      tool_version: pdf.version,
      input: { document: ref("inputs.file") },
    },
    {
      id: "again",
      type: pdf.name,
      tool_version: pdf.version,
      input: ref("extract.output"),
      when: ref("inputs.enabled and extract.output.ready"),
      config: { nested: { values: ["on", null, 7] } },
    },
  ],
  outputs: { list: [ref("again.output.pages[0]"), ref("inputs.file")] },
};

test("preserves canonical fields, types, and references when serializing a visual edit", () => {
  const next = { ...spec, description: "Changed" };
  assert.deepEqual(JSON.parse(draftFrom(next).yaml_spec), next);
  assert.equal(editableSpec(next), true);
  assert.equal(editableSpec({ ...next, steps: [null] }), false);
  assert.deepEqual(workflowIssues(next, [pdf]), []);
});

test("reordering does not repair dependencies or rewrite the original mappings", () => {
  const moved = moveStep(spec, 0, 1);
  assert.equal(moved.steps[0], spec.steps[1]);
  assert.deepEqual(moved.outputs, spec.outputs);
  assert.equal(
    workflowIssues(moved, [pdf]).filter((error) =>
      error.includes("requires an earlier step extract"),
    ).length,
    2,
  );
  assert.deepEqual(moveStep(moved, 0, 1), spec);
});

test("finds duplicate IDs and missing input and output references", () => {
  const altered = {
    ...spec,
    inputs: { enabled: "boolean" },
    steps: [spec.steps[0]!, spec.steps[0]!],
  };
  const issues = workflowIssues(altered);
  assert(issues.some((error) => error.includes("duplicate step ID")));
  assert(issues.some((error) => error.includes("unknown input file")));
  assert(issues.some((error) => error.includes("unknown step again")));
});

test("pins added steps and follows the server's availability decision", () => {
  const next = addStep(addStep(spec, pdf), { ...pdf, version: "2.1.0" });
  assert.deepEqual(
    next.steps.slice(-2).map((step) => [step.id, step.tool_version]),
    [
      ["pdf_extract", "2.0.0"],
      ["pdf_extract_2", "2.1.0"],
    ],
  );
  // No list is kept in the browser: a pin the server allows is available.
  assert.equal(availableTool({ ...pdf, name: "human_approval", version: "1.0.0" }), true);
  for (const tool of [
    { ...pdf, is_active: false },
    { ...pdf, designer_available: false, restriction_reason: "Local runtime only." },
  ]) {
    assert.equal(availableTool(tool), false);
    assert.equal(addStep(next, tool), next);
  }
  const restricted = { ...pdf, designer_available: false, restriction_reason: "Local runtime only." };
  assert(
    workflowIssues(spec, [restricted]).some((issue) => issue.includes("Local runtime only.")),
  );
  assert(
    workflowIssues(spec, []).some((issue) => issue.includes("is not registered")),
  );
});

test("accepts structured mappings and whole references without coercion", () => {
  const mapping = { optional: null, nested: [ref("inputs.file"), false] };
  assert.deepEqual(parseMapping(JSON.stringify(mapping), true), mapping);
  assert.equal(
    parseMapping(ref("extract.output.pages[1]"), true),
    ref("extract.output.pages[1]"),
  );
  assert.throws(() => parseMapping(ref("extract.output"), false));
  assert.throws(() => parseMapping("[1]", true));
});
