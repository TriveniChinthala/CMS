/**
 * Picklists in the request to Salesforce. The options travel in the request itself (`fields`) as well as in the
 * template file, and a picklist can be set to show the option's label in the email: it is then sent with each
 * option's value set to its label, so a receiver that prints the chosen value prints the label.
 * A template without that setting keeps the exact bytes (and hash) it always had.
 */
import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildCrmPayload,
  buildCrmTemplateFile,
  fieldSampleValues,
  fieldsForWire,
  validateTemplateFields,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";

const OPTIONS = [
  { value: "ACAROID", label: "Acaroid" },
  { value: "ALLERGOVIT", label: "Allergovit" },
  { value: "NOVO-HELISEN", label: "Novo-Helisen" },
];
const picklist = (extra: Record<string, unknown> = {}) => ({ key: "product", type: "picklist", label: "Product", required: true, defaultValue: "", options: OPTIONS, ...extra });

/** Only what buildCrmTemplateFile and buildCrmPayload read. */
function lifecycle(fields: unknown[] | null): CrmEmailTemplateLifecycle {
  return {
    cms_document_id: "Allergo_E-2026-0023", template_name: "Picklist test", content_type: "promotional", brand: "ACAROID",
    language: "English", product_sku_code: "ACA-50-10T", valid_until: "2026-11-21", mlr_reference: "NMD-1", version: 1,
    subject_snapshot: "Following up, {{HCP Name}}", headline_snapshot: "", preheader_snapshot: "",
    body_html_snapshot: "<p>Please let me know.</p><p>Product: {{product}}</p>",
    fields_json: fields ? JSON.stringify(fields) : null, allowed_content_ids: null, source_document_id: null, theme_id: null, footer_text: null,
  } as unknown as CrmEmailTemplateLifecycle;
}

describe("picklist: show the value or the label in the email", () => {
  it("keeps a field without the setting exactly as it was, and stores only 'label'", () => {
    const [plain] = validateTemplateFields([picklist()]);
    assert.equal("emit" in plain!, false);
    const [value] = validateTemplateFields([picklist({ emit: "value" })]);
    assert.equal("emit" in value!, false, "'value' is the default and is not stored");
    const [label] = validateTemplateFields([picklist({ emit: "label" })]);
    assert.equal((label as { emit?: string }).emit, "label");
  });

  it("refuses an unknown setting, and two options with one label when the labels are shown", () => {
    assert.throws(() => validateTemplateFields([picklist({ emit: "both" })]), /"value" or "label"/);
    const clash = [{ value: "A", label: "Same" }, { value: "B", label: "Same" }];
    assert.throws(() => validateTemplateFields([picklist({ options: clash, emit: "label" })]), /same label/);
    assert.doesNotThrow(() => validateTemplateFields([picklist({ options: clash })]), "values are what shows by default, so equal labels are fine");
  });

  it("sends a field that shows values as it is, and one that shows labels with each value set to its label", () => {
    const fields = validateTemplateFields([picklist(), picklist({ key: "other", emit: "label", defaultValue: "ALLERGOVIT" })]);
    const wire = fieldsForWire(fields);
    assert.deepEqual(wire[0], fields[0], "unchanged");
    assert.deepEqual(wire[1]!.type === "picklist" && wire[1]!.options, [{ value: "Acaroid", label: "Acaroid" }, { value: "Allergovit", label: "Allergovit" }, { value: "Novo-Helisen", label: "Novo-Helisen" }]);
    assert.equal(wire[1]!.defaultValue, "Allergovit", "the default follows its option");
    assert.equal((wire[1] as { emit?: string }).emit, "label", "the setting is still sent, for a receiver that wants it");
  });

  it("previews the option the author picked, falling back to the default and then the first", () => {
    const fields = validateTemplateFields([picklist({ defaultValue: "ALLERGOVIT" })]);
    assert.equal(fieldSampleValues(fields).product, "ALLERGOVIT", "no pick: the default");
    assert.equal(fieldSampleValues(fields, { product: "NOVO-HELISEN" }).product, "NOVO-HELISEN", "the picked option");
    assert.equal(fieldSampleValues(fields, { product: "NOT-AN-OPTION" }).product, "ALLERGOVIT", "a pick that is not an option is ignored");
    assert.equal(fieldSampleValues(validateTemplateFields([picklist()]), { other: "X" }).product, "ACAROID", "no pick and no default: the first");
    const labels = validateTemplateFields([picklist({ emit: "label" })]);
    assert.equal(fieldSampleValues(labels, { product: "NOVO-HELISEN" }).product, "Novo-Helisen", "a picklist that shows labels shows the picked option's label");
  });

  it("previews what the email shows", () => {
    const [v, l] = [validateTemplateFields([picklist()]), validateTemplateFields([picklist({ emit: "label" })])];
    assert.equal(fieldSampleValues(v).product, "ACAROID");
    assert.equal(fieldSampleValues(l).product, "Acaroid");
  });
});

describe("picklist: in the request to Salesforce", () => {
  it("carries the fields with their options next to bodyText, the same as the template file lists them", () => {
    const lc = lifecycle([picklist()]);
    const file = buildCrmTemplateFile(lc);
    const payload = buildCrmPayload(lc, file);
    const inFile = (JSON.parse(file.json) as { fields: unknown[] }).fields;
    assert.deepEqual(payload.fields, inFile);
    assert.deepEqual((payload.fields as Array<{ options: unknown }>)[0]!.options, OPTIONS);
    assert.ok(String(payload.bodyText).includes("{{product}}"), "the token still sits in the text");
  });

  it("sends no fields property for a template without rep fields, and leaves its bytes alone", () => {
    const lc = lifecycle(null);
    const file = buildCrmTemplateFile(lc);
    assert.equal("fields" in buildCrmPayload(lc, file), false);
    assert.equal(JSON.parse(file.json).schemaVersion, 1);
  });

  it("a picklist that shows labels goes out with the labels as its values, in the file and in the request", () => {
    const lc = lifecycle([picklist({ emit: "label" })]);
    const file = buildCrmTemplateFile(lc);
    const payload = buildCrmPayload(lc, file);
    const sent = payload.fields as Array<{ options: Array<{ value: string }>; emit?: string }>;
    assert.deepEqual(sent[0]!.options.map((o) => o.value), ["Acaroid", "Allergovit", "Novo-Helisen"]);
    assert.equal(sent[0]!.emit, "label");
    assert.deepEqual((JSON.parse(file.json) as { fields: unknown[] }).fields, sent);
  });

  it("changing the setting is a new version of the file (a new hash)", () => {
    const value = buildCrmTemplateFile(lifecycle([picklist()])).hash;
    const label = buildCrmTemplateFile(lifecycle([picklist({ emit: "label" })])).hash;
    assert.notEqual(value, label);
  });
});
