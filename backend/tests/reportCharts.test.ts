import { describe, it } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { renderBarChartPng, renderDonutChartPng } from "../src/services/reportCharts.js";

function isPng(buf: Buffer): boolean {
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return buf.subarray(0, 8).equals(sig);
}

describe("reportCharts", () => {
  it("renderBarChartPng produces a valid PNG buffer at the expected dimensions", async () => {
    const buf = await renderBarChartPng(["Mon", "Tue", "Wed"], [3, 7, 2], "Logins");
    assert.ok(isPng(buf));
    const meta = await sharp(buf).metadata();
    assert.equal(meta.width, 520);
    assert.equal(meta.height, 260);
  });

  it("renderBarChartPng produces a valid PNG buffer for empty data", async () => {
    const buf = await renderBarChartPng([], [], "Logins");
    assert.ok(isPng(buf));
  });

  it("renderDonutChartPng produces a valid PNG buffer", async () => {
    const buf = await renderDonutChartPng(["bug", "feature"], [4, 1]);
    assert.ok(isPng(buf));
  });
});
