import { piValidatorInput, prepareFeatureResult, suggestConnections } from "./designerSchema";

export type JsonObject = Record<string, unknown>;

export interface DesignerStep extends JsonObject {
  id: string;
  type: string;
  tool_version?: string;
  config?: JsonObject;
  input?: unknown;
  when?: boolean | string;
  for_each?: string;
  steps?: DesignerStep[];
  output?: unknown;
  on_error?: "fail" | "skip_item";
}

export interface DesignerSpec extends JsonObject {
  agent: string;
  schema_version: 1;
  version: number;
  description?: string;
  trigger: JsonObject & { type: string; feature: string; schedule?: string };
  inputs: Record<string, string>;
  steps: DesignerStep[];
  outputs: unknown;
}

export interface DesignerDraft {
  spec_json: DesignerSpec;
  yaml_spec: string;
}

export interface DesignerTool {
  name: string;
  version: string;
  description: string;
  input_schema: JsonObject;
  output_schema: JsonObject;
  config_schema: JsonObject | null;
  metadata_sha256: string;
  timeout_seconds: number;
  uses_llm: boolean;
  is_active: boolean;
  /** Server-decided availability for authoring and new jobs (GET /tools). */
  designer_available?: boolean;
  runtime_availability?: "unknown" | "observed";
  restriction_reason?: string | null;
  local_candidate?: boolean;
}

export interface DesignerIssue {
  severity: "error" | "warning";
  code: string;
  step_index: number | null;
  step_id: string | null;
  field: string | null;
  message: string;
}

export interface DesignerValidation {
  valid: boolean;
  spec_json: JsonObject | null;
  spec_sha256: string | null;
  structural_errors: string[];
  semantic_errors: string[];
  issues?: DesignerIssue[];
  /** Unresolved model aliases or prompts: the draft can be saved but not published. */
  publish_blocking?: boolean;
  feature_compatibility?: { compatible: boolean; reasons: string[]; result_mode: "review_only" | "import_capable" | null } | null;
}

export const emptySpec: DesignerSpec = {
  agent: "",
  schema_version: 1,
  version: 1,
  trigger: { type: "manual", feature: "" },
  inputs: {},
  steps: [],
  outputs: {},
};

export function objectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function editableSpec(value: unknown): value is DesignerSpec {
  if (!objectValue(value)) return false;
  const { trigger, inputs, steps } = value;
  return (
    typeof value.agent === "string" &&
    value.schema_version === 1 &&
    typeof value.version === "number" &&
    (value.description === undefined ||
      typeof value.description === "string") &&
    objectValue(trigger) &&
    typeof trigger.type === "string" &&
    typeof trigger.feature === "string" &&
    (trigger.schedule === undefined || typeof trigger.schedule === "string") &&
    objectValue(inputs) &&
    Object.values(inputs).every((type) => typeof type === "string") &&
    Array.isArray(steps) &&
    steps.every(
      (step) =>
        objectValue(step) &&
        typeof step.id === "string" &&
        typeof step.type === "string" &&
        (step.tool_version === undefined ||
          typeof step.tool_version === "string") &&
        (step.config === undefined || objectValue(step.config)) &&
        (step.when === undefined ||
          typeof step.when === "string" ||
          typeof step.when === "boolean"),
    ) &&
    Object.hasOwn(value, "outputs")
  );
}

// JSON-formatted YAML retains values and references after visual edits.
// The CMS parser handles hand-written YAML and the original source is retained on apply.
export function draftFrom(spec: DesignerSpec): DesignerDraft {
  return { spec_json: spec, yaml_spec: JSON.stringify(spec, null, 2) + "\n" };
}

export const toolPin = (tool: Pick<DesignerTool, "name" | "version">) =>
  tool.name + "@" + tool.version;

/** Availability comes from the server; the frontend keeps no restriction list. */
export function availableTool(tool: DesignerTool) {
  return tool.is_active === true && tool.designer_available !== false;
}

export function addStep(
  spec: DesignerSpec,
  tool: DesignerTool,
  tools: DesignerTool[] = [],
): DesignerSpec {
  if (!availableTool(tool)) return spec;
  let id = tool.name;
  for (let suffix = 2; spec.steps.some((step) => step.id === id); suffix++) {
    id = tool.name + "_" + suffix;
  }
  const input = piValidatorInput(spec, tool) ?? suggestConnections(spec, spec.steps.length, tool, tools.length ? tools : [tool]);
  const config = spec.trigger.feature === "pi_extraction" && tool.name === "pi_section_extract" && tool.version === "2.0.0"
    ? { granularity: "sub" } : undefined;
  return prepareFeatureResult(spec, {
    ...spec,
    steps: [
      ...spec.steps,
      { id, type: tool.name, tool_version: tool.version, input, ...(config ? { config } : {}) },
    ],
  });
}

export function addForEachGroup(spec: DesignerSpec): DesignerSpec {
  let id = "process_items";
  for (let suffix = 2; spec.steps.some((step) => step.id === id); suffix++) {
    id = "process_items_" + suffix;
  }
  const firstArrayInput = Object.entries(spec.inputs).find(([, type]) => type === "array" || type.startsWith("list["))?.[0];
  return {
    ...spec,
    steps: [
      ...spec.steps,
      {
        id,
        type: "for_each",
        for_each: firstArrayInput ? `\${inputs.${firstArrayInput}}` : "${inputs.documents}",
        on_error: "skip_item",
        steps: [],
        output: { item_index: "${item_index}" },
      },
    ],
  };
}

