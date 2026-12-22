import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeViewConfig } from "../src/routes/me.js";

// ---------------------------------------------------------------------------
// normalizeViewConfig — server-side allowlist validation for saved
// Documents-list view configs (user-defined views feature).
// ---------------------------------------------------------------------------

function parse(result: string | null) {
  assert.ok(result !== null);
  return JSON.parse(result) as { columns: string[]; widths: Record<string, number>; sort: { key: string; dir: string } | null };
}

describe("normalizeViewConfig", () => {
  it("accepts a valid config and normalizes it", () => {
    const out = parse(normalizeViewConfig({
      columns: ["document_number", "brand_name", "created_at"],
      widths: { brand_name: 180.6 },
      sort: { key: "brand_name", dir: "asc" },
    }));
    assert.deepEqual(out.columns, ["document_number", "brand_name", "created_at"]);
    assert.equal(out.widths.brand_name, 181);
    assert.deepEqual(out.sort, { key: "brand_name", dir: "asc" });
  });

  it("accepts title (document_name list column) and custom field:* columns", () => {
    // Custom columns use "field:<slug>" (colon), matching CUSTOM_COLUMN_RE in
    // me.ts and the same convention used elsewhere (e.g. APV metadata's
    // "field:audience") — not "field_<slug>" (underscore).
    const out = parse(normalizeViewConfig({
      columns: ["document_number", "title", "field:indication"],
      widths: { title: 220, "field:indication": 140 },
      sort: { key: "title", dir: "asc" },
    }));
    assert.deepEqual(out.columns, ["document_number", "title", "field:indication"]);
    assert.equal(out.widths.title, 220);
    assert.deepEqual(out.sort, { key: "title", dir: "asc" });
  });

  it("rejects unknown column keys", () => {
    assert.equal(normalizeViewConfig({ columns: ["document_number", "hax_col"] }), null);
    assert.equal(normalizeViewConfig({ columns: ["field_"] }), null);
  });

  it("rejects duplicate columns and empty columns", () => {
    assert.equal(normalizeViewConfig({ columns: ["brand_name", "brand_name"] }), null);
    assert.equal(normalizeViewConfig({ columns: [] }), null);
  });

  it("rejects width keys not in the column registry", () => {
    assert.equal(normalizeViewConfig({ columns: ["brand_name"], widths: { nope: 100 } }), null);
  });

  it("clamps widths to 40–1200", () => {
    const out = parse(normalizeViewConfig({
      columns: ["brand_name", "created_at"],
      widths: { brand_name: 5, created_at: 99999 },
    }));
    assert.equal(out.widths.brand_name, 40);
    assert.equal(out.widths.created_at, 1200);
  });

  it("rejects non-finite widths", () => {
    assert.equal(normalizeViewConfig({ columns: ["brand_name"], widths: { brand_name: "abc" } }), null);
  });

  it("accepts sort on division_name and sla", () => {
    const division = parse(normalizeViewConfig({
      columns: ["division_name"],
      sort: { key: "division_name", dir: "asc" },
    }));
    assert.deepEqual(division.sort, { key: "division_name", dir: "asc" });
    const sla = parse(normalizeViewConfig({
      columns: ["sla"],
      sort: { key: "sla", dir: "desc" },
    }));
    assert.deepEqual(sla.sort, { key: "sla", dir: "desc" });
  });

  it("rejects sort on non-sortable or unknown keys", () => {
    assert.equal(normalizeViewConfig({ columns: ["metadata"], sort: { key: "metadata", dir: "asc" } }), null);
    assert.equal(normalizeViewConfig({ columns: ["brand_name"], sort: { key: "hax", dir: "asc" } }), null);
    assert.equal(normalizeViewConfig({ columns: ["brand_name"], sort: { key: "brand_name", dir: "sideways" } }), null);
    assert.equal(normalizeViewConfig({
      columns: ["field_indication"],
      sort: { key: "field_indication", dir: "asc" },
    }), null);
  });

  it("allows null sort and missing widths", () => {
    const out = parse(normalizeViewConfig({ columns: ["document_number"] }));
    assert.deepEqual(out.widths, {});
    assert.equal(out.sort, null);
  });

  it("rejects non-object configs", () => {
    assert.equal(normalizeViewConfig(null), null);
    assert.equal(normalizeViewConfig([]), null);
    assert.equal(normalizeViewConfig("x"), null);
  });
});
