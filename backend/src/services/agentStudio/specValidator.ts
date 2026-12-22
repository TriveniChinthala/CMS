import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { loadSeedCatalogRecords } from "./toolSeed.js";
import * as yaml from "js-yaml";
import { AGENT_STUDIO_ASSETS_DIR } from "../../lib/appPaths.js";

const VALUE_REF_RE =
  /^\$\{(inputs\.[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[\d+\])*|[a-z][a-z0-9_]*\.output(?:\.[a-zA-Z_]\w*|\[\d+\])*)\}$/;
const ITEM_VALUE_REF_RE =
  /^\$\{(inputs\.[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[\d+\])*|[a-z][a-z0-9_]*\.output(?:\.[a-zA-Z_]\w*|\[\d+\])*|item(?:\.[a-zA-Z_]\w*|\[\d+\])*|item_index)\}$/;

export interface ToolRegistryEntry {
  name: string;
  version: string;
  is_active: boolean;
  config_schema: Record<string, unknown> | null;
}

export interface SpecValidationResult {
  valid: boolean;
  spec_json: Record<string, unknown> | null;
  spec_sha256: string | null;
  structural_errors: string[];
  semantic_errors: string[];
  /** Structured issues with step and field, for the Task Designer (AI Playground). */
  issues?: Array<{
    severity: "error" | "warning";
    code: string;
    step_index: number | null;
    step_id: string | null;
    field: string | null;
    message: string;
  }>;
}

export class YamlSpecParseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

let cachedSchema: Record<string, unknown> | null = null;
let cachedValidateFn: ReturnType<Ajv2020["compile"]> | null = null;
const ajvInstance = new Ajv2020({ allErrors: true, strict: false });

const structuredInputs = {
  DocumentRef: ["pdf_extract", "2.0.0", "DocumentRef"],
  NormalizedDocument: ["chunker", "1.0.0", "NormalizedDocument"],
  SectionTaxonomy: ["pi_section_extract", "2.0.0", "SectionTaxonomy"],
  "list[Section]": ["chunker", "1.0.0", "Section"],
} as const;
type StructuredInput = keyof typeof structuredInputs;
const inputValidators = new Map<StructuredInput, ReturnType<typeof ajvInstance.compile>>();

function validateStructuredInput(type: StructuredInput, value: unknown): boolean {
  let validate = inputValidators.get(type);
  if (!validate) {
    const [name, version, definition] = structuredInputs[type];
    const catalog = loadSeedCatalogRecords().find(
      (tool) => tool.name === name && tool.version === version,
    );
    const definitions = catalog?.input_schema.$defs as Record<string, unknown> | undefined;
    if (!definitions?.[definition])
      throw new Error(`Canonical input definition is unavailable for ${type}`);
    const ref = { $ref: `#/$defs/${definition}` };
    validate = ajvInstance.compile({
      ...(type === "list[Section]" ? { type: "array", items: ref } : ref),
      $defs: definitions,
    });
    inputValidators.set(type, validate);
  }
  return validate(value) === true;
}

/** Enforce the schema and the entry-code invariant checked by the Worker. */
export function matchesSectionTaxonomy(value: unknown): boolean {
  if (!validateStructuredInput("SectionTaxonomy", value)) return false;
  const { entries } = value as { entries: { code: string }[] };
  return new Set(entries.map(({ code }) => code)).size === entries.length;
}

function matchesNormalizedDocument(value: unknown): boolean {
  if (!validateStructuredInput("NormalizedDocument", value)) return false;
  const document = value as {
    page_count: number;
    pages: { page_number: number; blocks?: { block_id: string; page_number: number }[] }[];
    reading_order?: string[];
  };
  if (document.page_count !== document.pages.length) return false;
  const blockIds = new Set<string>();
  for (const page of document.pages) {
    for (const block of page.blocks ?? []) {
      if (block.page_number !== page.page_number || blockIds.has(block.block_id)) return false;
      blockIds.add(block.block_id);
    }
  }
  const order = document.reading_order ?? [];
  return new Set(order).size === order.length && order.every((id) => blockIds.has(id));
}

