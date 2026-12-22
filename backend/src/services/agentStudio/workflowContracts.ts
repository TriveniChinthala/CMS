/**
 * Tool-contract checks for authored workflows (AI Playground Task Designer).
 *
 * The structural and semantic validator (specValidator.ts) mirrors the Worker's
 * own validator. These checks add what an administrator needs before a workflow
 * is saved or published: required tool inputs, references to output fields that
 * the upstream tool's schema does not declare, clearly incompatible data types,
 * and tools restricted in this environment. They use the registered schemas
 * only and add no execution semantics.
 */
import { toolAvailability } from "./catalog.js";
import { loadSeedCatalogRecords } from "./toolSeed.js";
import Ajv2020 from "ajv/dist/2020.js";

type Json = Record<string, unknown>;
export type Kind = "string" | "number" | "boolean" | "array" | "object";

export interface ContractTool {
  name: string;
  version: string;
  is_active: boolean;
  input_schema?: Json | null;
  output_schema?: Json | null;
}

export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  step_index: number | null;
  step_id: string | null;
  /** Dotted location inside the step, e.g. `input.document`, `config.model_alias`. */
  field: string | null;
  message: string;
}

const REF_RE =
  /^\$\{(inputs\.[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[\d+\])*|[a-z][a-z0-9_]*\.output(?:\.[a-zA-Z_]\w*|\[\d+\])*)\}$/;

const isObj = (v: unknown): v is Json =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function resolve(schema: unknown, defs: Json, depth = 0): Json | null {
  if (!isObj(schema) || depth > 12) return null;
  const ref = schema.$ref;
  if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
    return resolve(defs[ref.slice(8)], defs, depth + 1);
  }
  return schema;
}

/** Non-null alternatives of a schema, with `$ref` resolved. */
function alternatives(schema: unknown, defs: Json): Json[] {
  const s = resolve(schema, defs);
  if (!s) return [];
  const branches = (s.anyOf ?? s.oneOf) as unknown;
  if (Array.isArray(branches)) {
    return branches
      .flatMap((b) => alternatives(b, defs))
      .filter((b) => b.type !== "null");
  }
  return [s];
}

