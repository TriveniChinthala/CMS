/**
 * Schema helpers for the Task Designer: read the registered tool schemas to
 * describe types, list the references a step may use, and suggest connections.
 * Pure functions only; the server remains the authority (POST /validate).
 */
import type { DesignerSpec, DesignerTool, JsonObject } from "./designerModel";
import { toolTitle } from "./toolLabels";

export type Kind = "string" | "number" | "boolean" | "array" | "object";

const isObj = (v: unknown): v is JsonObject =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export const REF_RE =
  /^\$\{(inputs\.[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[\d+\])*|[a-z][a-z0-9_]*\.output(?:\.[a-zA-Z_]\w*|\[\d+\])*)\}$/;
export const isReference = (v: unknown): v is string =>
  typeof v === "string" && REF_RE.test(v.trim());
export const ref = (path: string) => "$" + "{" + path + "}";

export function resolve(schema: unknown, defs: JsonObject, depth = 0): JsonObject | null {
  if (!isObj(schema) || depth > 12) return null;
  const r = schema.$ref;
  if (typeof r === "string" && r.startsWith("#/$defs/"))
    return resolve(defs[r.slice(8)], defs, depth + 1);
  return schema;
}

/** Non-null alternatives, `$ref` resolved. */
export function alternatives(schema: unknown, defs: JsonObject): JsonObject[] {
  const s = resolve(schema, defs);
  if (!s) return [];
  const branches = s.anyOf ?? s.oneOf;
  if (Array.isArray(branches))
    return branches.flatMap((b) => alternatives(b, defs)).filter((b) => b.type !== "null");
  return [s];
}

export function nullable(schema: unknown, defs: JsonObject): boolean {
  const s = resolve(schema, defs);
  const branches = s?.anyOf ?? s?.oneOf;
  return Array.isArray(branches) && branches.some((b) => isObj(b) && b.type === "null");
}

/** Kinds accepted by a schema; null = unconstrained. */
export function schemaKinds(schema: unknown, defs: JsonObject): Set<Kind> | null {
  const alts = alternatives(schema, defs);
  if (!alts.length) return null;
  const kinds = new Set<Kind>();
  for (const s of alts) {
    const types = Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type];
    if (!types.length) {
      if (isObj(s.properties) || s.additionalProperties !== undefined) kinds.add("object");
      else if (s.items) kinds.add("array");
      else if (Array.isArray(s.enum))
        for (const v of s.enum)
          kinds.add(typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string");
      else return null;
    }
    for (const t of types) {
      if (t === "integer" || t === "number") kinds.add("number");
      else if (t === "string" || t === "boolean" || t === "array" || t === "object") kinds.add(t);
      else if (t !== "null") return null;
    }
  }
  return kinds.size ? kinds : null;
}

export function inputTypeKinds(type: string): Set<Kind> | null {
  if (type === "string") return new Set(["string"]);
  if (type === "integer" || type === "number") return new Set(["number"]);
  if (type === "boolean") return new Set(["boolean"]);
  if (type === "array" || type.startsWith("list[")) return new Set(["array"]);
  if (["object", "DocumentRef", "NormalizedDocument", "SectionTaxonomy"].includes(type))
    return new Set(["object"]);
  return null;
}

export const kindsCompatible = (a: Set<Kind> | null, b: Set<Kind> | null) =>
  !a || !b || [...a].some((k) => b.has(k));

const GENERIC_TYPE_TEXTS = new Set([
  "",
  "any",
  "object",
  "array",
  "string",
  "integer",
  "number",
  "boolean",
  "list of any",
  "list of object",
]);

function normalizeTypeTerm(text: string): string {
  const t = text.trim();
  const listMatch = /^list\[(.+)\]$/i.exec(t);
  return listMatch ? `list of ${listMatch[1]!.trim()}` : t;
}

/**
 * Metadata-driven compatibility check between an upstream reference and a
 * target tool input. Rejects mismatched named schema types (e.g.
 * `PdfExtractOutput` vs `OutputFormatterOutput`, or `list of TaxonomyEntry`
 * vs `list of HarvestSource`) while allowing dynamic untyped outputs such as
 * `collect.output.items` (`list of any` / `array`).
 */