/** Validate wire values with the same frozen tool schemas used by the registry. */
export function matchesWorkflowInput(type: string, value: unknown): boolean {
  switch (type) {
    case "pdf":
    case "DocumentRef":
      return validateStructuredInput("DocumentRef", value);
    case "NormalizedDocument":
      return matchesNormalizedDocument(value);
    case "SectionTaxonomy":
      return matchesSectionTaxonomy(value);
    case "list[Section]":
      return validateStructuredInput("list[Section]", value) &&
        (value as { page_start: number; page_end: number }[]).every(
          ({ page_start, page_end }) => page_start <= page_end,
        );
    case "str":
    case "string":
      return typeof value === "string";
    case "bool":
    case "boolean":
      return typeof value === "boolean";
    case "int":
    case "integer":
      return Number.isInteger(value);
    case "float":
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "list[str]":
      return Array.isArray(value) && value.every((item) => typeof item === "string");
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return false;
  }
}

/** The deployed shared Worker hashes only safe integer JSON values for manifests. */
export function isSharedManifestValue(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (typeof value === "string") return !/[\u0000\uD800-\uDFFF]/u.test(value);
  if (Array.isArray(value)) return value.every(isSharedManifestValue);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).every(
      ([key, child]) => isSharedManifestValue(key) && isSharedManifestValue(child),
    );
  }
  return value === null || typeof value === "boolean";
}

function getStructuralValidator() {
  if (!cachedValidateFn) {
    const schemaPath = path.join(
      AGENT_STUDIO_ASSETS_DIR,
      "agent-spec.schema.json",
    );
    cachedSchema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Record<
      string,
      unknown
    >;
    cachedValidateFn = ajvInstance.compile(cachedSchema);
  }
  return cachedValidateFn;
}

function findNonJsonValue(value: unknown): boolean {
  const active = new Set<object>();
  let nodes = 0;
  function visit(v: unknown, depth: number): boolean {
    if (++nodes > 50000 || depth > 100) return true;
    if (v instanceof Date || v instanceof Uint8Array) return true;
    if (typeof v === "number" && !Number.isFinite(v)) return true;
    if (v && typeof v === "object") {
      if (active.has(v)) return true;
      active.add(v);
      const invalid = Object.values(v).some((child) => visit(child, depth + 1));
      active.delete(v);
      return invalid;
    }
    return false;
  }
  return visit(value, 0);
}

export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`).join(",")}}`;
}

export function computeSpecSha256(spec: Record<string, unknown>): string {
  return crypto
    .createHash("sha256")
    .update(canonicalJsonString(spec), "utf8")
    .digest("hex");
}

/**
 * Parse YAML safely matching `foundation/yaml_validator.py` and `ajv_validate.mjs`:
 * rejects duplicate keys, executable/custom tags, non-object roots, and non-JSON scalars.
 */
