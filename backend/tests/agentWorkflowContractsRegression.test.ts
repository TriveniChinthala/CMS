import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkFeatureCompatibility } from "../src/services/agentStudio/featureRegistry.js";
import { parseSafeYaml, validateSpecSemantics } from "../src/services/agentStudio/specValidator.js";
import { loadLocalCandidateRecords, loadSeedCatalogRecords } from "../src/services/agentStudio/toolSeed.js";
import { checkWorkflowContracts } from "../src/services/agentStudio/workflowContracts.js";

const tools = [...loadSeedCatalogRecords(), ...loadLocalCandidateRecords()].map((tool) => ({ ...tool, is_active: true }));
const ref = (path: string) => "$" + "{" + path + "}";
const canonical = (name: string) => parseSafeYaml(readFileSync(
  new URL(`../../../Agent_Worker/workflows/canonical/${name}.yaml`, import.meta.url), "utf8",
));

test("groups forward references by target and source while retaining nested input paths", () => {
  const run = (id: string, input: Record<string, unknown>) => ({ id, type: "pdf_extract", tool_version: "2.0.0", input });
  const reader = run("reader", { document: ref("inputs.file") });
  const backup = run("backup", { document: ref("inputs.file") });
  const consumer = run("consumer", { document: ref("reader.output.document"), nested: [
    { layout: ref("reader.output.layout"), fallback: ref("backup.output.document") },
  ] });
  const check = (steps: unknown[]) => validateSpecSemantics({ inputs: { file: "DocumentRef" }, steps }, tools);
  assert.deepEqual(check([consumer, reader, backup]), [
    "steps[0].input: step 'reader' is referenced before it is defined. Affected input paths: input.document, input.nested[0].layout",
    "steps[0].input: step 'backup' is referenced before it is defined. Affected input paths: input.nested[0].fallback",
  ]);
  assert.deepEqual(check([reader, backup, consumer]), []);
});

test("rejects the reported invalid PDF literal, integer source and output path", () => {
  const spec = {
    inputs: { file: "DocumentRef", n: "integer" },
    steps: [{ id: "pdf", type: "pdf_extract", tool_version: "2.0.0", input: { document: ref("inputs.file") as unknown } }],
    outputs: { result: ref("pdf.output.document") },
  };
  assert.deepEqual(checkWorkflowContracts(spec, tools).filter((issue) => issue.severity === "error"), []);
  for (const [document, code] of [[123, "invalid_literal"], [ref("inputs.n"), "incompatible_type"], [{ document_id: ref("inputs.n") }, "missing_required_input"]]) {
    spec.steps[0]!.input.document = document;
    assert.ok(checkWorkflowContracts(spec, tools).some((issue) => issue.severity === "error" && issue.code === code));
  }
  spec.steps[0]!.input.document = ref("inputs.file");
  spec.outputs.result = ref("pdf.output.does_not_exist");
  assert.ok(checkWorkflowContracts(spec, tools).some((issue) => issue.code === "unknown_output_field"));
});

test("classifies canonical PI and Harvest outputs and rejects the reported unrelated output probes", () => {
  const pi = canonical("pi_extraction_v2");
  const validated = canonical("pi_validation_candidate_v2");
  const rich = canonical("rich_pdf_pi_readiness_candidate");
  const harvest = canonical("harvest_claims_approval_candidate");
  assert.equal(checkFeatureCompatibility("pi_extraction", pi).result_mode, "review_only");
  assert.equal(checkFeatureCompatibility("pi_extraction", validated).result_mode, "import_capable");
  assert.equal(checkFeatureCompatibility("pi_extraction", rich).result_mode, "import_capable");
  assert.equal(checkFeatureCompatibility("harvest_claims", harvest).result_mode, "import_capable");
  assert.equal(checkFeatureCompatibility("pi_extraction", { ...pi, outputs: { unrelated: "x" } }).compatible, false);
  assert.equal(checkFeatureCompatibility("harvest_claims", { ...harvest, outputs: { unrelated: "x" } }).compatible, false);
});

test("checks whole-object bindings and nested output paths while allowing dynamic references", () => {
  const spec = (document: unknown, outputs: unknown) => ({
    inputs: { file: "DocumentRef", untyped: "object" },
    steps: [
      { id: "first", type: "pdf_extract", tool_version: "2.0.0", input: { document: ref("inputs.file") } },
      { id: "second", type: "pdf_extract", tool_version: "2.0.0", input: { document } },
    ],
    outputs,
  });
  const broken = checkWorkflowContracts(spec(ref("first.output"), ref("first.output.total_pages")), tools);
  assert.ok(broken.some((issue) => issue.step_id === "second" && issue.code === "incompatible_type"));
  assert.ok(broken.some((issue) => issue.field === "outputs" && issue.code === "incompatible_type"));
  const nested = checkWorkflowContracts(spec(ref("inputs.file"), { result: ref("first.output.document.pages[0].missing") }), tools);
  assert.ok(nested.some((issue) => issue.field === "outputs.result" && issue.code === "unknown_output_field"));
  const dynamic = checkWorkflowContracts(spec(ref("inputs.untyped"), { result: ref("second.output.document") }), tools);
  assert.ok(dynamic.some((issue) => issue.step_id === "second" && issue.code === "dynamic_type" && issue.severity === "warning"));
  assert.equal(dynamic.some((issue) => issue.severity === "error"), false);
  const dynamicOutput = checkWorkflowContracts(spec(ref("inputs.file"), { result: ref("inputs.untyped.dynamic") }), tools);
  assert.ok(dynamicOutput.some((issue) => issue.field === "outputs.result" && issue.code === "dynamic_type" && issue.severity === "warning"));
});