/** Kinds a schema accepts; null means any (unconstrained). */
export function schemaKinds(schema: unknown, defs: Json): Set<Kind> | null {
  const alts = alternatives(schema, defs);
  if (!alts.length) return null;
  const kinds = new Set<Kind>();
  for (const s of alts) {
    const t = s.type;
    const types = Array.isArray(t) ? t : t === undefined ? [] : [t];
    if (!types.length) {
      if (isObj(s.properties) || s.additionalProperties !== undefined) kinds.add("object");
      else if (s.items) kinds.add("array");
      else if (Array.isArray(s.enum)) {
        for (const v of s.enum) kinds.add(typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string");
      } else return null;
    }
    for (const x of types) {
      if (x === "integer" || x === "number") kinds.add("number");
      else if (x === "string" || x === "boolean" || x === "array" || x === "object") kinds.add(x);
      else if (x !== "null") return null;
    }
  }
  return kinds.size ? kinds : null;
}

/** Kinds a declared workflow input type can hold. */
export function inputTypeKinds(type: string): Set<Kind> | null {
  const t = type.trim();
  if (t === "string" || t === "str") return new Set(["string"]);
  if (t === "integer" || t === "number" || t === "int" || t === "float") return new Set(["number"]);
  if (t === "boolean" || t === "bool") return new Set(["boolean"]);
  if (t === "array" || t.startsWith("list[")) return new Set(["array"]);
  if (["object", "DocumentRef", "NormalizedDocument", "SectionTaxonomy"].includes(t))
    return new Set(["object"]);
  return null;
}

const STRUCTURED_INPUTS: Record<string, [string, string, string]> = {
  DocumentRef: ["pdf_extract", "2.0.0", "DocumentRef"],
  NormalizedDocument: ["chunker", "1.0.0", "NormalizedDocument"],
  SectionTaxonomy: ["pi_section_extract", "2.0.0", "SectionTaxonomy"],
};

let structuredCache: Map<string, { schema: Json; defs: Json }> | null = null;
function structuredInputSchema(type: string) {
  if (!structuredCache) {
    structuredCache = new Map();
    try {
      const seed = loadSeedCatalogRecords();
      for (const [name, [tool, version, def]] of Object.entries(STRUCTURED_INPUTS)) {
        const entry = seed.find((t) => t.name === tool && t.version === version);
        const defs = (entry?.input_schema.$defs ?? {}) as Json;
        if (isObj(defs[def])) structuredCache.set(name, { schema: defs[def] as Json, defs });
      }
    } catch {
      /* schemas unavailable: field checks on structured inputs are skipped */
    }
  }
  return structuredCache.get(type) ?? null;
}

type PathResult =
  | { ok: true; schemas: Json[]; defs: Json; dynamicPath?: boolean }
  | { ok: false; missing: string };

/** Walk `a.b[0].c` through a schema. Unknown territory is accepted. */
function walkSchema(schema: unknown, defs: Json, path: string[]): PathResult {
  let schemas = alternatives(schema, defs);
  let dynamicPath = false;
  if (!schemas.length) schemas = [{}];
  for (const segment of path) {
    const indexed = segment.startsWith("[");
    schemas = schemas.flatMap((branch) => {
      const kinds = schemaKinds(branch, defs);
      if (!kinds) {
        dynamicPath = true;
        return [{}];
      }
      if (indexed && kinds.has("array")) {
        const index = Number(segment.slice(1, -1));
        if (typeof branch.maxItems === "number" && index >= branch.maxItems) return [];
        const item = (Array.isArray(branch.prefixItems) ? branch.prefixItems[index] : undefined) ?? branch.items;
        if (item === undefined || item === true) dynamicPath = true;
        return item === false ? [] : alternatives(typeof item === "boolean" ? {} : item ?? {}, defs);
      }
      if (indexed || !kinds.has("object")) return [];
      const props = isObj(branch.properties) ? branch.properties : {};
      if (Object.hasOwn(props, segment)) return alternatives(props[segment], defs);
      if (branch.additionalProperties === false) return [];
      if (branch.additionalProperties === undefined || branch.additionalProperties === true) dynamicPath = true;
      return alternatives(branch.additionalProperties === true ? {} : branch.additionalProperties ?? {}, defs);
    });
    if (!schemas.length) return { ok: false, missing: segment };
  }
  return { ok: true, schemas, defs, dynamicPath };
}

function splitPath(rest: string): string[] {
  const out: string[] = [];
  for (const m of rest.matchAll(/\.([a-zA-Z_]\w*)|(\[\d+\])/g)) out.push(m[1] ?? m[2]!);
  return out;
}

function refs(value: unknown): string[] {
  if (typeof value === "string") return value.includes("${") ? [value.trim()] : [];
  if (Array.isArray(value)) return value.flatMap(refs);
  return isObj(value) ? Object.values(value).flatMap(refs) : [];
}

function stepToolLookup(tools: ContractTool[]) {
  const byPin = new Map(tools.map((t) => [`${t.name}@${t.version}`, t]));
  return (step: Json | undefined) =>
    step ? byPin.get(`${String(step.type)}@${String(step.tool_version ?? "")}`) : undefined;
}

/**
 * The kinds a reference resolves to, or why it does not resolve. Order and
 * existence of steps are reported by the base validator; this only looks at
 * fields and types.
 */
function referenceKinds(
  ref: string,
  spec: Json,
  stepTool: (step: Json | undefined) => ContractTool | undefined,
  stepsById: Map<string, Json>,
): PathResult | null {
  const target = REF_RE.exec(ref)?.[1];
  if (!target) return null;
  if (target.startsWith("inputs.")) {
    const name = /^inputs\.([a-zA-Z_]\w*)/.exec(target)![1]!;
    const declared = isObj(spec.inputs) ? spec.inputs[name] : undefined;
    if (typeof declared !== "string") return null;
    const path = splitPath(target.slice(("inputs." + name).length));
    const structured = structuredInputSchema(declared);
    if (structured) return walkSchema(structured.schema, structured.defs, path);
    const item = /^list\[(.+)\]$/.exec(declared)?.[1];
    if (item) {
      const entry = structuredInputSchema(item);
      return walkSchema({ type: "array", items: entry?.schema ?? { type: [...(inputTypeKinds(item) ?? [])] } }, entry?.defs ?? {}, path);
    }
    const kinds = inputTypeKinds(declared);
    return walkSchema(kinds ? { type: [...kinds] } : {}, {}, path);
  }
  const stepId = target.split(".", 1)[0]!;
  const tool = stepTool(stepsById.get(stepId));
  if (!tool?.output_schema) return { ok: true, schemas: [{}], defs: {} };
  const path = splitPath(target.slice((stepId + ".output").length));
  const defs = (tool.output_schema.$defs ?? {}) as Json;
  return walkSchema(tool.output_schema, defs, path);
}

const disjoint = (a: Set<Kind> | null, b: Set<Kind> | null) =>
  !!a && !!b && ![...a].some((k) => b.has(k));
const literalValidator = new Ajv2020({ allErrors: true, strict: false });
const compiledLiterals = new WeakMap<Json, WeakMap<Json, ReturnType<typeof literalValidator.compile>>>();

function literalIssues(value: unknown, schema: Json, defs: Json) {
  let entries = compiledLiterals.get(schema);
  if (!entries) compiledLiterals.set(schema, entries = new WeakMap());
  let validate = entries.get(defs);
  if (!validate) {
    const embedded = { ...schema, $defs: defs };
    validate = literalValidator.compile(embedded);
    literalValidator.removeSchema(embedded);
    entries.set(defs, validate);
  }
  return validate(value) ? [] : validate.errors ?? [];
}

type Match = "compatible" | "dynamic" | "incompatible";

function compareSchemas(source: unknown, sourceDefs: Json, target: unknown, targetDefs: Json, depth = 0): Match {
  if (depth > 16) return "dynamic";
  const sources = alternatives(source, sourceDefs);
  const targets = alternatives(target, targetDefs);
  if (!targets.length) return "compatible";
  if (!sources.length) return "dynamic";
  const matches = sources.map((a) => {
    const comparisons = targets.map((b): Match => {
      const have = schemaKinds(a, sourceDefs);
      const want = schemaKinds(b, targetDefs);
      if (disjoint(have, want)) return "incompatible";
      const literals = Array.isArray(a.enum) ? a.enum : Object.hasOwn(a, "const") ? [a.const] : null;
      if (literals && literals.every((value) => literalIssues(value, b, targetDefs).length)) return "incompatible";
      if (!want) return "compatible";
      if (!have || [...have].some((kind) => !want.has(kind))) return "dynamic";
      const properties = isObj(a.properties) ? a.properties : {};
      const expected = isObj(b.properties) ? b.properties : {};
      const required = Array.isArray(b.required) ? b.required as string[] : [];
      const sourceRequired = new Set(Array.isArray(a.required) ? a.required : []);
      const fields = required.map((key): Match => {
        if (!Object.hasOwn(properties, key)) return a.additionalProperties === false ? "incompatible" : "dynamic";
        const match = compareSchemas(properties[key], sourceDefs, expected[key], targetDefs, depth + 1);
        return match === "incompatible" || sourceRequired.has(key) ? match : "dynamic";
      });
      // Extra fields guaranteed by a closed target also make a whole-object binding invalid.
      if (b.additionalProperties === false && [...sourceRequired].some((key) => !Object.hasOwn(expected, key)))
        return "incompatible";
      if (a.items && b.items && typeof a.minItems === "number" && a.minItems > 0)
        fields.push(compareSchemas(a.items, sourceDefs, b.items, targetDefs, depth + 1));
      if (fields.includes("incompatible")) return "incompatible";
      return fields.includes("dynamic") ? "dynamic" : "compatible";
    });
    return comparisons.includes("compatible") ? "compatible" : comparisons.includes("dynamic") ? "dynamic" : "incompatible";
  });
  return matches.every((match) => match === "incompatible") ? "incompatible" :
    matches.every((match) => match === "compatible") ? "compatible" : "dynamic";
}

/** Contract issues for a structurally valid spec. */
export function checkWorkflowContracts(spec: Json, tools: ContractTool[], tenantId?: number): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const steps = Array.isArray(spec.steps) ? (spec.steps as Json[]) : [];
  const stepTool = stepToolLookup(tools);
  const stepsById = new Map<string, Json>();
  for (const s of steps) if (isObj(s) && typeof s.id === "string") stepsById.set(s.id, s);

  const checkValue = (
    value: unknown,
    expected: unknown,
    defs: Json,
    base: Omit<ValidationIssue, "message" | "severity" | "code">,
  ) => {
    if (typeof value === "string" && REF_RE.test(value.trim())) {
      const r = referenceKinds(value.trim(), spec, stepTool, stepsById);
      if (!r) return;
      if (!r.ok) {
        issues.push({
          ...base,
          severity: "error",
          code: "unknown_output_field",
          message: `${value.trim()} refers to '${r.missing}', which the upstream schema does not declare.`,
        });
        return;
      }
      const match = compareSchemas({ anyOf: r.schemas }, r.defs, expected, defs);
      if (match !== "compatible" || r.dynamicPath)
        issues.push({
          ...base,
          severity: match === "incompatible" ? "error" : "warning",
          code: match === "incompatible" ? "incompatible_type" : "dynamic_type",
          message: match === "incompatible" ? `${value.trim()} cannot satisfy the input schema.` :
            `${value.trim()} has a runtime-dependent shape; the Worker will validate it.`,
        });
      return;
    }
    if (isObj(expected) && !refs(value).length) {
      for (const error of literalIssues(value, expected, defs)) {
        const params = error.params as { missingProperty?: string; additionalProperty?: string };
        const suffix = params.missingProperty ?? params.additionalProperty;
        const path = error.instancePath.split("/").slice(1).map((part) =>
          /^\d+$/.test(part) ? `[${part}]` : "." + part.replace(/~1/g, "/").replace(/~0/g, "~"),
        ).join("");
        issues.push({
          ...base, field: `${base.field}${path}${suffix ? "." + suffix : ""}`, severity: "error",
          code: error.keyword === "required" ? "missing_required_input" : error.keyword === "additionalProperties" ? "unknown_input" : "invalid_literal",
          message: error.message ?? "Value does not satisfy the input schema."
        });
      }
      return;
    }
    const union = resolve(expected, defs);
    const rawBranches = union?.anyOf ?? union?.oneOf;
    if (Array.isArray(rawBranches)) {
      // A partially literal object or array can never match a null branch.
      const branches = rawBranches.filter((branch) => resolve(branch, defs)?.type !== "null");
      if (!branches.length) {
        issues.push({ ...base, severity: "error", code: "invalid_literal", message: "This input only accepts null." });
        return;
      }
      const results = branches.map((branch) => {
        const start = issues.length;
        checkValue(value, branch, defs, base);
        return issues.splice(start);
      });
      const possible = results.filter((result) => !result.some((issue) => issue.severity === "error"));
      if (possible.length === 0) {
        const closest = results.reduce((best, result) => result.length < best.length ? result : best);
        issues.push(...closest);
      } else if (possible.every((result) => result.length > 0) || (Array.isArray(union?.oneOf) && possible.length > 1)) {
        issues.push({
          ...base, severity: "warning", code: "dynamic_type",
          message: "The Worker will validate which input variant matches the resolved value."
        });
      }
      return;
    }
    if (isObj(value)) {
      const branches = alternatives(expected, defs).filter((s) => schemaKinds(s, defs)?.has("object"));
      const objectSchema = branches.length === 1 ? branches[0] : undefined;
      if (expected && !branches.length && schemaKinds(expected, defs)) {
        issues.push({ ...base, severity: "error", code: "incompatible_type", message: "This input cannot accept an object." });
        return;
      }
      if (objectSchema && Array.isArray(objectSchema.required)) {
        for (const key of objectSchema.required as string[]) {
          if (!Object.hasOwn(value, key))
            issues.push({ ...base, field: `${base.field}.${key}`, severity: "error", code: "missing_required_input", message: `'${key}' is required.` });
        }
      }
      for (const [key, nested] of Object.entries(value)) {
        const nestedSchema = (isObj(objectSchema?.properties) ? objectSchema.properties[key] : undefined) ??
          (isObj(objectSchema?.additionalProperties) ? objectSchema.additionalProperties : undefined);
        if (nestedSchema === undefined && objectSchema?.additionalProperties === false)
          issues.push({ ...base, field: `${base.field}.${key}`, severity: "error", code: "unknown_input", message: `'${key}' is not an accepted field.` });
        checkValue(nested, nestedSchema, defs, { ...base, field: `${base.field}.${key}` });
      }
      return;
    }
    if (Array.isArray(value)) {
      const expectedKinds = schemaKinds(expected, defs);
      if (expectedKinds && !expectedKinds.has("array")) {
        issues.push({ ...base, severity: "error", code: "incompatible_type", message: "This input cannot accept an array." });
        return;
      }
      const shape = alternatives(expected, defs).find((s) => s.type === "array");
      if ((typeof shape?.minItems === "number" && value.length < shape.minItems) ||
        (typeof shape?.maxItems === "number" && value.length > shape.maxItems)) {
        issues.push({ ...base, severity: "error", code: "invalid_literal", message: "This list has an invalid number of entries." });
      }
      for (const [i, item] of value.entries()) {
        const itemSchema = (Array.isArray(shape?.prefixItems) ? shape.prefixItems[i] : undefined) ?? shape?.items;
        const field = `${base.field}[${i}]`;
        if (itemSchema === false)
          issues.push({ ...base, field, severity: "error", code: "invalid_literal", message: "This list does not allow an entry at this position." });
        else checkValue(item, itemSchema, defs, { ...base, field });
      }
    }
  };

  for (const [index, step] of steps.entries()) {
    if (!isObj(step)) continue;
    const stepId = typeof step.id === "string" ? step.id : null;
    const base = { step_index: index, step_id: stepId };
    const tool = stepTool(step);
    if (!tool) continue; // unknown or unregistered pins are reported by the base validator
    const availability = toolAvailability(tool, tenantId);
    if (!availability.designer_available) {
      issues.push({
        ...base,
        severity: "error",
        code: "tool_restricted",
        field: "tool_version",
        message: `${tool.name}@${tool.version} is restricted: ${availability.restriction_reason}`,
      });
    }
    const inputSchema = (tool.input_schema ?? {}) as Json;
    const defs = (inputSchema.$defs ?? {}) as Json;
    const props = (isObj(inputSchema.properties) ? inputSchema.properties : {}) as Json;
    const required = Array.isArray(inputSchema.required) ? (inputSchema.required as string[]) : [];
    const input = step.input;
    if (input === undefined || input === null) {
      for (const key of required)
        issues.push({
          ...base,
          severity: "error",
          code: "missing_required_input",
          field: `input.${key}`,
          message: `'${key}' is required by ${tool.name}@${tool.version}. Connect it to a workflow input or an earlier step.`,
        });
      continue;
    }
    if (typeof input === "string") {
      checkValue(input, inputSchema, defs, { ...base, field: "input" });
      continue;
    }
    if (!isObj(input)) continue;
    if (required.length === 0 && Object.keys(props).length > 0 && Object.keys(input).length === 0) {
      issues.push({
        ...base,
        severity: "warning",
        code: "empty_step_input",
        field: "input",
        message: `${tool.name}@${tool.version} has no inputs connected. Connect a source input before running.`,
      });
    }
    for (const key of required) {
      if (!Object.hasOwn(input, key) || input[key] === null || input[key] === "")
        issues.push({
          ...base,
          severity: "error",
          code: "missing_required_input",
          field: `input.${key}`,
          message: `'${key}' is required by ${tool.name}@${tool.version}. Connect it to a workflow input or an earlier step.`,
        });
    }
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(props, key)) {
        if (inputSchema.additionalProperties === false)
          issues.push({
            ...base,
            severity: "error",
            code: "unknown_input",
            field: `input.${key}`,
            message: `${tool.name}@${tool.version} has no input named '${key}'.`,
          });
        continue;
      }
      checkValue(value, props[key], defs, { ...base, field: `input.${key}` });
    }
  }
  // Workflow outputs: reference fields must exist where the schema is authoritative.
  checkValue(spec.outputs, { type: "object" }, {}, { step_index: null, step_id: null, field: "outputs" });
  return issues;
}