export function parseSafeYaml(yamlText: string): Record<string, unknown> {
  if (typeof yamlText !== "string" || !yamlText.trim()) {
    throw new YamlSpecParseError(
      "INVALID_YAML",
      "YAML specification must be a non-empty string",
    );
  }
  if (yamlText.length > 100000)
    throw new YamlSpecParseError(
      "SPEC_TOO_LARGE",
      "Workflow specification exceeds 100000 characters.",
    );
  let doc: unknown;
  try {
    doc = yaml.load(yamlText, { schema: yaml.YAML11_SCHEMA, json: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = /duplicated mapping key/i.test(msg)
      ? "DUPLICATE_YAML_KEY"
      : "INVALID_YAML";
    throw new YamlSpecParseError(code, `Unsafe or invalid YAML syntax: ${msg}`);
  }
  if (
    !doc ||
    typeof doc !== "object" ||
    Array.isArray(doc) ||
    findNonJsonValue(doc)
  ) {
    throw new YamlSpecParseError(
      "NON_JSON_YAML_VALUE",
      "Workflow specification must be a JSON-compatible YAML mapping (quote date/special scalars as strings)",
    );
  }
  return doc as Record<string, unknown>;
}

export function validateSpecStructure(spec: Record<string, unknown>): string[] {
  const validate = getStructuralValidator();
  const ok = validate(spec);
  if (ok) return [];
  return (validate.errors ?? []).map((err) => {
    const p = err.instancePath
      ? err.instancePath.replace(/^\//, "").replace(/\//g, ".")
      : "<root>";
    return `${p}: ${err.message ?? "schema violation"}`;
  });
}

// ---------------------------------------------------------------------------
// Safe recursive-descent `when` expression AST validator (no eval/Function)
// Parity with `foundation/yaml_validator.py` `validate_when_ast`.
// ---------------------------------------------------------------------------

type TokKind =
  | "ident"
  | "number"
  | "string"
  | "op"
  | "dot"
  | "lbrack"
  | "rbrack"
  | "lparen"
  | "rparen"
  | "eof";

interface Tok {
  kind: TokKind;
  value: string;
}

function tokenizeWhen(expr: string): Tok[] {
  const tokens: Tok[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === ".") {
      tokens.push({ kind: "dot", value: "." });
      i++;
      continue;
    }
    if (ch === "[") {
      tokens.push({ kind: "lbrack", value: "[" });
      i++;
      continue;
    }
    if (ch === "]") {
      tokens.push({ kind: "rbrack", value: "]" });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")" });
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=") {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    if (ch === "<" || ch === ">") {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let str = "";
      let closed = false;
      while (j < expr.length) {
        const c = expr[j]!;
        if (c === "\\" && j + 1 < expr.length) {
          str += expr[j + 1];
          j += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          j++;
          break;
        }
        str += c;
        j++;
      }
      if (!closed)
        throw new Error("Unterminated string literal in `when` expression");
      tokens.push({ kind: "string", value: str });
      i = j;
      continue;
    }
    if (/\d/.test(ch) || (ch === "-" && /\d/.test(expr[i + 1] ?? ""))) {
      const m = /^-?\d+(?:\.\d+)?/.exec(expr.slice(i));
      if (!m) throw new Error("Invalid number in `when` expression");
      tokens.push({ kind: "number", value: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = /^[a-zA-Z_]\w*/.exec(expr.slice(i));
      tokens.push({ kind: "ident", value: m![0] });
      i += m![0].length;
      continue;
    }
    throw new Error(`Disallowed character '${ch}' in \`when\` expression`);
  }
  tokens.push({ kind: "eof", value: "" });
  return tokens;
}

export function validateWhenExpression(
  expression: string,
): Array<{ kind: "inputs" | "step"; name: string }> {
  const stripped = expression.trim();
  if (!stripped.startsWith("${") || !stripped.endsWith("}")) {
    throw new Error("`when` string must be wrapped in ${...}");
  }
  const inner = stripped.slice(2, -1).trim();
  if (!inner) {
    throw new Error("Empty `when` expression");
  }
  if (inner.includes("${") || inner.includes("}")) {
    throw new Error("Nested ${...} is forbidden in `when` expressions");
  }

  const tokens = tokenizeWhen(inner);
  let pos = 0;
  const peek = () => tokens[pos]!;
  const consume = () => tokens[pos++]!;
  const refs: Array<{ kind: "inputs" | "step"; name: string }> = [];

  function parseOr(): void {
    parseAnd();
    while (peek().kind === "ident" && peek().value === "or") {
      consume();
      parseAnd();
    }
  }

  function parseAnd(): void {
    parseNot();
    while (peek().kind === "ident" && peek().value === "and") {
      consume();
      parseNot();
    }
  }

  function parseNot(): void {
    if (peek().kind === "ident" && peek().value === "not") {
      consume();
      parseNot();
      return;
    }
    parseCompare();
  }

  function parseCompare(): void {
    parseAtom();
    while (true) {
      const t = peek();
      if (t.kind === "op") {
        consume();
        parseAtom();
        continue;
      }
      if (t.kind === "ident" && t.value === "in") {
        consume();
        parseAtom();
        continue;
      }
      if (
        t.kind === "ident" &&
        t.value === "not" &&
        tokens[pos + 1]?.kind === "ident" &&
        tokens[pos + 1]?.value === "in"
      ) {
        consume();
        consume();
        parseAtom();
        continue;
      }
      break;
    }
  }

  function parseAtom(): void {
    const t = peek();
    if (t.kind === "lparen") {
      consume();
      parseOr();
      if (peek().kind !== "rparen") {
        throw new Error("Unclosed '(' in `when` expression");
      }
      consume();
      return;
    }
    if (t.kind === "number" || t.kind === "string") {
      consume();
      return;
    }
    if (t.kind === "ident") {
      const root = consume().value;
      if (
        root === "true" ||
        root === "false" ||
        root === "null" ||
        root === "True" ||
        root === "False" ||
        root === "None"
      ) {
        if (peek().kind === "lparen" || peek().kind === "dot") {
          throw new Error(`Invalid attribute/call on literal '${root}'`);
        }
        return;
      }
      if (root === "and" || root === "or" || root === "not" || root === "in") {
        throw new Error(`Unexpected keyword '${root}' in \`when\` expression`);
      }
      const chain: string[] = [root];
      while (peek().kind === "dot" || peek().kind === "lbrack") {
        if (peek().kind === "dot") {
          consume();
          const attr = peek();
          if (attr.kind !== "ident") {
            throw new Error(
              "Expected attribute name after '.' in `when` expression",
            );
          }
          if (attr.value.startsWith("_")) {
            throw new Error(
              `Private/dunder attribute '${attr.value}' is forbidden in \`when\` expressions`,
            );
          }
          consume();
          chain.push(attr.value);
        } else {
          consume();
          parseAtom();
          if (peek().kind !== "rbrack") {
            throw new Error("Unclosed '[' in `when` expression");
          }
          consume();
        }
      }
      if (peek().kind === "lparen") {
        throw new Error("Function calls are forbidden in `when` expressions");
      }
      if (chain.length < 2) {
        throw new Error(
          `Bare identifier '${root}' must start with 'inputs.' or '<step_id>.output'`,
        );
      }
      if (chain[0] === "inputs") {
        refs.push({ kind: "inputs", name: chain[1]! });
      } else if (chain[1] === "output") {
        refs.push({ kind: "step", name: chain[0]! });
      } else {
        throw new Error(
          `Reference '${chain.join(".")}' must start with 'inputs.' or '<step_id>.output'`,
        );
      }
      return;
    }
    throw new Error(
      `Unexpected token '${t.value || t.kind}' in \`when\` expression`,
    );
  }

  parseOr();
  if (peek().kind !== "eof") {
    throw new Error(
      `Unexpected trailing token '${peek().value}' in \`when\` expression`,
    );
  }
  return refs;
}

function extractRefs(value: unknown, path: string): Array<{ value: string; path: string }> {
  if (typeof value === "string") {
    return value.includes("${") ? [{ value, path }] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => extractRefs(item, `${path}[${index}]`));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => extractRefs(item, `${path}.${key}`));
  }
  return [];
}

