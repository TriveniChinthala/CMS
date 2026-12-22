/**
 * Worker-thread entry for PDF metadata parsing (see pdf-metadata-runner.ts).
 *
 * pdf-lib's PDFDocument.load is synchronous CPU work: a file with a valid
 * `%PDF-` header followed by garbage makes its tokenizer crawl byte by byte
 * (~1 s/MB). On the main thread that froze the whole API for minutes, so the
 * parse runs here and the parent can terminate this thread on a deadline.
 *
 * Keep this module dependency-light: it must not import config/env, the
 * logger or the DB layer — it is emitted as its own bundle (dist/
 * pdf-metadata-worker.mjs, see build.mjs) and runs in a fresh isolate.
 */
import { parentPort } from "node:worker_threads";
import { PDFDocument } from "pdf-lib";

export interface PdfWorkerResult {
  page_count: number;
  title: string | null;
  author: string | null;
  producer: string | null;
  page_width_pt: number | null;
  page_height_pt: number | null;
}

export type PdfWorkerMessage =
  | { ok: true; result: PdfWorkerResult }
  | { ok: false; error: string };

async function parse(bytes: Uint8Array): Promise<PdfWorkerResult> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const pageCount = pdf.getPageCount();
  const first = pageCount > 0 ? pdf.getPage(0) : null;
  const size = first ? first.getSize() : null;
  return {
    page_count: pageCount,
    title: pdf.getTitle() ?? null,
    author: pdf.getAuthor() ?? null,
    producer: pdf.getProducer() ?? null,
    page_width_pt: size?.width ?? null,
    page_height_pt: size?.height ?? null,
  };
}

if (parentPort) {
  const port = parentPort;
  port.once("message", (bytes: Uint8Array) => {
    parse(bytes).then(
      (result) => port.postMessage({ ok: true, result } satisfies PdfWorkerMessage),
      (err: unknown) =>
        port.postMessage({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies PdfWorkerMessage),
    );
  });
}