/**
 * Harvest Claims import policy C4: drafts are created only after a recorded
 * Human Approval. A mappable Harvest workflow must therefore route the claim
 * review through an unconditional human_approval step whose decision feeds the
 * harvest_review_drafts step. An unrelated or skippable approval step does not
 * count.
 */
export function harvestApprovalContract(spec: Json, reviewId?: string): string[] {
  const steps = (Array.isArray(spec.steps) ? spec.steps : []).filter(isObj) as Json[];
  const review = steps.findIndex((s) => s.type === "harvest_review_drafts" && (reviewId === undefined || s.id === reviewId));
  if (review < 0) return [];
  const reviewInput = isObj(steps[review]!.input) ? (steps[review]!.input as Json) : {};
  const approvalRef = typeof reviewInput.approval === "string" ? reviewInput.approval.trim() : "";
  const approvalId = /^\$\{([a-z][a-z0-9_]*)\.output\}$/.exec(approvalRef)?.[1];
  const approvalIndex = steps.findIndex((s) => s.id === approvalId);
  const approval = approvalIndex >= 0 ? steps[approvalIndex] : undefined;
  if (!approval || approval.type !== "human_approval" || approval.tool_version !== "1.0.0" || approvalIndex >= review)
    return [
      "Harvest Claims needs a Human Approval step before harvest_review_drafts, and the review step's 'approval' input must be connected to that step's whole output.",
    ];
  const reasons: string[] = [];
  if (approval.when !== undefined && approval.when !== true)
    reasons.push("The Human Approval step must run unconditionally (remove its run condition).");
  const approvalInput = isObj(approval.input) ? (approval.input as Json) : {};
  const groundRef = typeof reviewInput.grounding === "string" ? reviewInput.grounding.trim() : "";
  const groundId = /^\$\{([a-z][a-z0-9_]*)\.output\}$/.exec(groundRef)?.[1];
  const ground = steps.slice(0, approvalIndex).find((step) =>
    step.id === groundId && step.type === "harvest_ground_claims" && step.tool_version === "0.1.0" &&
    (step.when === undefined || step.when === true),
  );
  const reviewsClaims = ground && typeof approvalInput.review_items === "string" &&
    approvalInput.review_items.trim() === "$" + `{${ground.id}.output.evidence_claims}`;
  if (!reviewsClaims)
    reasons.push(
      "The Human Approval step must review the evidence claims from the same harvest_ground_claims@0.1.0 step used to produce the final drafts.",
    );
  return reasons;
}

