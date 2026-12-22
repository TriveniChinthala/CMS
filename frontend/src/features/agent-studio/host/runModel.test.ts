import assert from "node:assert/strict";
import test from "node:test";
import { emptySpec, type DesignerSpec } from "../designer/designerModel";
import { piReviewInputs, runProfile } from "./runModel";

const pdf: DesignerSpec = {
  ...emptySpec,
  agent: "pdf-reader",
  trigger: { type: "manual", feature: "pdf_reader_smoke" },
  inputs: { file: "DocumentRef" },
  steps: [{ id: "extract", type: "pdf_extract", tool_version: "2.0.0" }],
};
const sections = {
  id: "sections",
  type: "pi_section_extract",
  tool_version: "2.0.0",
};
const taxonomy = JSON.stringify({
  taxonomy_id: "fixture",
  version: "1",
  entries: [
    { code: "4.1", title: "Indications" },
    { code: "4.4", title: "Warnings" },
  ],
});

test("run form recognizes only the supported deterministic pins and input shapes", () => {
  assert.equal(runProfile(pdf), "pdf");
  assert.equal(
    runProfile({ ...pdf, steps: [{ ...pdf.steps[0], tool_version: "3.0.0" }] }),
    undefined,
  );
  assert.equal(
    runProfile({ ...pdf, inputs: { file: "list[DocumentRef]" } }),
    undefined,
  );
  assert.equal(
    runProfile({ ...pdf, steps: [sections, ...pdf.steps] }),
    undefined,
  );
  assert.equal(
    runProfile({
      ...pdf,
      inputs: {
        file: "DocumentRef",
        taxonomy: "SectionTaxonomy",
        required_section_codes: "list[str]",
      },
      steps: [...pdf.steps, sections],
    }),
    "pi",
  );
});

test("PI review inputs preserve the approved taxonomy and verify selected codes", () => {
  assert.deepEqual(piReviewInputs(taxonomy, "4.4,\n4.1"), {
    taxonomy: JSON.parse(taxonomy),
    required_section_codes: ["4.4", "4.1"],
  });
  assert.throws(
    () => piReviewInputs("invalid JSON", ""),
    /approved PI taxonomy/,
  );
  assert.throws(
    () => piReviewInputs(taxonomy, "4.1,4.1"),
    /unique and present/,
  );
  assert.throws(() => piReviewInputs(taxonomy, "5"), /unique and present/);
});
