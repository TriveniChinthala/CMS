import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { designInstanceToContent, renderDesignInstanceToPdf, designInstanceToHtml } from "../src/services/designRender.js";

// ---------------------------------------------------------------------------
// Section D — design_instance -> PDF/HTML translation. page_width_mm/height
// are millimeters for print templates, pixels for screen-based ones (see
// designRender.ts's header comment for the <=500 heuristic); these tests
// cover both branches.
// ---------------------------------------------------------------------------

describe("designInstanceToContent", () => {
  it("translates textbox and rect objects, skipping unsupported types", () => {
    const content = designInstanceToContent([
      { type: "textbox", left: 10, top: 20, text: "Hello", fontSize: 24, fill: "#111827" },
      { type: "rect", left: 0, top: 0, width: 100, height: 50, fill: "#e5e7eb" },
      { type: "image", left: 0, top: 0 },
    ]);
    assert.equal(content.length, 2);
  });

  it("drops empty-text textboxes", () => {
    const content = designInstanceToContent([{ type: "textbox", left: 0, top: 0, text: "" }]);
    assert.equal(content.length, 0);
  });
});

describe("renderDesignInstanceToPdf", () => {
  it("renders a print-sized (mm) template to a valid PDF", async () => {
    const bytes = await renderDesignInstanceToPdf(
      { page_width_mm: 210, page_height_mm: 297 },
      [{ type: "textbox", left: 15, top: 15, text: "A4 print test", fontSize: 18 }],
    );
    assert.ok(bytes.length > 0);
    assert.equal(Buffer.from(bytes.slice(0, 4)).toString("ascii"), "%PDF");
  });

  it("renders a screen-sized (pixel) template to a valid PDF", async () => {
    const bytes = await renderDesignInstanceToPdf(
      { page_width_mm: 1024, page_height_mm: 768 },
      [{ type: "textbox", left: 50, top: 50, text: "CLM slide test", fontSize: 24 }],
    );
    assert.ok(bytes.length > 0);
    assert.equal(Buffer.from(bytes.slice(0, 4)).toString("ascii"), "%PDF");
  });
});

describe("designInstanceToHtml", () => {
  it("produces a table-based layout with inline styles and escaped text", () => {
    const html = designInstanceToHtml(
      [{ type: "textbox", left: 0, top: 0, text: "<script>alert(1)</script>", fontSize: 16 }],
      600,
    );
    assert.match(html, /<table/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
  });
});