export type FeatureResultMode = "review_only" | "import_capable";

/** Check the actual exported producer, independently of result-time authorization. */
export function featureResultContract(feature: "pi_extraction" | "harvest_claims", spec: Json): {
  mode: FeatureResultMode | null;
  reasons: string[];
} {
  const steps = (Array.isArray(spec.steps) ? spec.steps : []).filter(isObj);
  const outputs = isObj(spec.outputs) ? spec.outputs : {};
  const matchesMajor = (actual: unknown, major: number) =>
    typeof actual === "string" && new RegExp(`^${major}\\.\\d+\\.\\d+$`).test(actual);
  const outputProducer = (value: unknown, path: string, tool: string, version: string) => {
    if (typeof value !== "string") return undefined;
    const target = REF_RE.exec(value.trim())?.[1];
    const id = target?.split(".", 1)[0];
    return steps.find((step) =>
      step.id === id && target === `${id}.output${path}` &&
      step.type === tool && step.tool_version === version &&
      (step.when === undefined || step.when === true),
    );
  };
  const outputProducerMajor = (value: unknown, path: string, tool: string, major: number) => {
    if (typeof value !== "string") return undefined;
    const target = REF_RE.exec(value.trim())?.[1];
    const id = target?.split(".", 1)[0];
    return steps.find((step) =>
      step.id === id && target === `${id}.output${path}` &&
      step.type === tool && matchesMajor(step.tool_version, major) &&
      (step.when === undefined || step.when === true),
    );
  };
  if (feature === "harvest_claims") {
    const legacyReview = outputProducer(spec.outputs, "", "harvest_review_drafts", "0.1.0");
    if (legacyReview) {
      const reasons = harvestApprovalContract(spec, String(legacyReview.id));
      return { mode: reasons.length ? null : "import_capable", reasons };
    }
    // Composable Harvest workflow (For Each -> Collect -> Evidence/Duplicate -> Formatter).
    // human_approval is optional: original CMS Harvest creates drafts directly for the
    // user to review, and Medical approval happens inside the existing CMS Claims Library
    // lifecycle. When approval is omitted, require_approval must be explicitly false on
    // output_formatter so drafts are not left permanently pending.
    // Validate by output contract (major version) so non-breaking tool upgrades do not
    // require editing this contract check while immutable pins remain on every execution.
    const writer = outputProducerMajor(
      outputs.database_write, "", "database_writer", 2
    );

    const formatterFields = [
      "document_id", "status", "import_executed", "overall_eligibility",
      "eligible_count", "pending_count", "blocked_count", "drafts", "notes",
    ];

    const getProjectedFormatter = () => {
      const projectedFormatter = outputProducerMajor(
        outputs.drafts, ".drafts", "output_formatter", 1
      );

      return writer && projectedFormatter &&
        formatterFields.every((field) =>
          outputProducerMajor(
            outputs[field], "." + field, "output_formatter", 1
          ) === projectedFormatter
        )
        ? projectedFormatter
        : undefined;
    };

    const formatter =
      outputProducerMajor(spec.outputs, "", "output_formatter", 1) ??
      getProjectedFormatter();

    const hasForEach = steps.some((s) => s.type === "for_each" && Array.isArray(s.steps));
    const hasCollect = steps.some((s) => s.type === "collect");
    const fmtInput = isObj(formatter?.input) ? (formatter.input as Json) : {};
    const fmtConfig = isObj(formatter?.config) ? (formatter.config as Json) : {};
    const approvalRef = typeof fmtInput.approval_result === "string" ? fmtInput.approval_result.trim() : "";
    const approvalStep = approvalRef ? outputProducerMajor(approvalRef, "", "human_approval", 1) : undefined;
    if (formatter && hasForEach && hasCollect) {
      if (approvalRef && !approvalStep) {
        return {
          mode: null,
          reasons: [
            `When approval_result is connected on output_formatter@${String(formatter.tool_version)}, it must reference an unconditional human_approval@1.x step.`,
          ],
        };
      }
      if (!approvalStep && fmtConfig.require_approval !== false) {
        return {
          mode: null,
          reasons: [
            `Without a human_approval@1.x step, set config.require_approval: false on output_formatter@${String(formatter.tool_version)} so proposed drafts are returned for CMS review.`,
          ],
        };
      }
      return { mode: "import_capable", reasons: [] };
    }
    return {
      mode: null,
      reasons: [
        "The final Harvest result must export output_formatter@1.x fed by For Each + Collect (with optional human_approval@1.x) or legacy harvest_review_drafts@0.1.0.",
      ],
    };
  }

  const sections = outputProducerMajor(outputs.sections, ".sections", "pi_section_extract", 2);
  const whole = outputProducerMajor(spec.outputs, "", "pi_section_extract", 2);
  if (!sections && !whole)
    return { mode: null, reasons: ["The final PI result must expose sections from an unconditional pi_section_extract@2.x step."] };
  if (!Object.hasOwn(outputs, "pi_validation")) {
    if (outputs.overall_eligibility !== undefined && outputs.overall_eligibility !== "pending")
      return { mode: null, reasons: ["PI results without validator evidence may only be mapped for review."] };
    return { mode: "review_only", reasons: [] };
  }
  const validator = outputProducerMajor(outputs.pi_validation, "", "pi_result_validator", 1);
  const input = isObj(validator?.input) ? validator.input : {};
  const identity = isObj(input.source_identity) ? input.source_identity : {};
  const source = isObj(outputs.source) ? outputs.source : {};
  const ref = (target: string) => "$" + "{" + target + "}";
  const document = outputProducerMajor(source.document, ".document", "pdf_extract", 2) ??
    outputProducer(source.document, ".document", "rich_pdf_project_pi", "0.1.0");
  const sectionInput = isObj(sections?.input) ? sections.input : {};
  const readerInput = isObj(document?.input) ? document.input : {};
  const wholeRich = outputProducer(document?.input, "", "pdf_extract", "3.1.0");
  const richReader = wholeRich ?? outputProducer(readerInput.rich, ".rich", "pdf_extract", "3.1.0");
  const richInput = isObj(richReader?.input) ? richReader.input : {};
  const authorizedSource = document?.type === "pdf_extract"
    ? readerInput.document === ref("inputs.file")
    : richInput.document === ref("inputs.file") && (!!wholeRich || readerInput.pi_evidence === ref(`${richReader?.id}.output.pi_evidence`));
  if (!validator || !sections || !document || !authorizedSource ||
    input.extraction !== ref(`${sections.id}.output`) ||
    sectionInput.document !== source.document ||
    input.source !== source.document ||
    input.taxonomy !== ref("inputs.taxonomy") ||
    input.required_section_codes !== ref("inputs.required_section_codes") ||
    identity.document_id !== ref("inputs.file.document_id") ||
    identity.revision !== ref("inputs.file.version_id") ||
    identity.sha256 !== ref("inputs.file.sha256") ||
    source.revision !== identity.revision || source.sha256 !== identity.sha256 ||
    outputs.overall_eligibility !== "pending")
    return { mode: null, reasons: ["PI import requires the complete output of pi_result_validator@1.x tied to the same extracted sections and selected PDF, with matching revision and checksum provenance."] };
  return { mode: "import_capable", reasons: [] };
}
