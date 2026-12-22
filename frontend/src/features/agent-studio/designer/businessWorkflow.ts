import type { DesignerFeature, WorkflowTemplate } from "./designerApi";
import { availableTool, objectValue, toolPin } from "./designerModel";
import type { DesignerSpec, DesignerTool } from "./designerModel";
import { isReference, prepareFeatureResult } from "./designerSchema";

export function prepareBusinessInputs(spec: DesignerSpec, feature?: DesignerFeature): DesignerSpec {
  if (!feature || Object.entries(feature.required_inputs).every(([name, type]) => spec.inputs[name] === type)) return spec;
  return { ...spec, inputs: { ...spec.inputs, ...feature.required_inputs } };
}

export function businessWorkflowGuide(spec: DesignerSpec, templates: WorkflowTemplate[]) {
  const choices = templates.filter((template) => template.feature === spec.trigger.feature);
  const matching = choices.filter(({ spec_json: standard }) => spec.steps.every((step, index) => {
    const expected = standard.steps[index];
    return expected?.type === step.type && expected.tool_version === step.tool_version && (step.when === undefined || step.when === true);
  }));
  // Prefer an available, complete match over the longer validator-enabled variant.
  return matching.find((template) => template.available && template.spec_json.steps.length === spec.steps.length)
    ?? matching.find((template) => template.available) ?? matching[0];
}

function remap(value: unknown, stepIds: Map<string, string>): unknown {
  if (isReference(value)) {
    const [, source, suffix] = /^\$\{([^.]+)(\..*)\}$/.exec(value.trim()) ?? [];
    return source && stepIds.has(source) ? "${" + stepIds.get(source) + suffix + "}" : value;
  }
  if (Array.isArray(value)) return value.map((item) => remap(item, stepIds));
  if (objectValue(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item, stepIds)]));
  return value;
}

function fillMissing(current: unknown, suggested: unknown): unknown {
  if (current === undefined || (objectValue(current) && !Object.keys(current).length)) return suggested;
  if (!objectValue(current) || !objectValue(suggested)) return current;
  return Object.fromEntries(Object.entries({ ...current, ...suggested }).map(([key, value]) => [
    key, Object.hasOwn(suggested, key) ? fillMissing(current[key], suggested[key]) : value,
  ]));
}

/** Reuse canonical wiring for matching pins. Keep user values and all tool configuration. */
export function prepareBusinessWorkflow(
  before: DesignerSpec,
  after: DesignerSpec,
  templates: WorkflowTemplate[],
  newStepIndex?: number,
): DesignerSpec {
  const template = businessWorkflowGuide(after, templates);
  if (!template?.available) return after;
  const standard = template.spec_json;
  if (Object.entries(standard.inputs).some(([name, type]) => after.inputs[name] !== type)) return after;
  const stepIds = new Map(after.steps.map((step, index) => [standard.steps[index]!.id, step.id]));
  const steps = after.steps.map((step, index) => {
    const suggested = remap(standard.steps[index]!.input, stepIds);
    if (suggested === undefined) return step;
    const input = newStepIndex === undefined ? fillMissing(step.input, suggested)
      : index === newStepIndex ? suggested : step.input;
    return { ...step, input };
  });
  const prepared = prepareFeatureResult(before, { ...after, steps });
  const outputEmpty = prepared.outputs === undefined || (objectValue(prepared.outputs) && !Object.keys(prepared.outputs).length);
  if (outputEmpty && steps.length === standard.steps.length) {
    return { ...prepared, outputs: remap(standard.outputs, stepIds) };
  }
  return prepared;
}

export function unavailableGuideSteps(template: WorkflowTemplate, tools: DesignerTool[]) {
  return template.spec_json.steps.filter((step) => !tools.some((tool) =>
    toolPin(tool) === step.type + "@" + step.tool_version && availableTool(tool)));
}
