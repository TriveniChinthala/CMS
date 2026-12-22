import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Document, Page, pdfjs } from "react-pdf";
import { Loader2, ShieldCheck } from "lucide-react";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

interface ViewMeta {
  title: string;
  documentNumber: string;
  versionLabel: string;
  kind: "pdf" | "image" | "video" | "audio";
  expiresAt: string;
  fileUrl: string;
}

type State = { status: "loading" } | { status: "unavailable" } | { status: "ready"; meta: ViewMeta };

/**
 * View-only page behind the link in an approved email (/v/:token). Public: the
 * doctor has no CMS account and no code to enter, so the document opens straight
 * away. Everything is served by the CMS (no storage URL), re-validated on every
 * request (a recalled or withdrawn document is "no longer available"), with no
 * download UI. A browser can always be screenshotted — this is "view only", not
 * copy protection.
 */
export default function EmailDocumentView() {
  const { token = "" } = useParams();
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetch(`/api/public-view/${encodeURIComponent(token)}`, { cache: "no-store", referrerPolicy: "no-referrer" })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as ViewMeta;
      })
      .then((meta) => !cancelled && setState({ status: "ready", meta }))
      .catch(() => !cancelled && setState({ status: "unavailable" }));
    return () => {
      cancelled = true;
    };
  }, [token]);

  // Keep the page out of search indexes and set a useful tab title.
  useEffect(() => {
    const m = document.createElement("meta");
    m.name = "robots";
    m.content = "noindex, nofollow, noarchive";
    document.head.appendChild(m);
    return () => {
      document.head.removeChild(m);
    };
  }, []);
  useEffect(() => {
    if (state.status === "ready") document.title = state.meta.title;
  }, [state]);

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900 flex flex-col" data-testid="email-document-view">
      {/* Printing is a download by another name. */}
      <style>{`@media print { .view-only-content { display: none !important; } .view-only-print-note { display: block !important; } }`}</style>
      <header className="bg-white border-b border-slate-200 px-4 py-3">
        <div className="max-w-4xl mx-auto flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-semibold break-words">
              {state.status === "ready" ? state.meta.title : "Document"}
            </h1>
            {state.status === "ready" && (
              <p className="text-xs text-slate-500 mt-0.5">
                {state.meta.documentNumber}
                {state.meta.versionLabel ? ` · version ${state.meta.versionLabel}` : ""}
              </p>
            )}
          </div>
          {state.status === "ready" && (
            <span className="shrink-0 inline-flex items-center gap-1 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2 py-1">
              <ShieldCheck className="h-3.5 w-3.5" /> Approved content
            </span>
          )}
        </div>
      </header>

      <main
        className="view-only-content flex-1 px-2 sm:px-4 py-4 select-none"
        onContextMenu={(e) => e.preventDefault()}
      >
        {state.status === "loading" && (
          <div className="flex justify-center py-20">
            <Loader2 className="h-6 w-6 animate-spin text-slate-400" aria-label="Loading" />
          </div>
        )}
        {state.status === "unavailable" && (
          <div className="max-w-md mx-auto mt-16 text-center bg-white border border-slate-200 rounded-lg p-6" role="alert">
            <h2 className="text-lg font-semibold">This link is no longer available</h2>
            <p className="text-sm text-slate-600 mt-2">
              The document may have been updated or withdrawn, or the link has expired. Please contact the
              representative who sent you the email.
            </p>
          </div>
        )}
        {state.status === "ready" && <Content meta={state.meta} />}
      </main>

      <p className="view-only-print-note hidden text-center p-8 text-sm">This document is for viewing online only.</p>
      <footer className="px-4 py-3 text-center text-[11px] text-slate-500">
        Shared for viewing only{state.status === "ready" ? ` · link valid until ${state.meta.expiresAt.slice(0, 10)}` : ""}
      </footer>
    </div>
  );
}

function Content({ meta }: { meta: ViewMeta }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [pages, setPages] = useState(0);
  const [failed, setFailed] = useState(false);

  // Fit pages to the screen (phones included), capped for readability.
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.min(Math.max(el.clientWidth, 240), 900));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (failed) {
    return (
      <p className="text-center text-sm text-slate-600 py-10" role="alert">
        This document could not be displayed. Please reload the page, or try again later.
      </p>
    );
  }

  return (
    <div ref={wrapRef} className="max-w-4xl mx-auto flex flex-col items-center gap-3">
      {meta.kind === "pdf" && (
        <Document
          file={meta.fileUrl}
          onLoadSuccess={(pdf) => setPages(pdf.numPages)}
          onLoadError={() => setFailed(true)}
          loading={<Loader2 className="h-6 w-6 animate-spin text-slate-400 my-10" />}
          error={null}
        >
          {Array.from({ length: pages }, (_, i) => (
            <div key={i} className="bg-white shadow mb-3">
              <Page pageNumber={i + 1} width={width} renderTextLayer={false} renderAnnotationLayer={false} />
            </div>
          ))}
        </Document>
      )}
      {meta.kind === "image" && (
        <img
          src={meta.fileUrl}
          alt={meta.title}
          draggable={false}
          className="max-w-full bg-white shadow"
          onError={() => setFailed(true)}
        />
      )}
      {meta.kind === "video" && (
        <video
          src={meta.fileUrl}
          controls
          controlsList="nodownload noplaybackrate"
          disablePictureInPicture
          playsInline
          preload="metadata"
          className="max-w-full max-h-[75vh] bg-black"
          onError={() => setFailed(true)}
        />
      )}
      {meta.kind === "audio" && (
        <audio src={meta.fileUrl} controls controlsList="nodownload" preload="metadata" onError={() => setFailed(true)} />
      )}
    </div>
  );
}
