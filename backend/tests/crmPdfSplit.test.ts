
/**
 * Cutting a PDF into one file per page for CRM distribution. There is no size limit: a large PDF is split like a
 * small one. Splitting runs in a worker thread with its own heap, so a PDF that needs more memory than it may use
 * stops only that thread and the caller can fall back (the document is then sent whole, with a warning).
 *
 * Every slide holds only its own page: hyperlinks (web links too) and anything else that points at another page are
 * removed before the page is copied, because copying a page follows such references and drags the target pages in.
 */

import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFString } from "pdf-lib";
import {
  SPLIT_NOTICE_NOT_SPLIT,
  SPLIT_NOTICE_TOO_COMPLEX,
  splitFailureNotice,
  splitPdfToPageBuffers,
} from "../src/services/crmPagePreparation.ts";

const MB = 1024 * 1024;

/** Add an uncompressed random grayscale image of `bytes` size to a page. */
function addRandomImage(doc: PDFDocument, pageIndex: number, bytes: number): void {
  const side = Math.floor(Math.sqrt(bytes));
  const image = doc.context.stream(randomBytes(side * side), {
    Type: "XObject",
    Subtype: "Image",
    Width: side,
    Height: side,
    ColorSpace: "DeviceGray",
    BitsPerComponent: 8,
  });
  const page = doc.getPage(pageIndex);
  page.node.newXObject("Im0", doc.context.register(image));
}

function appendAnnot(doc: PDFDocument, pageIndex: number, annot: Record<string, unknown>): void {
  const page = doc.getPage(pageIndex);
  const ref = doc.context.register(doc.context.obj(annot));
  let annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  if (!annots) {
    annots = doc.context.obj([]);
    page.node.set(PDFName.of("Annots"), annots);
  }
  annots.push(ref);
}

function webLink(): Record<string, unknown> {
  return {
    Type: "Annot",
    Subtype: "Link",
    Rect: [10, 10, 100, 30],
    Border: [0, 0, 0],
    A: { S: "URI", URI: PDFString.of("https://example.com/") },
  };
}

function annotsOf(doc: PDFDocument, pageIndex: number): PDFDict[] {
  const annots = doc.getPage(pageIndex).node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  if (!annots) return [];
  const out: PDFDict[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const d = annots.lookupMaybe(i, PDFDict);
    if (d) out.push(d);
  }
  return out;
}

function subtypeOf(annot: PDFDict): string | undefined {
  return (annot.get(PDFName.of("Subtype")) as PDFName | undefined)?.decodeText();
}

async function assertSinglePageNoLinks(files: Buffer[], expectedPages: number): Promise<PDFDocument[]> {
  assert.equal(files.length, expectedPages);
  const docs: PDFDocument[] = [];
  for (const file of files) {
    const doc = await PDFDocument.load(file);
    assert.equal(doc.getPageCount(), 1);
    // Compare a count, not the dicts: a failed deepEqual would try to print them.
    assert.equal(annotsOf(doc, 0).filter((a) => subtypeOf(a) === "Link").length, 0, "link annotations remain");
    docs.push(doc);
  }
  return docs;
}