export function referenceCompatible(
  option: RefOption,
  targetKinds: Set<Kind> | null,
  targetTypeText?: string,
): boolean {
  if (!kindsCompatible(option.kinds, targetKinds)) return false;
  if (!targetTypeText) return true;
  const targetTerms = targetTypeText.split(" or ").map(normalizeTypeTerm);
  const specificTarget = targetTerms.filter((t) => !GENERIC_TYPE_TEXTS.has(t));
  if (specificTarget.length === 0) return true;
  const sourceTerms = option.typeText.split(" or ").map(normalizeTypeTerm);
  const specificSource = sourceTerms.filter((t) => !GENERIC_TYPE_TEXTS.has(t));
  // Untyped/dynamic sources (e.g. collect items or generic `object`) may still satisfy at runtime.
  if (specificSource.length === 0) return true;
  return specificSource.some((s) => specificTarget.includes(s));
}

/** Names of `$defs` a schema refers to (directly or through anyOf). */
export function defNames(schema: unknown): string[] {
  if (!isObj(schema)) return [];
  const out: string[] = [];
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/$defs/"))
    out.push(schema.$ref.slice(8));
  for (const b of [...((schema.anyOf as unknown[]) ?? []), ...((schema.oneOf as unknown[]) ?? [])])
    out.push(...defNames(b));
  return out;
}

/** Human-readable type: "NormalizedDocument or ExtractedDocument", "list of string", "integer". */
export function describeType(schema: unknown, defs: JsonObject): string {
  const s = resolve(schema, defs);
  if (!isObj(schema) || !s) return "any";
  const names = defNames(schema);
  if (names.length) return names.join(" or ");
  const alts = alternatives(schema, defs);
  if (alts.length > 1) return alts.map((a) => describeType(a, defs)).join(" or ");
  const one = alts[0] ?? s;
  if (Array.isArray(one.enum)) return "one of " + one.enum.map(String).join(", ");
  if (one.type === "array") return "list of " + describeType(one.items, defs);
  if (typeof one.type === "string") return one.type;
  if (isObj(one.properties)) return "object";
  return "any";
}

/** Schema for a structured workflow input type, taken from any registered tool's `$defs`. */
export function workflowInputSchema(
  type: string,
  tools: DesignerTool[],
): { schema: JsonObject; defs: JsonObject } | null {
  for (const tool of tools) {
    for (const s of [tool.input_schema, tool.output_schema]) {
      const defs = isObj(s?.$defs) ? (s!.$defs as JsonObject) : {};
      if (isObj(defs[type])) return { schema: defs[type] as JsonObject, defs };
    }
  }
  return null;
}

export interface RefOption {
  /** `${…}` expression stored in the spec. */
  value: string;
  label: string;
  group: string;
  kinds: Set<Kind> | null;
  typeText: string;
  /** Entire output of a step, or a workflow input itself. */
  whole: boolean;
  source: string;
}

function fieldOptions(
  base: string,
  schema: unknown,
  defs: JsonObject,
  group: string,
  source: string,
  depth: number,
  out: RefOption[],
) {
  if (depth <= 0) return;
  const objects = alternatives(schema, defs).filter((s) => isObj(s.properties));
  for (const obj of objects) {
    for (const [name, prop] of Object.entries(obj.properties as JsonObject)) {
      const path = base + "." + name;
      if (out.some((o) => o.value === ref(path))) continue;
      out.push({
        value: ref(path),
        label: path.split(".").slice(1).join(".").replace(/^output\./, ""),
        group,
        kinds: schemaKinds(prop, defs),
        typeText: describeType(prop, defs),
        whole: false,
        source,
      });
      fieldOptions(path, prop, defs, group, source, depth - 1, out);
    }
  }
}

export const toolFor = (tools: DesignerTool[], type: string, version?: string) =>
  tools.find((t) => t.name === type && t.version === version);