export function addCollectStep(spec: DesignerSpec): DesignerSpec {
  let id = "collect_items";
  for (let suffix = 2; spec.steps.some((step) => step.id === id); suffix++) {
    id = "collect_items_" + suffix;
  }
  const prevForEach = [...spec.steps].reverse().find((s) => s.type === "for_each");
  return {
    ...spec,
    steps: [
      ...spec.steps,
      {
        id,
        type: "collect",
        input: {
          from: prevForEach ? `\${${prevForEach.id}.output.items}` : "${inputs.documents}",
          flatten: true,
        },
      },
    ],
  };
}

export function moveStep(
  spec: DesignerSpec,
  from: number,
  to: number,
): DesignerSpec {
  const steps = [...spec.steps];
  if (to < 0 || to >= steps.length || !steps[from]) return spec;
  [steps[from], steps[to]] = [steps[to]!, steps[from]!];
  return { ...spec, steps };
}

const identifier = /^[a-z][a-z0-9_]*$/;
const valueRef =
  /^\$\{(inputs\.[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[\d+\])*|[a-z][a-z0-9_]*\.output(?:\.[a-zA-Z_]\w*|\[\d+\])*)\}$/;

function references(value: unknown): string[] {
  if (typeof value === "string")
    return value.includes("${") ? [value.trim()] : [];
  if (Array.isArray(value)) return value.flatMap(references);
  return objectValue(value) ? Object.values(value).flatMap(references) : [];
}

export function workflowIssues(
  spec: DesignerSpec,
  tools?: DesignerTool[],
): string[] {
  const issues: string[] = [];
  const checkTarget = (
    target: string,
    before: Set<string>,
    field: string,
    output = false,
  ) => {
    const [root, key = ""] = target.split(".");
    if (root === "inputs") {
      const name = key.split("[")[0]!;
      if (!Object.hasOwn(spec.inputs, name))
        issues.push(field + ": unknown input " + name + ".");
    } else if (root && !before.has(root)) {
      issues.push(
        field +
          ": " +
          (output ? "unknown step " : "requires an earlier step ") +
          root +
          ".",
      );
    }
  };
  const checkReferences = (
    value: unknown,
    before: Set<string>,
    field: string,
    output = false,
  ) => {
    for (const ref of references(value)) {
      const target = valueRef.exec(ref)?.[1];
      if (target) checkTarget(target, before, field, output);
      else issues.push(field + ": invalid reference " + ref + ".");
    }
  };
  if (!/^[a-z][a-z0-9-]{0,127}$/.test(spec.agent))
    issues.push("Enter an agent slug in kebab-case.");
  if (!identifier.test(spec.trigger.feature))
    issues.push("Enter a trigger feature in snake_case.");
  if (spec.trigger.type === "schedule" && !spec.trigger.schedule?.trim()) {
    issues.push("Enter a schedule for the schedule trigger.");
  }
  if (Object.keys(spec.inputs).length === 0)
    issues.push("Define at least one workflow input.");
  if (spec.steps.length === 0) issues.push("Add at least one workflow step.");
  const before = new Set<string>();
  for (const [index, step] of spec.steps.entries()) {
    const field = "Step " + (index + 1) + " (" + (step.id || "unnamed") + ")";
    if (!identifier.test(step.id) || step.id === "inputs")
      issues.push(field + ": enter a valid step ID.");
    if (before.has(step.id)) issues.push(field + ": duplicate step ID.");
    if (step.type === "for_each") {
      if (!step.for_each || !valueRef.test(step.for_each.trim())) {
        issues.push(field + ": set a valid array reference for For Each.");
      }
      if (!Array.isArray(step.steps) || step.steps.length === 0) {
        issues.push(field + ": add at least one child step inside the For Each group.");
      }
      before.add(step.id);
      continue;
    }
    if (step.type === "collect") {
      const fromRef = objectValue(step.input) && typeof step.input.from === "string" ? step.input.from : "";
      if (!fromRef || !valueRef.test(fromRef.trim())) {
        issues.push(field + ": set a valid array reference for Collect input.from.");
      }
      before.add(step.id);
      continue;
    }
    if (!step.tool_version)
      issues.push(field + ": select an exact tool version.");
    else if (tools) {
      const tool = tools.find(
        (t) => t.name === step.type && t.version === step.tool_version,
      );
      if (!tool)
        issues.push(
          field + ": " + step.type + "@" + step.tool_version + " is not registered.",
        );
      else if (!availableTool(tool))
        issues.push(
          field +
            ": " +
            (tool.restriction_reason ?? "this tool version is restricted."),
        );
    }
    checkReferences(step.input, before, field + " input");
    if (typeof step.when === "string") {
      const expression = step.when.replace(
        /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
        "",
      );
      for (const match of expression.matchAll(
        /(?<![.\w])(?:(inputs)\s*\.\s*([a-zA-Z_]\w*)|([a-z][a-z0-9_]*)\s*\.\s*output\b)/g,
      )) {
        checkTarget(
          match[1] ? "inputs." + match[2] : match[3]!,
          before,
          field + " condition",
        );
      }
    }
    before.add(step.id);
  }
  checkReferences(spec.outputs, before, "Workflow outputs", true);
  return [...new Set(issues)];
}

export function parseMapping(text: string, allowReference: boolean): unknown {
  const raw = text.trim();
  if (allowReference && valueRef.test(raw)) return raw;
  const parsed: unknown = JSON.parse(raw);
  if (
    objectValue(parsed) ||
    (allowReference && typeof parsed === "string" && valueRef.test(parsed))
  ) {
    return parsed;
  }
  throw new Error(
    allowReference
      ? "Enter a JSON object or a single workflow reference."
      : "Enter a JSON object.",
  );
}