export function validateSpecSemantics(
  spec: Record<string, unknown>,
  tools: ToolRegistryEntry[],
  opts: { requireToolVersion?: boolean } = {},
): string[] {
  const errors: string[] = [];
  const requireToolVersion = opts.requireToolVersion ?? true;
  const inputs = (spec.inputs ?? {}) as Record<string, unknown>;
  const steps = Array.isArray(spec.steps)
    ? (spec.steps as Array<Record<string, unknown>>)
    : [];

  const activeTools = tools.filter((t) => t.is_active);
  const byName = new Map<string, ToolRegistryEntry[]>();
  const byExact = new Map<string, ToolRegistryEntry>();
  for (const t of activeTools) {
    const list = byName.get(t.name) ?? [];
    list.push(t);
    byName.set(t.name, list);
    byExact.set(`${t.name}@${t.version}`, t);
  }

  const seenSteps = new Set<string>();

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (!step || typeof step !== "object") continue;
    const stepId = typeof step.id === "string" ? step.id : "";
    if (seenSteps.has(stepId)) {
      errors.push(`steps[${idx}].id: duplicate step id '${stepId}'`);
    }

    const toolType = typeof step.type === "string" ? step.type : "";
    const toolVersion =
      typeof step.tool_version === "string" ? step.tool_version : "";
    const isForEach = toolType === "for_each";
    const isCollect = toolType === "collect";

    if (isForEach) {
      if (typeof step.for_each !== "string" || !VALUE_REF_RE.test(step.for_each.trim())) {
        errors.push(`steps[${idx}].for_each: must be a valid \${...} array reference`);
      }
      const children = Array.isArray(step.steps) ? (step.steps as Array<Record<string, unknown>>) : [];
      if (children.length === 0) {
        errors.push(`steps[${idx}].steps: for_each group must contain at least one step`);
      }
      const innerSeen = new Set<string>(seenSteps);
      const localSeen = new Set<string>();
      for (let cIdx = 0; cIdx < children.length; cIdx++) {
        const child = children[cIdx];
        if (!child || typeof child !== "object") continue;
        const cId = typeof child.id === "string" ? child.id : "";
        const cType = typeof child.type === "string" ? child.type : "";
        const cVer = typeof child.tool_version === "string" ? child.tool_version : "";
        if (localSeen.has(cId)) {
          errors.push(`steps[${idx}].steps[${cIdx}].id: duplicate child step id '${cId}'`);
        }
        if (cType === "for_each") {
          errors.push(`steps[${idx}].steps[${cIdx}].type: nested for_each groups are not supported`);
        } else if (cType === "database_writer") {
          errors.push(`steps[${idx}].steps[${cIdx}].type: Database Writer must be a top-level step`);
        } else if (!byName.has(cType)) {
          errors.push(`steps[${idx}].steps[${cIdx}].type: unknown or inactive tool '${cType}'`);
        } else if (requireToolVersion && !cVer) {
          errors.push(`steps[${idx}].steps[${cIdx}].tool_version: exact tool_version is required for '${cType}'`);
        } else if (cVer && !byExact.has(`${cType}@${cVer}`)) {
          errors.push(`steps[${idx}].steps[${cIdx}].tool_version: unregistered tool version '${cType}@${cVer}'`);
        }
        for (const { value: rawRef } of extractRefs(child.input, "input")) {
          const m = ITEM_VALUE_REF_RE.exec(rawRef.trim());
          if (!m) {
            errors.push(`steps[${idx}].steps[${cIdx}].input: invalid reference syntax '${rawRef}'`);
            continue;
          }
          const t = m[1]!;
          if (t === "item" || t === "item_index" || t.startsWith("item.")) continue;
          if (t.startsWith("inputs.")) {
            const fieldName = t.split(".", 3)[1]!.split("[", 1)[0]!;
            if (!(fieldName in inputs)) errors.push(`steps[${idx}].steps[${cIdx}].input: unknown workflow input '${fieldName}'`);
          } else {
            const refStep = t.split(".", 1)[0]!;
            if (!innerSeen.has(refStep)) errors.push(`steps[${idx}].steps[${cIdx}].input: step '${refStep}' is referenced before it is defined`);
          }
        }
        localSeen.add(cId);
        innerSeen.add(cId);
      }
      if (step.output === undefined) {
        errors.push(`steps[${idx}].output: for_each group requires an 'output' mapping or reference`);
      } else {
        for (const { value: rawRef } of extractRefs(step.output, "output")) {
          if (!ITEM_VALUE_REF_RE.test(rawRef.trim())) {
            errors.push(`steps[${idx}].output: invalid reference syntax '${rawRef}'`);
          }
        }
      }
      seenSteps.add(stepId);
      continue;
    }

    if (isCollect) {
      const ci = step.input as Record<string, unknown> | undefined;
      if (!ci || typeof ci !== "object" || Array.isArray(ci) || typeof ci.from !== "string" || !VALUE_REF_RE.test(ci.from.trim())) {
        errors.push(`steps[${idx}].input.from: collect step requires a valid \${...} array reference`);
      } else {
        const target = VALUE_REF_RE.exec(ci.from.trim())![1]!;
        if (!target.startsWith("inputs.")) {
          const refStep = target.split(".", 1)[0]!;
          if (!seenSteps.has(refStep)) {
            errors.push(`steps[${idx}].input.from: step '${refStep}' is referenced before it is defined`);
          }
        }
      }
      seenSteps.add(stepId);
      continue;
    }

    const knownVersions = byName.get(toolType);

    if (!knownVersions || knownVersions.length === 0) {
      errors.push(`steps[${idx}].type: unknown or inactive tool '${toolType}'`);
    } else if (requireToolVersion && !toolVersion) {
      errors.push(
        `steps[${idx}].tool_version: exact tool_version is required for '${toolType}'`,
      );
    } else if (toolVersion) {
      const exact = byExact.get(`${toolType}@${toolVersion}`);
      if (!exact) {
        errors.push(
          `steps[${idx}].tool_version: unregistered tool version '${toolType}@${toolVersion}'`,
        );
      } else if (exact.config_schema) {
        const validateCfg = ajvInstance.compile(exact.config_schema);
        const cfgObj = step.config ?? {};
        if (!validateCfg(cfgObj)) {
          const msgs = (validateCfg.errors ?? [])
            .map(
              (e) =>
                `${e.instancePath || "<config>"} ${e.message ?? "invalid"}`,
            )
            .join("; ");
          errors.push(`steps[${idx}].config: ${msgs}`);
        }
      }
    }

    const stepInput = step.input;
    if (
      stepInput !== undefined &&
      (typeof stepInput !== "object" ||
        stepInput === null ||
        Array.isArray(stepInput))
    ) {
      if (
        !(typeof stepInput === "string" && VALUE_REF_RE.test(stepInput.trim()))
      ) {
        errors.push(
          `steps[${idx}].input: must be an input mapping object or valid \${...} reference`,
        );
      }
    }

    const forwardInputs = new Map<string, Set<string>>();
    for (const { value: rawRef, path } of extractRefs(stepInput, "input")) {
      const m = VALUE_REF_RE.exec(rawRef.trim());
      if (!m) {
        errors.push(
          `steps[${idx}].input: invalid reference syntax '${rawRef}'`,
        );
        continue;
      }
      const target = m[1]!;
      if (target.startsWith("inputs.")) {
        const fieldName = target.split(".", 3)[1]!.split("[", 1)[0]!;
        if (!(fieldName in inputs)) {
          errors.push(
            `steps[${idx}].input: unknown workflow input '${fieldName}'`,
          );
        }
      } else {
        const refStep = target.split(".", 1)[0]!;
        if (!seenSteps.has(refStep)) {
          const paths = forwardInputs.get(refStep) ?? new Set<string>();
          paths.add(path);
          forwardInputs.set(refStep, paths);
        }
      }
    }
    for (const [source, paths] of forwardInputs) {
      errors.push(`steps[${idx}].input: step '${source}' is referenced before it is defined. Affected input paths: ${[...paths].join(", ")}`);
    }

    if (typeof step.when === "string") {
      try {
        const refs = validateWhenExpression(step.when);
        for (const r of refs) {
          if (r.kind === "inputs" && !(r.name in inputs)) {
            errors.push(
              `steps[${idx}].when: unknown workflow input '${r.name}'`,
            );
          } else if (r.kind === "step" && !seenSteps.has(r.name)) {
            errors.push(
              `steps[${idx}].when: step '${r.name}' is referenced before it is defined`,
            );
          }
        }
      } catch (err) {
        errors.push(
          `steps[${idx}].when: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (stepId) seenSteps.add(stepId);
  }

  const outputsVal = spec.outputs;
  if (
    outputsVal !== undefined &&
    (typeof outputsVal !== "object" ||
      outputsVal === null ||
      Array.isArray(outputsVal))
  ) {
    if (
      !(typeof outputsVal === "string" && VALUE_REF_RE.test(outputsVal.trim()))
    ) {
      errors.push(
        "outputs: must be an output mapping object or valid ${...} reference",
      );
    }
  }

  for (const { value: rawRef } of extractRefs(outputsVal, "outputs")) {
    const m = VALUE_REF_RE.exec(rawRef.trim());
    if (!m) {
      errors.push(`outputs: invalid reference syntax '${rawRef}'`);
      continue;
    }
    const target = m[1]!;
    if (target.startsWith("inputs.")) {
      const fieldName = target.split(".", 3)[1]!.split("[", 1)[0]!;
      if (!(fieldName in inputs)) {
        errors.push(`outputs: unknown workflow input '${fieldName}'`);
      }
    } else {
      const refStep = target.split(".", 1)[0]!;
      if (!seenSteps.has(refStep)) {
        errors.push(`outputs: unknown step '${refStep}'`);
      }
    }
  }

  return errors;
}

export function validateYamlSpec(
  yamlText: string,
  tools: ToolRegistryEntry[],
  opts: { requireToolVersion?: boolean } = {},
): SpecValidationResult {
  const spec = parseSafeYaml(yamlText);
  const structuralErrors = validateSpecStructure(spec);
  const semanticErrors =
    structuralErrors.length === 0
      ? validateSpecSemantics(spec, tools, opts)
      : [];
  const valid = structuralErrors.length === 0 && semanticErrors.length === 0;
  return {
    valid,
    spec_json: spec,
    spec_sha256: valid ? computeSpecSha256(spec) : null,
    structural_errors: structuralErrors,
    semantic_errors: semanticErrors,
  };
}
