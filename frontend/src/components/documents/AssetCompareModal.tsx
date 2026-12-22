import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import {
  Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  categorizeAsset, type AssetCategory, type AssetRow,
} from "./AssetsTab";
import { ShieldCheck, History, ChevronLeft, ChevronRight, CheckCheck } from "lucide-react";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

// ---------------------------------------------------------------------------
// Step 23 (version-aware annotations in compare): the modal now overlays pins
// on each pane, lists both versions' annotations in a unified rail tagged
// [A]/[B], and exposes a "Mark Resolved in v{N}" action on left-pane open
// annotations. Resolution goes through POST /annotations/:id/resolve so the
// resolved_in_version pointer captures WHICH later version supplied the fix.
//
// Per-pane state isolation: each side has its own PDF pageNum + numPages so
// jumping to an annotation on left page 3 doesn't reset right pane's page.
// ---------------------------------------------------------------------------

interface VersionRow extends AssetRow {
  annotation_count: number;
  uploaded_by_name: string | null;
}

interface AnnotationRow {
  id: number;
  asset_id: number;
  page: number;
  x: number;
  y: number;
  comment: string;
  status: "open" | "resolved" | "wont_fix";
  author_id: number;
  author_name: string | null;
  resolved_by_id: number | null;
  resolver_name: string | null;
  resolved_at: string | null;
  resolved_in_version: number | null;
  resolved_in_version_label: string | null;
  created_at: string;
  timestamp_seconds: number | null;
}

function humanizeBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function fileUrl(v: VersionRow): string {
  return `/api/assets/${v.id}/file`;
}

const PIN_COLORS = {
  // Open annotations get amber (matches "needs attention" semantics across
  // the app; the per-version preview modal uses blue for open, but compare
  // is review-iteration-focused so amber reads more clearly as "still TODO").
  open:     { pin: "bg-amber-500 ring-amber-200",     chip: "bg-amber-100 text-amber-800 border-amber-300" },
  resolved: { pin: "bg-emerald-600 ring-emerald-200", chip: "bg-emerald-100 text-emerald-800 border-emerald-300" },
  wont_fix: { pin: "bg-slate-500 ring-slate-200",     chip: "bg-slate-100 text-slate-700 border-slate-300" },
} as const;

