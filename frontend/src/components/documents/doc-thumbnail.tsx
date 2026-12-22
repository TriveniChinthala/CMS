import { useEffect, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import { FileText } from "lucide-react";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

function FallbackIcon() {
  return <FileText className="h-8 w-8 text-muted-foreground/40" aria-hidden />;
}

/**
 * Compact document thumbnail for the Documents grid: renders the image asset
 * directly, a muted first-frame for video, or the first page of a PDF via
 * react-pdf. Falls back to a file icon when there is no previewable asset or
 * loading fails.
 */
export function DocThumbnail({
  assetId,
  mimeType,
  title,
  docId,
}: {
  assetId: number | null;
  mimeType: string | null;
  title: string;
  docId: number;
}) {
  const [failed, setFailed] = useState(false);
  // PDF/video thumbs are heavier, so only mount once the card is near view.
  const [inView, setInView] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          obs.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  const isImage = mimeType?.startsWith("image/") ?? false;
  const isVideo = mimeType?.startsWith("video/") ?? false;
  const isPdf = mimeType === "application/pdf";

  return (
    <div
      ref={ref}
      className="h-32 w-full bg-muted flex items-center justify-center overflow-hidden border-b"
      data-testid={`thumbnail-doc-${docId}`}
    >
      {assetId == null || failed ? (
        <FallbackIcon />
      ) : isImage ? (
        <img
          src={`/api/assets/${assetId}/file?thumb=1`}
          alt={`${title} thumbnail`}
          loading="lazy"
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : isVideo && inView ? (
        <video
          src={`/api/assets/${assetId}/file?thumb=1#t=0.1`}
          muted
          playsInline
          preload="metadata"
          className="h-full w-full object-cover bg-black pointer-events-none"
          onError={() => setFailed(true)}
          aria-label={`${title} video thumbnail`}
        />
      ) : isPdf && inView ? (
        <Document
          file={`/api/assets/${assetId}/file?thumb=1`}
          loading={<FallbackIcon />}
          error={<FallbackIcon />}
          onLoadError={() => setFailed(true)}
          className="h-full w-full flex items-start justify-center overflow-hidden"
        >
          <Page
            pageNumber={1}
            width={320}
            renderTextLayer={false}
            renderAnnotationLayer={false}
            loading={<FallbackIcon />}
            error={<FallbackIcon />}
          />
        </Document>
      ) : (
        <FallbackIcon />
      )}
    </div>
  );
}
