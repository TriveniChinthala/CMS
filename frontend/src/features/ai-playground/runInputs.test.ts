import { it } from "node:test";
import assert from "node:assert/strict";
import { buildInputs, declaredInputs, inputKind, isHarvestProfile } from "./runInputs";

it("maps declared workflow input types to form kinds", () => {
  assert.equal(inputKind("DocumentRef"), "document");
  assert.equal(inputKind("list[DocumentRef]"), "documents");
  assert.equal(inputKind("SectionTaxonomy"), "taxonomy");
  assert.equal(inputKind("list[str]"), "strings");
  assert.equal(inputKind("string"), "string");
  assert.equal(inputKind("integer"), "number");
  assert.equal(inputKind("boolean"), "boolean");
  assert.equal(inputKind("object"), "json");
});

it("builds inputs from CMS references and typed values without paths", () => {
  const declared = declaredInputs({
    inputs: { file: "DocumentRef", taxonomy: "SectionTaxonomy", required_section_codes: "list[str]", n: "integer", on: "boolean" },
  });
  const inputs = buildInputs(declared, {
    file: { documents: [{ pi_document_id: 7 }] },
    taxonomy: { text: '{"taxonomy_id":"t","version":"1","entries":[]}' },
    required_section_codes: { text: "4.1, 4.2\n4.4" },
    n: { text: "3" },
    on: { checked: true },
  });
  assert.deepEqual(inputs, {
    file: { pi_document_id: 7 },
    taxonomy: { taxonomy_id: "t", version: "1", entries: [] },
    required_section_codes: ["4.1", "4.2", "4.4"],
    n: 3,
    on: true,
  });
  assert.throws(() => buildInputs({ file: "DocumentRef" }, {}), /Choose a CMS document/);
  assert.throws(() => buildInputs({ x: "object" }, { x: { text: "{" } }), /valid JSON/);
});

it("recognizes Harvest workflows, whose inputs the server binds", () => {
  assert.equal(isHarvestProfile({ documents: "array", context: "object" }), true);
  assert.equal(isHarvestProfile({ documents: "array" }), false);
  assert.equal(isHarvestProfile({ file: "DocumentRef" }), false);
});
