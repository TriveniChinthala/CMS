import assert from "node:assert/strict";
import { test } from "node:test";
import type { DesignerSpec, DesignerTool } from "./designerModel";
import {
  describeType,
  featureOutputs,
  referenceOptions,
  referencesIn,
  referenceSource,
  suggestConnections,
  toolInputFields,
} from "./designerSchema";

const ref = (path: string) => "$" + "{" + path + "}";
const base = {
  description: "",
  is_active: true,
  uses_llm: false,
  timeout_seconds: 30,
  metadata_sha256: "x",
  config_schema: null,
};
const pdf: DesignerTool = {
  ...base,
  name: "pdf_extract",
  version: "2.0.0",
  input_schema: {
    properties: {
      document: { anyOf: [{ $ref: "#/$defs/DocumentRef" }, { type: "null" }] },
      document_id: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
    $defs: {
      DocumentRef: {
        type: "object",
        properties: { document_id: { type: "string" }, sha256: { type: "string" } },
      },
    },
  },
  output_schema: {
    title: "PdfExtractOutput",
    properties: {
      document: { $ref: "#/$defs/NormalizedDocument" },
      layout: { type: "object" },
      truncated: { type: "boolean" },
      total_pages: { type: "integer" },
    },
    $defs: {
      NormalizedDocument: { type: "object", properties: { page_count: { type: "integer" } } },
    },
  },
};
const sections: DesignerTool = {
  ...base,
  name: "pi_section_extract",
  version: "2.0.0",
  input_schema: {
    required: ["document"],
    properties: {
      document: { anyOf: [{ $ref: "#/$defs/NormalizedDocument" }, { $ref: "#/$defs/ExtractedDocument" }] },
      layout: { type: "object" },
      taxonomy: { anyOf: [{ $ref: "#/$defs/SectionTaxonomy" }, { type: "null" }] },
    },
    $defs: { NormalizedDocument: { type: "object" }, ExtractedDocument: { type: "object" }, SectionTaxonomy: { type: "object" } },
  },
  output_schema: { properties: { sections: { type: "array", items: { type: "object" } } } },
};
const spec: DesignerSpec = {
  agent: "a",
  schema_version: 1,
  version: 1,
  trigger: { type: "manual", feature: "pi_extraction" },
  inputs: { file: "DocumentRef", taxonomy: "SectionTaxonomy", required_section_codes: "list[str]" },
  steps: [{ id: "extract", type: "pdf_extract", tool_version: "2.0.0", input: { document: ref("inputs.file") } }],
  outputs: {},
};

test("suggests connections by declared type and by output field name", () => {
  const tools = [pdf, sections];
  assert.deepEqual(suggestConnections({ ...spec, steps: [] }, 0, pdf, tools), {
    document: ref("inputs.file"),
  });
  assert.deepEqual(suggestConnections(spec, 1, sections, tools), {
    document: ref("extract.output.document"),
    layout: ref("extract.output.layout"),
    taxonomy: ref("inputs.taxonomy"),
  });
});

test("lists inputs, nested input fields and earlier step outputs only", () => {
  const options = referenceOptions(spec, 1, [pdf, sections]).map((o) => o.value);
  assert(options.includes(ref("inputs.file.sha256")));
  assert(options.includes(ref("extract.output")));
  assert(options.includes(ref("extract.output.document.page_count")));
  assert.equal(referenceOptions(spec, 0, [pdf]).some((o) => o.value.includes("extract")), false);
});

test("describes types and required inputs readably", () => {
  const fields = toolInputFields(sections);
  assert.equal(fields[0]!.name, "document");
  assert.equal(fields[0]!.required, true);
  assert.equal(fields[0]!.typeText, "NormalizedDocument or ExtractedDocument");
  assert.equal(describeType({ type: "array", items: { type: "string" } }, {}), "list of string");
});

test("builds the PI Documents result layout from the steps present", () => {
  const withSections = {
    ...spec,
    steps: [...spec.steps, { id: "sections", type: "pi_section_extract", tool_version: "2.0.0", input: {} }],
  };
  const out = featureOutputs("pi_extraction", withSections) as Record<string, unknown>;
  assert.equal(out.sections, ref("sections.output.sections"));
  assert.equal(out.overall_eligibility, "pending");
  assert.deepEqual(out.review_policy, {
    taxonomy: ref("inputs.taxonomy"),
    required_section_codes: ref("inputs.required_section_codes"),
  });
  assert.equal(featureOutputs("pi_extraction", spec), null);
});

test("standard PI mappings are filled without replacing custom results", async () => {
  const { addStep } = await import("./designerModel");
  const tools = [pdf, sections];
  const draft = addStep(spec, sections, tools);
  assert.equal((draft.outputs as Record<string, unknown>).sections, ref("pi_section_extract.output.sections"));
  const outputs = { custom: ref("extract.output.document") };
  assert.deepEqual(addStep({ ...spec, outputs }, sections, tools).outputs, outputs);
});

test("effective model selection prefers the latest tenant revision over the global revision", async () => {
  const { effectiveModels } = await import("./effectiveModels");
  const tenant = { alias: "default-large", tenant_id: 42, version: 2 };
  assert.deepEqual(effectiveModels([
    { alias: "default-large", tenant_id: null, version: 12 },
    tenant,
    { alias: "default-large", tenant_id: 42, version: 1 },
  ]), [tenant]);
});

test("finds references and their source nodes", () => {
  const found = referencesIn({ a: ref("extract.output.document"), b: [ref("inputs.file.sha256")], c: 1 });
  assert.deepEqual(found.map((f) => [f.path, referenceSource(f.ref)]), [
    ["a", "extract"],
    ["b[0]", "inputs.file"],
  ]);
});

test("removeAtPath removes one connection and keeps the mapping shape", async () => {
  const { removeAtPath, pathSegments } = await import("./designerSchema");
  assert.deepEqual(pathSegments("a.b[1].c"), ["a", "b", 1, "c"]);
  assert.deepEqual(removeAtPath({ a: "${x.output}", b: 1 }, "a"), { b: 1 });
  assert.deepEqual(removeAtPath({ s: { d: "${x.output}", r: 2 } }, "s.d"), { s: { r: 2 } });
  assert.deepEqual(removeAtPath({ l: ["${a.output}", "${b.output}"] }, "l[0]"), { l: ["${b.output}"] });
  assert.equal(removeAtPath("${x.output}", ""), undefined);
});

test("referenceCompatible rejects mismatched named schema types and accepts dynamic untyped lists", async () => {
  const { referenceCompatible } = await import("./designerSchema");
  const base = { label: "x", group: "g", value: "${x}", whole: false, source: "x" };
  assert.equal(
    referenceCompatible({ ...base, kinds: new Set(["object"]), typeText: "PdfExtractOutput" }, new Set(["object"]), "OutputFormatterOutput"),
    false,
  );
  assert.equal(
    referenceCompatible({ ...base, kinds: new Set(["array"]), typeText: "list of TaxonomyEntry" }, new Set(["array"]), "list of HarvestSource"),
    false,
  );
  assert.equal(
    referenceCompatible({ ...base, kinds: new Set(["object"]), typeText: "NormalizedDocument" }, new Set(["object"]), "NormalizedDocument or ExtractedDocument"),
    true,
  );
  assert.equal(
    referenceCompatible({ ...base, kinds: new Set(["array"]), typeText: "list of any" }, new Set(["array"]), "list of EvaluatedClaimEvidence"),
    true,
  );
});