// ---------------------------------------------------------------------------
// Per-pane render - handles the file display + pin overlay for one version.
// ---------------------------------------------------------------------------
function VersionPane({
  version, side, cat, annotations, selectedPinId, onSelectPin, isWithdrawn,
}: {
  version: VersionRow;
  side: "left" | "right";
  cat: AssetCategory;
  annotations: AnnotationRow[];
  selectedPinId: number | null;
  onSelectPin: (id: number) => void;
  isWithdrawn: boolean;
}) {
  const url = fileUrl(version);
  const officeConverted = (cat === "presentation" || cat === "document" || cat === "spreadsheet")
    && version.conversion_status === "completed";
  const renderAsPdf = cat === "pdf" || officeConverted;
  const isImage = cat === "image";
  const isVideo = cat === "video";
  const isAudio = cat === "audio";
  const supportsPinOverlay = renderAsPdf || isImage;

  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(1);
  const containerRef = useRef<HTMLDivElement>(null);
  const [pageWidth, setPageWidth] = useState(0);

  // Width-fit the PDF page to the pane so pins land at the right absolute pos.
  useEffect(() => {
    if (!renderAsPdf || !containerRef.current) return;
    const obs = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setPageWidth(w - 16);
    });
    obs.observe(containerRef.current);
    return () => obs.disconnect();
  }, [renderAsPdf, version.id]);

  // When the parent sets selectedPinId to one of OUR annotations, jump pages.
  useEffect(() => {
    if (selectedPinId == null) return;
    const a = annotations.find((x) => x.id === selectedPinId);
    if (a && a.page !== pageNum) setPageNum(a.page);
  }, [selectedPinId, annotations]); // eslint-disable-line react-hooks/exhaustive-deps

  const pinsOnPage = useMemo(
    () => annotations.filter((a) => (renderAsPdf ? a.page === pageNum : true) && a.x != null && a.y != null),
    [annotations, pageNum, renderAsPdf],
  );

  return (
    <div className="flex flex-col h-full min-h-0 border rounded-md overflow-hidden bg-slate-100">
      {/* Pane header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b bg-white shrink-0">
        <span className={cn(
          "text-[10px] font-bold px-1.5 py-0.5 rounded font-mono",
          side === "left" ? "bg-slate-200 text-slate-800" : "bg-indigo-100 text-indigo-800",
        )}>
          {side === "left" ? "A" : "B"}  |  v{version.version_major}.{version.version_minor}
        </span>
        {/* CMS-162: is_locked never gets cleared on withdrawal (see AssetsTab). */}
        {version.is_locked === 1 && !isWithdrawn && (
          <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300">
            <ShieldCheck className="h-3 w-3" /> APPROVED
          </span>
        )}
        <span className="text-[10px] text-muted-foreground ml-auto truncate" title={version.file_name}>
          {humanizeBytes(version.file_size)}  |  {version.uploaded_by_name ?? "?"}  | {" "}
          {new Date(version.uploaded_at).toLocaleDateString()}
        </span>
        {renderAsPdf && numPages > 1 && (
          <div className="flex items-center gap-1 ml-2 shrink-0">
            <Button size="sm" variant="ghost" className="h-6 w-6 p-0"
              onClick={() => setPageNum(Math.max(1, pageNum - 1))}
              disabled={pageNum <= 1}
              data-testid={`compare-${side}-prev-page`}>
              <ChevronLeft className="h-3 w-3" />
            </Button>
            <span className="text-[10px] font-mono w-12 text-center">{pageNum}/{numPages}</span>
            <Button size="sm" variant="ghost" className="h-6 w-6 p-0"
              onClick={() => setPageNum(Math.min(numPages, pageNum + 1))}
              disabled={pageNum >= numPages}
              data-testid={`compare-${side}-next-page`}>
              <ChevronRight className="h-3 w-3" />
            </Button>
          </div>
        )}
      </div>

      {/* Pane body - file + pin overlay */}
      <div ref={containerRef} className="flex-1 min-h-0 overflow-auto relative bg-slate-50">
        <div className="relative inline-block min-w-full">
          {isImage && (
            <img
              src={url}
              alt={`v${version.version_major}.${version.version_minor}`}
              className="block max-w-full mx-auto"
              data-testid={`compare-${side}-image`}
            />
          )}
          {isVideo && (
            <video src={url} controls className="block max-w-full mx-auto bg-black"
              data-testid={`compare-${side}-video`} />
          )}
          {isAudio && (
            <div className="p-6">
              <audio src={url} controls className="w-full" data-testid={`compare-${side}-audio`} />
            </div>
          )}
          {renderAsPdf && (
            <Document
              file={url}
              onLoadSuccess={({ numPages: n }) => setNumPages(n)}
              loading={<div className="p-6 text-sm text-muted-foreground">Loading PDF…</div>}
              error={<div className="p-6 text-sm text-red-600">Failed to load PDF.</div>}
            >
              {pageWidth > 0 && (
                <Page
                  pageNumber={pageNum}
                  width={pageWidth}
                  renderTextLayer={false}
                  renderAnnotationLayer={false}
                />
              )}
            </Document>
          )}
          {!supportsPinOverlay && !isVideo && !isAudio && (
            <div className="text-sm text-muted-foreground p-6 text-center">
              Side-by-side preview not supported for this file type.
            </div>
          )}

          {/* Pin overlay - only on image + PDF */}
          {supportsPinOverlay && (
            <div className="absolute inset-0 pointer-events-none">
              {pinsOnPage.map((a, i) => {
                const c = PIN_COLORS[a.status];
                const isSel = selectedPinId === a.id;
                const isResolvedInOtherVersion = a.status === "resolved";
                return (
                  <button
                    type="button"
                    key={a.id}
                    className={cn(
                      "absolute -translate-x-1/2 -translate-y-full pointer-events-auto",
                      isSel && "z-10",
                    )}
                    style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }}
                    onClick={() => onSelectPin(a.id)}
                    title={`${a.author_name ?? "?"}: ${a.comment.slice(0, 40)}${a.comment.length > 40 ? "…" : ""}`}
                    data-testid={`compare-${side}-pin-${a.id}`}
                  >
                    <div className={cn(
                      "h-6 w-6 rounded-full text-[10px] font-semibold text-white flex items-center justify-center ring-2 shadow",
                      c.pin,
                      isSel && "scale-125 transition-transform",
                    )}>
                      {isResolvedInOtherVersion ? <CheckCheck className="h-3 w-3" /> : (i + 1)}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal shell + unified rail
// ---------------------------------------------------------------------------
export function AssetCompareModal({
  asset, onClose, isWithdrawn = false,
}: { asset: AssetRow | null; onClose: () => void; isWithdrawn?: boolean }) {
  const qc = useQueryClient();
  const rootId = asset?.root_asset_id ?? asset?.id ?? null;

  const versionsQ = useQuery({
    queryKey: ["asset", asset?.id, "versions"],
    enabled: asset != null,
    queryFn: () => apiFetch<VersionRow[]>(`/api/assets/${asset!.id}/versions`),
  });

  // Default: A = latest, B = previous. (Actually keeping "left = older" reads
  // more natural for "fix flow"; reverse to A=older B=newer.)
  // versions endpoint returns newest first - reverse for our default selection
  // so A (left) defaults to v(N-1) and B (right) defaults to v(N).
  const [leftId, setLeftId] = useState<number | null>(null);
  const [rightId, setRightId] = useState<number | null>(null);
  useEffect(() => {
    if (!versionsQ.data || versionsQ.data.length < 2) return;
    const sorted = [...versionsQ.data].sort((a, b) => a.asset_version - b.asset_version);
    setLeftId(sorted[sorted.length - 2].id);   // v(N-1)
    setRightId(sorted[sorted.length - 1].id);  // v(N)
  }, [versionsQ.data, rootId]);

  const leftAnnQ = useQuery({
    queryKey: ["asset", leftId, "annotations"],
    enabled: leftId != null,
    queryFn: () => apiFetch<AnnotationRow[]>(`/api/assets/${leftId}/annotations`),
  });
  const rightAnnQ = useQuery({
    queryKey: ["asset", rightId, "annotations"],
    enabled: rightId != null,
    queryFn: () => apiFetch<AnnotationRow[]>(`/api/assets/${rightId}/annotations`),
  });

  const [selectedPinId, setSelectedPinId] = useState<number | null>(null);

  const resolveMut = useMutation({
    mutationFn: ({ annId, targetId }: { annId: number; targetId: number }) =>
      apiFetch<AnnotationRow>(`/api/annotations/${annId}/resolve`, {
        method: "POST",
        body: JSON.stringify({ resolved_in_asset_id: targetId }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["asset", leftId, "annotations"] });
      qc.invalidateQueries({ queryKey: ["asset", rightId, "annotations"] });
      // Bust the rail counts on the AssetsTab list too.
      if (asset) qc.invalidateQueries({ queryKey: ["document", asset.document_id, "assets"] });
      toast({ title: "Marked resolved", description: "Annotation flipped to resolved." });
    },
    onError: (e: Error) => {
      toast({ title: "Could not resolve", description: e.message, variant: "destructive" });
    },
  });

  // Unified rail - both sides' annotations tagged with their side chip.
  // (Computed before the early `!asset` return so the hooks order stays
  // stable between renders - React's rules-of-hooks; the inputs all default
  // to empty arrays when asset is null, so the memo just returns []).
  const railRows = useMemo(() => {
    const rows: Array<AnnotationRow & { side: "A" | "B"; sideAssetId: number }> = [];
    for (const a of leftAnnQ.data ?? []) rows.push({ ...a, side: "A", sideAssetId: leftId! });
    for (const a of rightAnnQ.data ?? []) rows.push({ ...a, side: "B", sideAssetId: rightId! });
    rows.sort((x, y) => {
      // status open first, then by side (A before B), then page+created_at
      if (x.status !== y.status) return x.status === "open" ? -1 : 1;
      if (x.side !== y.side) return x.side === "A" ? -1 : 1;
      if (x.page !== y.page) return x.page - y.page;
      return x.created_at.localeCompare(y.created_at);
    });
    return rows;
  }, [leftAnnQ.data, rightAnnQ.data, leftId, rightId]);

  if (!asset) return null;
  const versions = versionsQ.data ?? [];
  const left  = versions.find((v) => v.id === leftId)  ?? versions[versions.length - 1];
  const right = versions.find((v) => v.id === rightId) ?? versions[0];
  const cat = categorizeAsset(asset.file_name, asset.mime_type);

  // Resolve is only allowed when right pane is a STRICTLY later version
  // than left, and neither pane is locked.
  const canResolveInRight = !!(left && right
    && right.asset_version > left.asset_version
    && right.is_locked !== 1
    && left.is_locked !== 1);

  const openCountA = (leftAnnQ.data ?? []).filter((a) => a.status === "open").length;
  const resolvedCountA = (leftAnnQ.data ?? []).filter((a) => a.status === "resolved").length;

  return (
    <Dialog open={!!asset} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogPortal>
        <DialogOverlay className="bg-black/60" />
        <DialogContent className="!max-w-[1480px] w-[96vw] h-[92vh] p-0 gap-0 flex flex-col overflow-hidden">
          <DialogTitle className="sr-only">Compare versions of {asset.file_name}</DialogTitle>

          {/* Header */}
          <div className="flex items-center gap-3 px-4 pr-12 py-3 border-b shrink-0">
            <History className="h-4 w-4 text-indigo-600" />
            <span className="font-medium text-sm truncate flex-1" data-testid="compare-modal-title">
              Compare versions  |  {asset.file_name}
            </span>
            <span className="text-[11px] text-muted-foreground">
              {versions.length} version{versions.length === 1 ? "" : "s"}
            </span>
            {(openCountA + resolvedCountA) > 0 && (
              <span className="text-[11px] text-muted-foreground border-l pl-3 ml-1">
                A (v{left?.version_major}.{left?.version_minor}) only:{" "}
                <span className="text-amber-700 font-medium">{openCountA} open</span>
                {"  |  "}
                <span className="text-emerald-700 font-medium">{resolvedCountA} resolved</span>
              </span>
            )}
          </div>

          {/* Picker bar */}
          <div className="grid grid-cols-2 gap-3 px-4 py-2 border-b bg-slate-50 shrink-0">
            {(["left", "right"] as const).map((side) => {
              const value = side === "left" ? leftId : rightId;
              const setter = side === "left" ? setLeftId : setRightId;
              return (
                <div key={side} className="flex items-center gap-2">
                  <span className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                    {side === "left" ? "A (older)" : "B (newer)"}
                  </span>
                  <select
                    className="flex-1 text-sm border rounded-md px-2 py-1 bg-white"
                    value={value ?? ""}
                    onChange={(e) => setter(Number(e.target.value))}
                    data-testid={`compare-select-${side}`}
                  >
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        v{v.version_major}.{v.version_minor}
                        {v.is_locked === 1 && !isWithdrawn ? "  |  APPROVED" : ""}
                        {"  |  "}{new Date(v.uploaded_at).toLocaleDateString()}
                        {"  |  "}{v.uploaded_by_name ?? "?"}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>

          {/* 2-col layout: panes (left) + unified rail (right) */}
          <div className="flex-1 min-h-0 grid grid-cols-[1fr_360px] gap-0">
            {/* Side-by-side panes */}
            <div className="grid grid-cols-2 gap-2 p-2 min-h-0 overflow-hidden border-r">
              {versionsQ.isLoading && (
                <div className="col-span-2 text-sm text-muted-foreground p-6">Loading versions…</div>
              )}
              {versionsQ.error && (
                <div className="col-span-2 text-sm text-red-600 p-6">Failed to load versions.</div>
              )}
              {left  && right && (
                <>
                  <VersionPane
                    version={left}
                    side="left"
                    cat={cat}
                    annotations={leftAnnQ.data ?? []}
                    selectedPinId={selectedPinId}
                    onSelectPin={setSelectedPinId}
                    isWithdrawn={isWithdrawn}
                  />
                  <VersionPane
                    version={right}
                    side="right"
                    cat={cat}
                    annotations={rightAnnQ.data ?? []}
                    selectedPinId={selectedPinId}
                    onSelectPin={setSelectedPinId}
                    isWithdrawn={isWithdrawn}
                  />
                </>
              )}
            </div>

            {/* Unified rail */}
            <div className="overflow-y-auto p-3 bg-slate-50/40">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">
                Annotations  |  both versions
              </h4>
              {(leftAnnQ.isLoading || rightAnnQ.isLoading) && (
                <p className="text-xs text-muted-foreground">Loading…</p>
              )}
              {!leftAnnQ.isLoading && !rightAnnQ.isLoading && railRows.length === 0 && (
                <p className="text-xs text-muted-foreground italic">
                  No annotations on either version.
                </p>
              )}
              <ul className="space-y-2">
                {railRows.map((a) => {
                  const c = PIN_COLORS[a.status];
                  const isSel = selectedPinId === a.id;
                  const isFromLeft = a.side === "A";
                  const canResolveThis = isFromLeft && a.status === "open" && canResolveInRight;
                  return (
                    <li
                      key={`${a.side}-${a.id}`}
                      className={cn(
                        "border rounded p-2 text-xs cursor-pointer bg-white hover:bg-muted/40",
                        isSel && "ring-2 ring-indigo-400",
                      )}
                      onClick={() => setSelectedPinId(a.id)}
                      data-testid={`compare-rail-${a.side}-${a.id}`}
                    >
                      <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                        <span className={cn(
                          "text-[10px] font-bold px-1.5 py-0.5 rounded font-mono",
                          isFromLeft ? "bg-slate-200 text-slate-800" : "bg-indigo-100 text-indigo-800",
                        )}>
                          {a.side}
                        </span>
                        <span className={cn(
                          "h-5 w-5 rounded-full text-white text-[10px] font-semibold flex items-center justify-center",
                          c.pin,
                        )}>
                          {a.status === "resolved" ? "✓" : "•"}
                        </span>
                        <span className={cn("text-[10px] px-1.5 py-0.5 rounded border font-medium", c.chip)}>
                          {a.status}
                        </span>
                        {a.status === "resolved" && a.resolved_in_version_label != null && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
                            ✓ Resolved in v{a.resolved_in_version_label}
                          </span>
                        )}
                        {a.timestamp_seconds == null && (
                          <span className="text-[10px] text-muted-foreground">p.{a.page}</span>
                        )}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {a.author_name ?? "?"}  |  {new Date(a.created_at).toLocaleString()}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words">{a.comment}</p>
                      {a.status === "resolved" && a.resolver_name && (
                        <p className="mt-1 text-[10px] text-emerald-700 italic">
                          Resolved by {a.resolver_name}
                          {a.resolved_at && `  |  ${new Date(a.resolved_at).toLocaleDateString()}`}
                        </p>
                      )}
                      {canResolveThis && (
                        <div className="mt-2">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-[11px]"
                            disabled={resolveMut.isPending}
                            onClick={(e) => {
                              e.stopPropagation();
                              resolveMut.mutate({ annId: a.id, targetId: rightId! });
                            }}
                            data-testid={`compare-resolve-${a.id}`}
                          >
                            <CheckCheck className="h-3 w-3 mr-1" />
                            Mark Resolved in v{right!.version_major}.{right!.version_minor}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
