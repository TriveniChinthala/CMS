import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { watermarkAsset, type WatermarkContext } from "../src/services/watermark.js";

// ---------------------------------------------------------------------------
// Upload → watermark smoke test.
// Builds a real (tiny) PDF and PNG on disk, runs them through the same
// watermarkAsset() entry point the transition engine calls when a document
// enters an applies_watermark stage, and asserts the stamped output is a
// valid file of the right type that actually differs from the source.
// ---------------------------------------------------------------------------

let workDir: string;

const ctx: WatermarkContext = {
  approvalCode: "HET-GLY-0042",
  issuedAt: "2026-07-22T00:00:00.000Z",
  expiryDate: "2027-07-22",
  tenantDisplayName: "Hetero",
  tenantSlug: "hetero",
  tenantLogoAbsPath: null,
  tenantLogoExt: null,
};

before(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pv-wm-"));

  // Minimal 2-page PDF
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  pdf.addPage([612, 792]);
  fs.writeFileSync(path.join(workDir, "src.pdf"), await pdf.save());

  // Small solid PNG
  const png = await sharp({
    create: { width: 400, height: 300, channels: 3, background: { r: 240, g: 240, b: 240 } },
  })
    .png()
    .toBuffer();
  fs.writeFileSync(path.join(workDir, "src.png"), png);
});

after(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe("watermarkAsset — PDF", () => {
  it("stamps a PDF: output is a valid PDF, same page count, different bytes, contains approval code", async () => {
    const src = path.join(workDir, "src.pdf");
    const dst = path.join(workDir, "out.pdf");
    const res = await watermarkAsset({ srcPath: src, dstPath: dst, ext: "pdf", ctx });
    assert.equal(res.outputMime, "application/pdf");
    assert.ok(fs.existsSync(dst), "watermarked PDF not written");

    const outBytes = fs.readFileSync(dst);
    const srcBytes = fs.readFileSync(src);
    assert.notEqual(Buffer.compare(outBytes, srcBytes), 0, "output identical to source");

    const stamped = await PDFDocument.load(outBytes);
    assert.equal(stamped.getPageCount(), 2, "page count changed");
    // Content streams are deflate-compressed and pdf-lib hex-encodes drawn
    // text (e.g. <4845...> Tj), so inflate each stream and search for the
    // hex encoding of the approval code.
    const zlib = await import("node:zlib");
    const codeHex = Buffer.from(ctx.approvalCode, "latin1").toString("hex").toUpperCase();
    const raw = outBytes.toString("latin1");
    let found = false;
    let idx = 0;
    while (!found) {
      const s = raw.indexOf("stream", idx);
      if (s === -1) break;
      if (raw.slice(Math.max(0, s - 3), s) === "end") {
        idx = s + 6;
        continue;
      }
      const start = raw.indexOf("\n", s) + 1;
      const end = raw.indexOf("endstream", start);
      if (end === -1) break;
      let chunk = outBytes.subarray(start, end);
      while (chunk.length && (chunk[chunk.length - 1] === 10 || chunk[chunk.length - 1] === 13)) {
        chunk = chunk.subarray(0, chunk.length - 1);
      }
      try {
        const text = zlib.inflateSync(chunk).toString("latin1");
        if (text.toUpperCase().includes(codeHex) || text.includes(ctx.approvalCode)) found = true;
      } catch {
        const text = chunk.toString("latin1");
        if (text.toUpperCase().includes(codeHex) || text.includes(ctx.approvalCode)) found = true;
      }
      idx = end + 1;
    }
    assert.ok(found, "approval code not found in any stamped PDF content stream");
  });

  it("throws on a missing source file (fail-closed, caller logs)", async () => {
    await assert.rejects(
      watermarkAsset({
        srcPath: path.join(workDir, "nope.pdf"),
        dstPath: path.join(workDir, "nope-out.pdf"),
        ext: "pdf",
        ctx,
      }),
    );
  });
});

describe("watermarkAsset — image", () => {
  it("stamps a PNG: output is a valid image with same dimensions, different bytes", async () => {
    const src = path.join(workDir, "src.png");
    const dst = path.join(workDir, "out.png");
    const res = await watermarkAsset({ srcPath: src, dstPath: dst, ext: "png", ctx });
    assert.ok(res.outputMime.startsWith("image/"), `unexpected mime ${res.outputMime}`);
    assert.ok(fs.existsSync(dst), "watermarked image not written");

    const meta = await sharp(dst).metadata();
    assert.equal(meta.width, 400);
    assert.equal(meta.height, 300);
    assert.notEqual(
      Buffer.compare(fs.readFileSync(dst), fs.readFileSync(src)),
      0,
      "output identical to source",
    );
  });
});
