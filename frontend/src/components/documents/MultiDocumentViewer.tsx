import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Document, Page, pdfjs } from "react-pdf";
import { ExternalLink, FileText, Loader2 } from "lucide-react";
import { Card } from "@/components/ui/card";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

/** Pages rendered inline per PDF; the rest are one click away on the document. */
const MAX_INLINE_PDF_PAGES = 5;
const OFFICE_MIME = /officedocument|msword|ms-excel|ms-powerpoint/;

/**
 * One document in a multi-document viewer. Shared by the cart viewer and the
 * binder "View all documents" viewer.
 */
export interface ViewerDocument {
  document_id: number;
  document_number: string;
  title: string;
  current_stage_name: string | null;
  preview_asset_id: number | null;
  preview_mime_type: string | null;
  preview_file_name: string | null;
  /** Optional context line, e.g. the binder section the document sits in. */
  context?: string | null;
}

/**
 * A stacked, lazily-rendered preview section. Every file is fetched through
 * GET /api/assets/:id/file — the same gated, audited endpoint the document
 * viewer uses (approved documents render their watermarked copy; Office files
 * their PDF rendition) — and a preview mounts only when its section scrolls
 * near the viewport. Read-only: no annotations, no version switcher, at most
 * MAX_INLINE_PDF_PAGES pages per PDF inline.
 */
export function ViewerSection({
  item, index, total, idPrefix = "cart-viewer-doc",
}: { item: ViewerDocument; index: number; total: number; idPrefix?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setVisible(true); obs.disconnect(); }
    }, { rootMargin: "400px" });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  return (
    <Card ref={ref} id={`${idPrefix}-${item.document_id}`} className="overflow-hidden scroll-mt-16" data-testid={`${idPrefix}-${item.document_id}`}>
      <div className="flex items-center gap-2 px-4 py-2 border-b bg-muted/40">
        <span className="text-xs text-muted-foreground">{index} / {total}</span>
        <span className="font-mono text-xs">{item.document_number}</span>
        <span className="font-medium truncate flex-1">{item.title}</span>
        {item.context && <span className="text-xs text-muted-foreground truncate max-w-[30%]">{item.context}</span>}
        {item.current_stage_name && <span className="text-xs text-muted-foreground">{item.current_stage_name}</span>}
        <Link to={`/app/documents/${item.document_id}`} className="text-xs underline inline-flex items-center gap-1">
          Open document <ExternalLink className="h-3 w-3" />
        </Link>
      </div>
      <div className="min-h-[240px] flex items-center justify-center bg-muted/20 p-3">
        {!visible ? (
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        ) : (
          <Preview item={item} />
        )}
      </div>
    </Card>
  );
}

function Fallback({ text }: { text: string }) {
  return (
    <div className="text-sm text-muted-foreground flex flex-col items-center gap-2 py-10">
      <FileText className="h-8 w-8 opacity-40" />
      {text}
    </div>
  );
}

function Preview({ item }: { item: ViewerDocument }) {
  const [failed, setFailed] = useState(false);
  const [pages, setPages] = useState(0);
  if (!item.preview_asset_id) return <Fallback text="This document has no file." />;
  const url = `/api/assets/${item.preview_asset_id}/file`;
  const mime = item.preview_mime_type ?? "";
  if (failed) {
    return <Fallback text="No inline preview is available (the file may still be processing, or its approved watermark is pending). Open the document to view it." />;
  }
  if (mime.startsWith("image/")) {
    return <img src={url} alt={item.title} className="max-h-[70vh] max-w-full object-contain" onError={() => setFailed(true)} />;
  }
  if (mime.startsWith("video/")) {
    return <video src={url} controls preload="metadata" className="max-h-[70vh] max-w-full" onError={() => setFailed(true)} />;
  }
  if (mime.startsWith("audio/")) {
    return <audio src={url} controls preload="metadata" onError={() => setFailed(true)} />;
  }
  if (mime === "application/pdf" || OFFICE_MIME.test(mime)) {
    // Office files are served as their PDF rendition once converted; an
    // unconverted one fails to parse and falls back to the message.
    return (
      <div className="w-full flex flex-col items-center gap-3">
        <Document
          file={url}
          onLoadSuccess={(pdf) => setPages(pdf.numPages)}
          onLoadError={() => setFailed(true)}
          loading={<Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />}
          error={null}
        >
          {Array.from({ length: Math.min(pages, MAX_INLINE_PDF_PAGES) }, (_, i) => (
            <div key={i} className="shadow mb-3 bg-white">
              <Page pageNumber={i + 1} width={760} renderTextLayer={false} renderAnnotationLayer={false} />
            </div>
          ))}
        </Document>
        {pages > MAX_INLINE_PDF_PAGES && (
          <p className="text-xs text-muted-foreground">
            {pages - MAX_INLINE_PDF_PAGES} more page{pages - MAX_INLINE_PDF_PAGES === 1 ? "" : "s"} —{" "}
            <Link className="underline" to={`/app/documents/${item.document_id}`}>open the document</Link> to see all.
          </p>
        )}
      </div>
    );
  }
  return <Fallback text={`${item.preview_file_name ?? "This file"} cannot be previewed inline. Open the document to download it.`} />;
}
