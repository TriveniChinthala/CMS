import { useEffect, useRef, useState, type ReactNode } from "react";
import { Upload } from "lucide-react";
import { cn } from "@/lib/utils";

// CMS-248: drag files from the desktop onto a page to start a batch upload.
// Only drags that carry files react — in-page drags (moving a binder section,
// reordering a column) carry no files and pass straight through to their own
// handlers.

function carriesFiles(e: DragEvent | React.DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

export function FileDropZone({
  onFiles,
  disabled = false,
  hint,
  className,
  children,
}: {
  onFiles: (files: File[]) => void;
  /** No overlay and no drop (e.g. a view-only user, or a locked binder). */
  disabled?: boolean;
  /** Second line of the overlay, e.g. which binder the files will be filed into. */
  hint?: string;
  className?: string;
  children: ReactNode;
}) {
  const [over, setOver] = useState(false);
  // dragenter/dragleave fire for every child element crossed; count them so the
  // overlay does not flicker while the pointer moves across the page.
  const depth = useRef(0);

  // A file dropped just outside the zone would otherwise make the browser open
  // it in place of the app, losing the page.
  useEffect(() => {
    if (disabled) return;
    const swallow = (e: DragEvent) => { if (carriesFiles(e)) e.preventDefault(); };
    window.addEventListener("dragover", swallow);
    window.addEventListener("drop", swallow);
    return () => {
      window.removeEventListener("dragover", swallow);
      window.removeEventListener("drop", swallow);
    };
  }, [disabled]);

  if (disabled) return <div className={className}>{children}</div>;

  return (
    <div
      className={cn("relative", className)}
      data-testid="file-drop-zone"
      onDragEnter={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        depth.current += 1;
        setOver(true);
      }}
      onDragOver={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!carriesFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length > 0) onFiles(files);
      }}
    >
      {children}
      {over && (
        <div
          className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-primary/10 backdrop-blur-[1px]"
          role="status"
          aria-live="polite"
          data-testid="file-drop-overlay"
        >
          <div className="sticky top-1/3 rounded-lg bg-background/95 px-8 py-6 text-center shadow-lg">
            <Upload className="mx-auto h-8 w-8 text-primary" />
            <p className="mt-2 text-lg font-semibold">Drop files here</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {hint ?? "Each file becomes its own document in the upload queue."}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              PDF, Word, PowerPoint, Excel, images (JPG, PNG, SVG), video (MP4), ZIP and more
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
