import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stashDroppedFiles, takeDroppedFiles } from "../../frontend/src/lib/pendingUploads.js";
import { ALLOWED_EXTENSIONS, fileProblem } from "../../frontend/src/lib/uploadValidation.js";

// CMS-248 multi-file drag & drop. The overlay itself is browser behaviour
// (verified by hand); these pin the pieces it relies on.

const MB = 1024 * 1024;
const file = (name: string, type: string) => ({ name, type, size: MB });

describe("dropped files are handed to the upload page once", () => {
  it("passes the dropped files across the navigation, then forgets them", () => {
    const dropped = [new File(["a"], "a.pdf"), new File(["b"], "b.png")];
    stashDroppedFiles(dropped);
    assert.deepEqual(takeDroppedFiles().map((f) => f.name), ["a.pdf", "b.png"]);
    assert.deepEqual(takeDroppedFiles(), [], "a later visit to the upload page starts empty");
  });
});

describe("every type the ticket lists is accepted", () => {
  // PDF, DOCX, PPTX, XLSX, images (JPG/PNG/SVG), video (MP4), ZIP — with the
  // MIME type a browser reports for each.
  const supported: Array<[string, string]> = [
    ["brief.pdf", "application/pdf"],
    ["copy.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["data.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["photo.jpg", "image/jpeg"],
    ["banner.png", "image/png"],
    ["logo.svg", "image/svg+xml"],
    ["spot.mp4", "video/mp4"],
    ["pack.zip", "application/zip"],
  ];
  for (const [name, type] of supported) {
    it(`accepts ${name}`, () => {
      assert.ok(ALLOWED_EXTENSIONS.has(name.split(".").pop()!));
      assert.equal(fileProblem(file(name, type), 500 * MB, 500), null);
    });
  }

  it("still rejects an SVG whose reported type is not SVG", () => {
    assert.match(fileProblem(file("logo.svg", "text/html"), 500 * MB, 500)!, /does not match/);
  });
});
