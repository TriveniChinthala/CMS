// CMS-176 — pure-logic tests for the annotation geometry validator, covering
// the new line/anchor/permalink/document_link types added on top of the
// existing comment/sticky/highlight/underline/strikethrough/drawing/stamp
// system. No database needed: validateGeometry is a pure function.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateGeometry, ANNOTATION_TYPES } from "../src/routes/assets.js";

describe("annotation geometry validation (CMS-176)", () => {
  it("includes the 4 new types alongside the original 7", () => {
    for (const t of ["comment", "sticky", "highlight", "underline", "strikethrough", "drawing", "stamp", "line", "anchor", "permalink", "document_link"]) {
      assert.ok(ANNOTATION_TYPES.includes(t as (typeof ANNOTATION_TYPES)[number]), `expected ${t} in ANNOTATION_TYPES`);
    }
  });

  it("anchor and permalink are point types: no geometry required, x/y drive placement directly", () => {
    const a = validateGeometry("anchor", undefined);
    assert.ok(!("error" in a));
    assert.equal(a.json, null);
    assert.equal(a.anchor, null);

    const p = validateGeometry("permalink", null);
    assert.ok(!("error" in p));
    assert.equal(p.json, null);
    assert.equal(p.anchor, null);
  });

  it("line requires all 4 unit coordinates and derives its anchor as the midpoint", () => {
    const bad = validateGeometry("line", { x1: 0.1, y1: 0.2, x2: 1.5, y2: 0.4 });
    assert.ok("error" in bad, "x2 > 1 must be rejected");

    const missing = validateGeometry("line", { x1: 0.1, y1: 0.2 });
    assert.ok("error" in missing, "missing x2/y2 must be rejected");

    const ok = validateGeometry("line", { x1: 0.2, y1: 0.2, x2: 0.6, y2: 0.8 });
    assert.ok(!("error" in ok));
    assert.deepEqual(JSON.parse(ok.json!), { x1: 0.2, y1: 0.2, x2: 0.6, y2: 0.8 });
    assert.deepEqual(ok.anchor, { x: 0.4, y: 0.5 });
  });

  it("document_link requires a positive-integer target_document_id and carries no anchor (placement is client x/y, like stamp)", () => {
    const missing = validateGeometry("document_link", undefined);
    assert.ok("error" in missing);

    const notInt = validateGeometry("document_link", { target_document_id: 1.5 });
    assert.ok("error" in notInt);

    const zero = validateGeometry("document_link", { target_document_id: 0 });
    assert.ok("error" in zero);

    const negative = validateGeometry("document_link", { target_document_id: -3 });
    assert.ok("error" in negative);

    const ok = validateGeometry("document_link", { target_document_id: 42 });
    assert.ok(!("error" in ok));
    assert.equal(ok.json, JSON.stringify({ target_document_id: 42 }));
    assert.equal(ok.anchor, null);
  });

  it("existing rect/drawing/stamp types are unaffected by the POINT_TYPES refactor", () => {
    const rect = validateGeometry("highlight", { x: 0.1, y: 0.1, w: 0.2, h: 0.1 });
    assert.ok(!("error" in rect));
    assert.deepEqual(rect.anchor, { x: 0.1, y: 0.1 });

    const draw = validateGeometry("drawing", { points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    assert.ok(!("error" in draw));

    const stamp = validateGeometry("stamp", { label: "Approved" });
    assert.ok(!("error" in stamp));
    assert.equal(stamp.anchor, null);

    const comment = validateGeometry("comment", undefined);
    assert.ok(!("error" in comment));
    assert.equal(comment.json, null);
  });
});