/** References available to the step at `index` (all steps when index = steps.length). */
export function referenceOptions(
  spec: DesignerSpec,
  index: number,
  tools: DesignerTool[],
): RefOption[] {
  const out: RefOption[] = [];
  for (const [name, type] of Object.entries(spec.inputs)) {
    const group = "Workflow inputs";
    out.push({
      value: ref("inputs." + name),
      label: name,
      group,
      kinds: inputTypeKinds(type),
      typeText: type,
      whole: true,
      source: "inputs." + name,
    });
    const structured = workflowInputSchema(type, tools);
    if (structured)
      fieldOptions("inputs." + name, structured.schema, structured.defs, group, "inputs." + name, 1, out);
  }
  for (const [stepIndex, step] of spec.steps.slice(0, index).entries()) {
    if (!step.id) continue;
    const tool = toolFor(tools, step.type, step.tool_version);
    const group = `${stepIndex + 1}. ${toolTitle(step.type)}`;
    const defs = isObj(tool?.output_schema?.$defs) ? (tool!.output_schema.$defs as JsonObject) : {};
    out.push({
      value: ref(step.id + ".output"),
      label: "entire output",
      group,
      kinds: tool ? schemaKinds(tool.output_schema, defs) ?? new Set(["object"]) : null,
      typeText: typeof tool?.output_schema?.title === "string" ? tool.output_schema.title : "object",
      whole: true,
      source: step.id,
    });
    if (tool) fieldOptions(step.id + ".output", tool.output_schema, defs, group, step.id, 3, out);
  }
  return out;
}

export interface InputField {
  name: string;
  schema: JsonObject;
  defs: JsonObject;
  required: boolean;
  title: string;
  description: string;
  typeText: string;
  kinds: Set<Kind> | null;
}

export function toolInputFields(tool: DesignerTool | undefined): InputField[] {
  if (!tool) return [];
  const schema = tool.input_schema ?? {};
  const defs = isObj(schema.$defs) ? (schema.$defs as JsonObject) : {};
  const props = isObj(schema.properties) ? (schema.properties as JsonObject) : {};
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  return Object.entries(props)
    .map(([name, prop]) => ({
      name,
      schema: (isObj(prop) ? prop : {}) as JsonObject,
      defs,
      required: required.has(name),
      title: isObj(prop) && typeof prop.title === "string" ? prop.title : name,
      description: isObj(prop) && typeof prop.description === "string" ? prop.description : "",
      typeText: describeType(prop, defs),
      kinds: schemaKinds(prop, defs),
    }))
    .sort((a, b) => Number(b.required) - Number(a.required));
}

/** Output field names of a tool, with types (for the registry and the canvas). */
export function toolOutputFields(tool: DesignerTool | undefined) {
  const schema = tool?.output_schema ?? {};
  const defs = isObj(schema.$defs) ? (schema.$defs as JsonObject) : {};
  const props = isObj(schema.properties) ? (schema.properties as JsonObject) : {};
  return Object.entries(props).map(([name, prop]) => ({
    name,
    typeText: describeType(prop, defs),
    description: isObj(prop) && typeof prop.description === "string" ? prop.description : "",
  }));
}

/**
 * Suggested mapping for a newly added step: each tool input is connected to a
 * workflow input or an earlier step's output when the name or the declared
 * schema type matches and the kinds are compatible. Nothing else is filled in.
 */
export function suggestConnections(
  spec: DesignerSpec,
  index: number,
  tool: DesignerTool,
  tools: DesignerTool[],
): JsonObject {
  const mapping: JsonObject = {};
  const options = referenceOptions(spec, index, tools);
  for (const field of toolInputFields(tool)) {
    const wanted = new Set(defNames(field.schema));
    const fits = (o: RefOption) => referenceCompatible(o, field.kinds, field.typeText);
    // 1. A workflow input whose declared type is the schema's own type.
    let pick = options.find(
      (o) => o.group === "Workflow inputs" && o.whole && wanted.has(o.typeText) && fits(o),
    );
    // 2. A workflow input with the same name and compatible schema.
    pick ??= options.find(
      (o) => o.group === "Workflow inputs" && o.whole && o.label === field.name && fits(o),
    );
    // 3. The latest earlier step's output field of the same name and compatible schema.
    pick ??= [...options]
      .reverse()
      .find((o) => o.group !== "Workflow inputs" && !o.whole && o.label === field.name && fits(o));
    // 3b. The latest earlier step's output field whose declared type is the schema's type.
    pick ??= [...options]
      .reverse()
      .find((o) => o.group !== "Workflow inputs" && !o.whole && wanted.has(o.typeText) && fits(o));
    // 4. The latest earlier step whose entire output is the schema's type.
    pick ??= [...options]
      .reverse()
      .find((o) => o.whole && o.group !== "Workflow inputs" && wanted.has(o.typeText) && fits(o));
    if (pick) mapping[field.name] = pick.value;
  }
  return mapping;
}

