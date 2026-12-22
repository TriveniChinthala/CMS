/**
 * Worker-thread entry for splitting a PDF into one PDF per page for CRM
 * distribution (see crmPagePreparation.ts).
 *
 * pdf-lib parses and saves synchronously, so a large PDF would freeze the API
 * if split on the main thread, and a huge one could exhaust the process heap.
 * Here the split runs in its own isolate with its own memory limit.
 *
 * Keep this module dependency-light: it must not import config/env, the
 * logger or the DB layer — it is emitted as its own bundle (dist/
 * crm-pdf-split-worker.mjs, see build.mjs) and runs in a fresh isolate.
 */
import { parentPort } from "node:worker_threads";
import { PDFArray, PDFDict, PDFDocument, PDFName } from "pdf-lib";

export type CrmPdfSplitMessage =
  | { ok: true; pages: Uint8Array[] }
  | { ok: false; error: string };

// Actions that jump to another place in a document. copyPages follows them and
// pulls the target page (and everything it links to) into the copied page.
const NAVIGATION_ACTIONS = new Set(["GoTo", "GoToE", "Thumbnail"]);

function isNavigationAction(action: PDFDict): boolean {
  const type = action.lookupMaybe(PDFName.of("S"), PDFName);
  return !!type && NAVIGATION_ACTIONS.has(type.decodeText());
}

/** True when the action, or any action chained through /Next, is a navigation action. */
function hasNavigationAction(action: PDFDict): boolean {
  const seen = new Set<PDFDict>();
  const queue: PDFDict[] = [action];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (isNavigationAction(current)) return true;
    const next = current.lookup(PDFName.of("Next"));
    if (next instanceof PDFDict) queue.push(next);
    else if (next instanceof PDFArray) {
      for (let i = 0; i < next.size(); i++) {
        const item = next.lookup(i);
        if (item instanceof PDFDict) queue.push(item);
      }
    }
  }
  return false;
}

/** Delete entries of an /AA (additional actions) dict that navigate; drop /AA when empty. */
function stripNavigationFromAdditionalActions(owner: PDFDict): void {
  const aaKey = PDFName.of("AA");
  const aa = owner.lookupMaybe(aaKey, PDFDict);
  if (!aa) return;
  for (const key of aa.keys()) {
    const action = aa.lookupMaybe(key, PDFDict);
    if (action && hasNavigationAction(action)) aa.delete(key);
  }
  if (aa.keys().length === 0) owner.delete(aaKey);
}

/**
 * Strip everything that can reference another page, so a copied page carries
 * only itself: all link annotations (web links too), and /Dest or a navigation
 * /A action on the annotations that are kept, plus /B and /Thumb on the page.
 * Other annotation types are left alone.
 */
function removeHyperlinks(src: PDFDocument): void {
  const subtype = PDFName.of("Subtype");
  const annotsKey = PDFName.of("Annots");
  for (const page of src.getPages()) {
    page.node.delete(PDFName.of("B"));
    page.node.delete(PDFName.of("Thumb"));
    stripNavigationFromAdditionalActions(page.node);

    const annots = page.node.lookupMaybe(annotsKey, PDFArray);
    if (!annots) continue;

    const kept = [];
    for (let i = 0; i < annots.size(); i++) {
      const annot = annots.lookupMaybe(i, PDFDict);
      if (!annot) continue;
      if (annot.lookupMaybe(subtype, PDFName)?.decodeText() === "Link") continue;

      annot.delete(PDFName.of("Dest"));
      const action = annot.lookupMaybe(PDFName.of("A"), PDFDict);
      if (action && hasNavigationAction(action)) annot.delete(PDFName.of("A"));
      stripNavigationFromAdditionalActions(annot);
      kept.push(annots.get(i));
    }

    if (kept.length === 0) {
      page.node.delete(annotsKey);
    } else {
      page.node.set(annotsKey, src.context.obj(kept));
    }
  }
}

/** Number of page objects anywhere in the file, orphans included. */
function countPageObjects(doc: PDFDocument): number {
  const type = PDFName.of("Type");
  const page = PDFName.of("Page");
  let n = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.get(type) === page) n++;
  }
  return n;
}

/**
 * Copy one page into a new document and save it. copyPages also clones every
 * page the copied page points to (as orphan objects the page tree does not
 * list), so the saved file is reloaded and must hold exactly one page object.
 */
async function savePage(src: PDFDocument, index: number): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  const [copied] = await out.copyPages(src, [index]);
  out.addPage(copied);
  const saved = await out.save();
  const check = await PDFDocument.load(saved);
  if (check.getPageCount() !== 1 || countPageObjects(check) !== 1) {
    throw new Error("page_file_not_single_page");
  }
  return saved;
}

async function split(bytes: Uint8Array): Promise<Uint8Array[]> {
  const src = await PDFDocument.load(bytes);
  const count = src.getPageCount();
  if (count <= 0) throw new Error("pdf_has_no_pages");
  removeHyperlinks(src);
  const pages: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    try {
      pages.push(await savePage(src, i));
    } catch (err) {
      if ((err as Error).message !== "page_file_not_single_page") throw err;
      // Something still points at another page. Drop every annotation on this
      // page and try once more; if it still fails the caller sends the
      // document whole.
      src.getPage(i).node.delete(PDFName.of("Annots"));
      pages.push(await savePage(src, i));
    }
  }
  return pages;
}

if (parentPort) {
  const port = parentPort;
  port.once("message", (bytes: Uint8Array) => {
    split(bytes).then(
      (pages) => port.postMessage({ ok: true, pages } satisfies CrmPdfSplitMessage),
      (err: unknown) =>
        port.postMessage({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies CrmPdfSplitMessage),
    );
  });
}