describe("CRM PDF split", () => {
  it("splits a PDF over 60 MB with a web link on every page, with no size limit", async () => {
    const pageCount = 6;
    const doc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i++) {
      doc.addPage();
      addRandomImage(doc, i, 10.5 * MB);
      appendAnnot(doc, i, webLink());
    }
    const bytes = await doc.save();
    assert.ok(bytes.byteLength > 60 * MB, `fixture is ${bytes.byteLength} bytes`);

    const files = await splitPdfToPageBuffers(Buffer.from(bytes));
    await assertSinglePageNoLinks(files, pageCount);
  });

  it("gives every slide of a linked 19-page PDF exactly its own page", async () => {
    const pageCount = 19;
    const doc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i++) doc.addPage();
    const pageRefs = doc.getPages().map((p) => p.ref);
    for (let i = 0; i < pageCount; i++) {
      addRandomImage(doc, i, 1 * MB);
      // Internal links to every page, via /Dest ...
      for (const target of pageRefs) {
        appendAnnot(doc, i, {
          Type: "Annot",
          Subtype: "Link",
          Rect: [0, 0, 10, 10],
          Border: [0, 0, 0],
          Dest: [target, "Fit"],
        });
      }
      // ... a GoTo action link, a web link, and a non-link annotation.
      appendAnnot(doc, i, {
        Type: "Annot",
        Subtype: "Link",
        Rect: [0, 20, 10, 30],
        A: { S: "GoTo", D: [pageRefs[(i + 1) % pageCount]!, "Fit"] },
      });
      appendAnnot(doc, i, webLink());
      appendAnnot(doc, i, {
        Type: "Annot",
        Subtype: "Text",
        Rect: [200, 200, 220, 220],
        Contents: PDFString.of(`note ${i}`),
      });
    }
    const bytes = await doc.save();

    const files = await splitPdfToPageBuffers(Buffer.from(bytes));
    const docs = await assertSinglePageNoLinks(files, pageCount);
    files.forEach((f, i) => assert.ok(f.byteLength < 1.5 * MB, `slide ${i + 1} is ${f.byteLength} bytes`));

    // Other annotation types are left alone.
    docs.forEach((d, i) => {
      const kept = annotsOf(d, 0);
      assert.equal(kept.length, 1);
      assert.equal(subtypeOf(kept[0]!), "Text");
      assert.equal(kept[0]!.get(PDFName.of("Contents"))?.toString(), `(note ${i})`);
    });
  });

  it("rejects with ERR_WORKER_OUT_OF_MEMORY when the thread runs out of memory", async () => {
    // Many small objects live on the V8 heap (large streams do not).
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const refs: PDFRef[] = [];
    for (let i = 0; i < 20_000; i++) refs.push(doc.context.register(doc.context.obj({ N: i, S: `object ${i}` })));
    page.node.set(PDFName.of("Junk"), doc.context.obj(refs));
    const bytes = Buffer.from(await doc.save({ useObjectStreams: false }));

    await assert.rejects(splitPdfToPageBuffers(bytes, { memoryMb: 24 }), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, "ERR_WORKER_OUT_OF_MEMORY");
      return true;
    });

    const files = await splitPdfToPageBuffers(bytes);
    assert.equal(files.length, 1);
  });

  it("keeps page size, rotation and resources that are inherited from the page tree", async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 3; i++) doc.addPage();
    const pagesNode = doc.catalog.lookup(PDFName.of("Pages"), PDFDict);
    const image = doc.context.register(
      doc.context.stream(randomBytes(64 * 64), {
        Type: "XObject", Subtype: "Image", Width: 64, Height: 64, ColorSpace: "DeviceGray", BitsPerComponent: 8,
      }),
    );
    pagesNode.set(PDFName.of("MediaBox"), doc.context.obj([0, 0, 300, 500]));
    pagesNode.set(PDFName.of("Rotate"), doc.context.obj(90));
    pagesNode.set(PDFName.of("Resources"), doc.context.obj({ XObject: { Im0: image } }));
    for (const page of doc.getPages()) {
      page.node.delete(PDFName.of("MediaBox"));
      page.node.delete(PDFName.of("Resources"));
      page.node.delete(PDFName.of("Rotate"));
    }
    const files = await splitPdfToPageBuffers(Buffer.from(await doc.save()));
    assert.equal(files.length, 3);
    for (const file of files) {
      const slide = (await PDFDocument.load(file)).getPage(0);
      assert.deepEqual(slide.getSize(), { width: 300, height: 500 });
      assert.equal(slide.getRotation().angle, 90);
      const xobjects = slide.node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict);
      assert.ok(xobjects?.has(PDFName.of("Im0")), "inherited image resource kept");
    }
  });

  it("removes page-level and annotation-level actions and chained actions that jump to other pages", async () => {
    const pageCount = 5;
    const doc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i++) doc.addPage();
    const refs = doc.getPages().map((p) => p.ref);
    for (let i = 0; i < pageCount; i++) {
      addRandomImage(doc, i, 1 * MB);
      const target = refs[(i + 1) % pageCount]!;
      const page = doc.getPage(i);
      // Page open action that navigates, and an article bead / thumbnail pointing elsewhere.
      page.node.set(PDFName.of("AA"), doc.context.obj({ O: { S: "GoTo", D: [target, "Fit"] } }));
      page.node.set(PDFName.of("B"), doc.context.obj([target]));
      // A button widget whose action is JavaScript chained to a GoTo, with a mouse-enter GoTo.
      appendAnnot(doc, i, {
        Type: "Annot",
        Subtype: "Widget",
        Rect: [0, 0, 50, 20],
        A: { S: "JavaScript", JS: PDFString.of("app.beep()"), Next: { S: "GoTo", D: [target, "Fit"] } },
        AA: { E: { S: "GoTo", D: [target, "Fit"] } },
        Dest: [target, "Fit"],
      });
    }
    const files = await splitPdfToPageBuffers(Buffer.from(await doc.save()));
    const docs = await assertSinglePageNoLinks(files, pageCount);
    files.forEach((f, i) => assert.ok(f.byteLength < 1.5 * MB, `slide ${i + 1} is ${f.byteLength} bytes`));
    // The widget is kept; its jumps are gone.
    for (const d of docs) {
      const [widget] = annotsOf(d, 0);
      assert.equal(subtypeOf(widget!), "Widget");
      assert.equal(widget!.has(PDFName.of("Dest")), false);
      assert.equal(widget!.has(PDFName.of("A")), false);
      assert.equal(widget!.has(PDFName.of("AA")), false);
    }
  });

  it("still gives each slide only its own page when an unknown key points at another page", async () => {
    const pageCount = 4;
    const doc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i++) doc.addPage();
    const refs = doc.getPages().map((p) => p.ref);
    for (let i = 0; i < pageCount; i++) {
      addRandomImage(doc, i, 1 * MB);
      // Not a link and not a key the cleanup knows about: only the safety net can catch this.
      appendAnnot(doc, i, {
        Type: "Annot",
        Subtype: "Text",
        Rect: [0, 0, 20, 20],
        Contents: PDFString.of("note"),
        VendorTarget: refs[(i + 1) % pageCount]!,
      });
    }
    const files = await splitPdfToPageBuffers(Buffer.from(await doc.save()));
    assert.equal(files.length, pageCount);
    for (const file of files) {
      assert.ok(file.byteLength < 1.5 * MB, `slide is ${file.byteLength} bytes`);
      const slide = await PDFDocument.load(file);
      assert.equal(slide.getPageCount(), 1);
      let pageObjects = 0;
      for (const [, obj] of slide.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFDict && obj.get(PDFName.of("Type")) === PDFName.of("Page")) pageObjects++;
      }
      assert.equal(pageObjects, 1, "no other page is hidden in the file");
    }
  });

  it("rejects an encrypted PDF so the caller can send it whole", async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: "Standard", V: 1, R: 2 }));
    await assert.rejects(splitPdfToPageBuffers(Buffer.from(await doc.save())));
  });

  it("rejects something that is not a PDF", async () => {
    await assert.rejects(splitPdfToPageBuffers(Buffer.from("this is not a pdf")));
  });

  it("explains a failed split without mentioning a size limit", () => {
    const oom = Object.assign(new Error("out of memory"), { code: "ERR_WORKER_OUT_OF_MEMORY" });
    assert.equal(splitFailureNotice(oom), SPLIT_NOTICE_TOO_COMPLEX);
    assert.equal(splitFailureNotice(new Error("pdf_has_no_pages")), SPLIT_NOTICE_NOT_SPLIT);
    assert.match(SPLIT_NOTICE_TOO_COMPLEX, /too complex/i);
    assert.match(SPLIT_NOTICE_NOT_SPLIT, /could not be split/i);
    for (const notice of [SPLIT_NOTICE_TOO_COMPLEX, SPLIT_NOTICE_NOT_SPLIT]) {
      assert.doesNotMatch(notice, /\b(MB|megabytes?|size|limit|too (large|big))\b/i);
    }
  });
});