const findStep = (spec: DesignerSpec, type: string) =>
  spec.steps.find((s) => s.type === type)?.id;

/**
 * Result layout a business feature's importer reads, built from the steps the
 * administrator added. Returns null when the needed steps are missing.
 */
export function featureOutputs(feature: string, spec: DesignerSpec): unknown | null {
  if (feature === "harvest_claims") {
    const review = findStep(spec, "harvest_review_drafts");
    return review ? ref(review + ".output") : null;
  }
  if (feature !== "pi_extraction") return null;
  const extract = findStep(spec, "pdf_extract");
  const sections = findStep(spec, "pi_section_extract");
  if (!extract || !sections) return null;
  const project = findStep(spec, "rich_pdf_project_pi");
  const validate = findStep(spec, "pi_result_validator");
  const fileInput = Object.entries(spec.inputs).find(([, t]) => t === "DocumentRef")?.[0];
  const taxonomy = Object.entries(spec.inputs).find(([, t]) => t === "SectionTaxonomy")?.[0];
  const codes = Object.entries(spec.inputs).find(([, t]) => t === "list[str]")?.[0];
  const rich = spec.steps.find((s) => s.id === extract)?.tool_version?.startsWith("3.");
  const out: JsonObject = {};
  if (rich) out.rich = ref(extract + ".output.rich");
  if (project) out.projection = ref(project + ".output");
  if (validate) out.pi_validation = ref(validate + ".output");
  for (const f of ["document_id", "taxonomy_id", "taxonomy_version", "sections", "unassigned_block_ids", "warnings"])
    out[f] = ref(sections + ".output." + f);
  const documentRef = project ? ref(project + ".output.document") : ref(extract + ".output.document");
  out.source = {
    document: documentRef,
    ...(fileInput
      ? { revision: ref("inputs." + fileInput + ".version_id"), sha256: ref("inputs." + fileInput + ".sha256") }
      : {}),
    ...(rich
      ? {
          total_pages: ref(extract + ".output.rich.extraction.page_count"),
          extracted_pages: ref((project ?? extract) + ".output.document.page_count"),
          truncated: false,
        }
      : {
          total_pages: ref(extract + ".output.total_pages"),
          extracted_pages: ref(extract + ".output.extracted_pages"),
          truncated: ref(extract + ".output.truncated"),
        }),
  };
  if (taxonomy || codes)
    out.review_policy = {
      ...(taxonomy ? { taxonomy: ref("inputs." + taxonomy) } : {}),
      ...(codes ? { required_section_codes: ref("inputs." + codes) } : {}),
    };
  out.overall_eligibility = "pending";
  return out;
}

/** Fill a standard result only while it is empty or still matches the previous default. */
export function prepareFeatureResult(before: DesignerSpec, after: DesignerSpec): DesignerSpec {
  const feature = after.trigger.feature;
  const { steps } = after;
  const [reader, sections, validator] = steps;
  const pi = feature === "pi_extraction" && (steps.length === 2 || steps.length === 3) &&
    reader?.type === "pdf_extract" && reader.tool_version === "2.0.0" &&
    sections?.type === "pi_section_extract" && sections.tool_version === "2.0.0" &&
    (!validator || (validator.type === "pi_result_validator" && validator.tool_version === "1.0.0")) &&
    after.inputs.file === "DocumentRef" && after.inputs.taxonomy === "SectionTaxonomy" &&
    after.inputs.required_section_codes === "list[str]" && Object.keys(after.inputs).length === 3 &&
    steps.every((step) => step.when === undefined || step.when === true);
  const last = steps.at(-1);
  const harvest = feature === "harvest_claims" && last?.type === "harvest_review_drafts" &&
    last.tool_version === "0.1.0" && (last.when === undefined || last.when === true);
  if (!pi && !harvest) return after;

  const empty = after.outputs === undefined || (isObj(after.outputs) && !Object.keys(after.outputs).length);
  const oldLayout = featureOutputs(before.trigger.feature, before);
  if (!empty && (oldLayout === null || JSON.stringify(after.outputs) !== JSON.stringify(oldLayout))) return after;
  return { ...after, outputs: featureOutputs(feature, after) };
}

