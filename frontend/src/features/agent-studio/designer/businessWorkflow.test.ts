import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowTemplate } from "./designerApi";
import { emptySpec } from "./designerModel";
import { businessWorkflowGuide, prepareBusinessInputs, prepareBusinessWorkflow } from "./businessWorkflow";

const harvest = { feature_key: "harvest_claims", label: "Harvest Claims", required_inputs: { documents: "array", context: "object" } };
const spec = { ...emptySpec, trigger: { type: "manual", feature: harvest.feature_key } };
const template: WorkflowTemplate = {
  id: "harvest", label: "Harvest", description: "", feature: harvest.feature_key, available: true,
  restriction_reasons: [], tools: ["harvest_read_documents@0.1.0", "harvest_ground_claims@0.1.0"], yaml_spec: "",
  spec_json: {
    ...spec,
    inputs: harvest.required_inputs,
    steps: [
      { id: "read", type: "harvest_read_documents", tool_version: "0.1.0", input: { documents: "${inputs.documents}", scope: "${inputs.context}" } },
      { id: "ground", type: "harvest_ground_claims", tool_version: "0.1.0", input: "${read.output}" },
    ],
    outputs: "${ground.output}",
  },
};

test("business inputs repair partially configured drafts and preserve custom inputs", () => {
  const incoming = { ...spec, inputs: { documents: "string", alternate: "DocumentRef" } };
  const prepared = prepareBusinessInputs(incoming, harvest);
  assert.deepEqual(prepared.inputs, { documents: "array", context: "object", alternate: "DocumentRef" });
  assert.equal(prepareBusinessInputs(prepared, harvest), prepared);
  assert.equal(prepareBusinessInputs(incoming), incoming);
});

test("standard connections use actual step IDs and preserve existing mappings, config and results", () => {
  const config = { reader: { max_pages: 18 } };
  const draft = { ...spec, inputs: harvest.required_inputs, steps: [
    { ...template.spec_json.steps[0]!, id: "read_pdf", config, input: { documents: "${inputs.selected_documents}" } },
    { ...template.spec_json.steps[1]!, id: "ground_claims", input: {} },
  ] };
  const prepared = prepareBusinessWorkflow(draft, draft, [template]);
  assert.deepEqual(prepared.steps[0]!.input, { documents: "${inputs.selected_documents}", scope: "${inputs.context}" });
  assert.equal(prepared.steps[0]!.config, config);
  assert.equal(prepared.steps[1]!.input, "${read_pdf.output}");
  assert.equal(prepared.outputs, "${ground_claims.output}");
  const custom = { ...draft, outputs: { reviewed: "${ground_claims.output}" } };
  assert.equal(prepareBusinessWorkflow(custom, custom, [template]).outputs, custom.outputs);
});

test("restricted templates, unexpected tool versions and conditional steps never supply standard connections", () => {
  const draft = { ...spec, inputs: harvest.required_inputs, steps: [template.spec_json.steps[0]!] };
  const restricted = { ...template, available: false };
  assert.equal(prepareBusinessWorkflow(draft, draft, [restricted]), draft);
  assert.equal(businessWorkflowGuide({ ...draft, steps: [{ ...draft.steps[0]!, tool_version: "2.0.0" }] }, [template]), undefined);
  assert.equal(businessWorkflowGuide({ ...draft, steps: [{ ...draft.steps[0]!, when: false }] }, [template]), undefined);
});
