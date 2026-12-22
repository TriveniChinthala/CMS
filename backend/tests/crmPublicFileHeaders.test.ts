import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ensurePublicHeaders, pageDisplayName, publicFileHeaders } from "../src/services/crmPagePreparation.js";
import type { ObjectHeaders, StorageDriver } from "../src/services/storageConfig.js";

// A distributed page opened from its public S3 address was labelled application/octet-stream with no disposition:
// mail apps and browsers downloaded it (or did nothing), and every attachment saved as page-0001.pdf.
describe("headers of a publicly served distributed file", () => {
  it("tells browsers the real type, to open it inline, under the document's own name", () => {
    const h = publicFileHeaders("page.pdf", "ACAROID attachement")!;
    assert.equal(h.contentType, "application/pdf");
    assert.equal(h.contentDisposition, `inline; filename="ACAROID attachement.pdf"; filename*=UTF-8''ACAROID%20attachement.pdf`);
    assert.equal(publicFileHeaders("x.MP4", "IMG_0658")!.contentType, "video/mp4");
    assert.equal(publicFileHeaders("x.mov", "Clip")!.contentType, "video/quicktime");
    assert.equal(publicFileHeaders("x.png", "Chart")!.contentType, "image/png");
  });

  it("never lets a title break the header, and keeps a non-ASCII name readable", () => {
    const h = publicFileHeaders("page.pdf", 'Dosing "guide"/v2\\final:*?\n<b>')!;
    assert.ok(!/[\n"]/.test(h.contentDisposition!.replace(/^inline; filename="|"; filename\*=.*$/g, "")), h.contentDisposition);
    assert.match(h.contentDisposition!, /^inline; filename="[\x20-\x7e]+"; filename\*=UTF-8''[A-Za-z0-9%._~!*'()-]+$/);
    const jp = publicFileHeaders("page.pdf", "Wirksamkeit ä ö ü")!;
    assert.match(jp.contentDisposition!, /filename="Wirksamkeit _ _ _\.pdf"/);
    assert.match(jp.contentDisposition!, /filename\*=UTF-8''Wirksamkeit%20%C3%A4%20%C3%B6%20%C3%BC\.pdf/);
    assert.equal(publicFileHeaders("page.pdf", "   ")!.contentDisposition!.startsWith('inline; filename="document.pdf"'), true);
    assert.ok(publicFileHeaders("page.pdf", "x".repeat(500))!.contentDisposition!.length < 400, "a long title is cut");
  });

  it("opens nothing inline that has no business opening: no header for other types", () => {
    assert.equal(publicFileHeaders("x.html", "Page"), null);
    assert.equal(publicFileHeaders("x.exe", "Tool"), null);
    assert.equal(publicFileHeaders("noextension", "Thing"), null);
  });

  it("names the pages: the title alone for one page, the page number when there are several", () => {
    assert.equal(pageDisplayName("Card", 1, 1), "Card");
    assert.equal(pageDisplayName("Deck", 2, 5), "Deck - Page 2");
    assert.notEqual(publicFileHeaders("page.pdf", "Card")!.contentDisposition, publicFileHeaders("page.pdf", "Other card")!.contentDisposition, "two attachments never share a file name");
  });

  it("refreshes a stored file that has the wrong headers, once, and leaves a right one alone", async () => {
    const stored = new Map<string, ObjectHeaders>([
      ["old.pdf", { contentType: "application/octet-stream" }],
      ["new.pdf", publicFileHeaders("page.pdf", "Card")!],
    ]);
    const calls: string[] = [];
    const driver = {
      provider: "s3",
      getObjectHeaders: async (p: string) => stored.get(p) ?? null,
      setObjectHeaders: async (p: string, h: ObjectHeaders) => void (calls.push(p), stored.set(p, h)),
    } as unknown as StorageDriver;
    const want = publicFileHeaders("page.pdf", "Card");
    assert.equal(await ensurePublicHeaders(driver, "old.pdf", want), true);
    assert.equal(stored.get("old.pdf")!.contentType, "application/pdf");
    assert.equal(await ensurePublicHeaders(driver, "old.pdf", want), false, "already right: nothing to do");
    assert.equal(await ensurePublicHeaders(driver, "new.pdf", want), false);
    assert.equal(await ensurePublicHeaders(driver, "missing.pdf", want), false, "a missing object is left alone");
    assert.deepEqual(calls, ["old.pdf"]);
  });

  it("never fails a distribution because a header could not be changed", async () => {
    const driver = {
      provider: "s3",
      getObjectHeaders: async () => ({ contentType: "application/octet-stream" }),
      setObjectHeaders: async () => { throw new Error("AccessDenied"); },
    } as unknown as StorageDriver;
    assert.equal(await ensurePublicHeaders(driver, "a.pdf", publicFileHeaders("page.pdf", "Card")), false);
    // local disk has no such headers
    assert.equal(await ensurePublicHeaders({ provider: "local" } as unknown as StorageDriver, "a.pdf", publicFileHeaders("page.pdf", "Card")), false);
  });
});