export function piValidatorInput(spec: DesignerSpec, tool: DesignerTool): JsonObject | null {
  const [reader, sections] = spec.steps;
  if (spec.trigger.feature !== "pi_extraction" || tool.name !== "pi_result_validator" || tool.version !== "1.0.0" ||
    spec.steps.length !== 2 || reader?.type !== "pdf_extract" || reader.tool_version !== "2.0.0" ||
    sections?.type !== "pi_section_extract" || sections.tool_version !== "2.0.0" ||
    spec.inputs.file !== "DocumentRef" || spec.inputs.taxonomy !== "SectionTaxonomy" ||
    spec.inputs.required_section_codes !== "list[str]") return null;
  return {
    source: ref(reader.id + ".output.document"),
    extraction: ref(sections.id + ".output"),
    taxonomy: ref("inputs.taxonomy"),
    required_section_codes: ref("inputs.required_section_codes"),
    source_identity: {
      document_id: ref("inputs.file.document_id"),
      revision: ref("inputs.file.version_id"),
      sha256: ref("inputs.file.sha256"),
    },
    completeness: {
      total_pages: ref(reader.id + ".output.total_pages"),
      extracted_pages: ref(reader.id + ".output.extracted_pages"),
      truncated: ref(reader.id + ".output.truncated"),
    },
  };
}

/** Every `${…}` used in a value, with the location inside it. */
export function referencesIn(value: unknown, path = ""): Array<{ path: string; ref: string }> {
  if (isReference(value)) return [{ path, ref: value.trim() }];
  if (Array.isArray(value))
    return value.flatMap((v, i) => referencesIn(v, path + "[" + i + "]"));
  if (isObj(value))
    return Object.entries(value).flatMap(([k, v]) => referencesIn(v, path ? path + "." + k : k));
  return [];
}

/** The node a reference comes from: `inputs.file` or a step ID. */
export function referenceSource(reference: string): string | null {
  const target = REF_RE.exec(reference.trim())?.[1];
  if (!target) return null;
  if (target.startsWith("inputs.")) return "inputs." + target.split(/[.[]/)[1];
  return target.split(".", 1)[0]!;
}

/** Path segments of `a.b[0].c`. */
export function pathSegments(path: string): Array<string | number> {
  const out: Array<string | number> = [];
  for (const m of path.matchAll(/([^.[\]]+)|\[(\d+)\]/g))
    out.push(m[2] !== undefined ? Number(m[2]) : m[1]!);
  return out;
}

/**
 * Remove the value at `path` (as reported by `referencesIn`). An empty path
 * removes the whole value. Emptied containers are kept, so the mapping stays
 * in the shape the administrator built.
 */
export function removeAtPath(value: unknown, path: string): unknown {
  const segs = pathSegments(path);
  if (!segs.length) return undefined;
  const walk = (v: unknown, i: number): unknown => {
    const key = segs[i]!;
    if (Array.isArray(v) && typeof key === "number") {
      if (i === segs.length - 1) return v.filter((_, j) => j !== key);
      return v.map((item, j) => (j === key ? walk(item, i + 1) : item));
    }
    if (isObj(v) && typeof key === "string" && Object.hasOwn(v, key)) {
      const next = { ...v };
      if (i === segs.length - 1) delete next[key];
      else next[key] = walk(v[key], i + 1);
      return next;
    }
    return v;
  };
  return walk(value, 0);
}

/** The index of the step a node or reference source names (-1 for inputs). */
export function sourceIndex(spec: DesignerSpec, source: string): number {
  if (source.startsWith("inputs.")) return -1;
  return spec.steps.findIndex((s) => s.id === source);
}
