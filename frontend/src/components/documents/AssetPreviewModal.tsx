import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Document, Page, pdfjs } from "react-pdf";
import type { PDFDocumentProxy } from "pdfjs-dist";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import {
  Anchor as AnchorIcon, ChevronDown, ChevronLeft, ChevronRight, Copy, Download, FileSymlink,
  Hand, Highlighter, Info, Link, Link2, Lock, MapPin, MessageSquare, MousePointer2, Pencil, Scan,
  Search as SearchIcon, ShieldCheck, Slash, Sparkles, Stamp as StampIcon,
  StickyNote, Strikethrough, Underline, X as XIcon, ZoomIn, ZoomOut,
} from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogPortal, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import {
  categorizeAsset, styleFor,
  type AssetCategory, type AssetRow,
} from "./AssetsTab";
import { VideoPlayer, formatTime } from "./VideoPlayer";
import { ClaimPickerDialog } from "./ClaimsTab";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

// CMS-80: claim/PI links open in their own popup window instead of navigating
// the current one away from the asset viewer (which is itself often a
// standalone popup opened via window.open from AssetsTab -- navigating in
// place would strand the viewer's own history). Sizing mirrors AssetsTab.tsx's
// openAssetPageView, the only other window.open in this codebase.
function openInNewTab(path: string): void {
  window.open(
    path,
    "_blank",
    `width=${window.screen.availWidth},height=${window.screen.availHeight},left=0,top=0,resizable=yes,scrollbars=yes,noopener,noreferrer`,
  );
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
  resolver_name: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  timestamp_seconds: number | null;
  time_range_end_seconds: number | null;
  // Step 23: populated when an annotation was resolved via the compare-modal
  // "Mark Resolved in v{N}" action. NULL for pre-Step-23 resolves and for
  // plain status=resolved updates from the per-version rail's "Resolve" btn.
  resolved_in_version: number | null;
  resolved_in_version_label: string | null;
  // Prompt 2 - multi-type annotations. Legacy rows may carry 'pin' (the
  // pre-Prompt-2 value for point comments) - treat it as 'comment'.
  annotation_type: string;
  geometry_json: string | null;
  color: string | null;
  // Annotations v2 - reply threads.
  replies: ReplyRow[];
  reply_count: number;
}

interface ReplyRow {
  id: number;
  annotation_id: number;
  author_id: number;
  body: string;
  created_at: string;
  author_name: string | null;
}

// CMS-176: line/anchor/permalink/document_link added on top of the original 7.
type AnnoTool =
  | "comment" | "sticky" | "highlight" | "underline" | "strikethrough" | "drawing" | "stamp"
  | "line" | "anchor" | "permalink" | "document_link";
// The viewer toolbar also offers the claim-anchoring tool, which is not an
// annotation type - anchors live in their own table with their own rules.
type ViewerTool = AnnoTool | "claim";

// Claim anchor row returned by GET /api/documents/:id/claim-anchors.
export interface ClaimAnchorRow {
  id: number;
  asset_id: number;
  page: number;
  geometry_json: string;
  claim_id: number;
  document_claim_id: number | null;
  created_by: number;
  created_at: string;
  created_by_name: string | null;
  claim_name: string | null;
  claim_text: string;
  claim_type: string;
  approval_status: string;
  claim_version: number | null;
  claim_approved_at: string | null;
  claim_author_name: string | null;
  brand_name: string | null;
  asset_file_name: string | null;
  references: {
    id: number;
    ref_type: "document" | "pi_section";
    ref_document_id: number | null;
    ref_pi_section_id: number | null;
    version_label: string | null;
    title: string | null;
    document_number: string | null;
    section_code: string | null;
    // CMS-80: parent PI document id for a pi_section ref -- lets the UI link
    // straight to that PI in the PI Documents list.
    pi_document_id: number | null;
  }[];
  substantiation: {
    pi_section_id: number;
    section_name: string;
    section_code: string | null;
    page_reference: string | null;
    pi_title: string | null;
    pi_document_id: number;
  }[];
}

const TOOL_DEFS: { tool: AnnoTool; label: string; Icon: typeof MapPin }[] = [
  { tool: "comment",       label: "Comment",       Icon: MapPin },
  { tool: "sticky",        label: "Sticky note",   Icon: StickyNote },
  { tool: "highlight",     label: "Highlight",     Icon: Highlighter },
  { tool: "underline",     label: "Underline",     Icon: Underline },
  { tool: "strikethrough", label: "Strikethrough", Icon: Strikethrough },
  { tool: "drawing",       label: "Draw",          Icon: Pencil },
  { tool: "stamp",         label: "Stamp",         Icon: StampIcon },
  { tool: "line",          label: "Line",          Icon: Slash },
  { tool: "anchor",        label: "Anchor",        Icon: AnchorIcon },
  { tool: "permalink",     label: "Permalink Link", Icon: Link },
  { tool: "document_link", label: "Document Link", Icon: FileSymlink },
];
const STAMP_PRESETS = ["Approved", "Reviewed", "Confidential"] as const;
const COLOR_PRESETS = ["#facc15", "#ef4444", "#22c55e", "#3b82f6"] as const;
const DEFAULT_COLOR = COLOR_PRESETS[0];

function normType(t: string | undefined | null): AnnoTool {
  if (
    t === "sticky" || t === "highlight" || t === "underline" || t === "strikethrough" ||
    t === "drawing" || t === "stamp" || t === "line" || t === "anchor" ||
    t === "permalink" || t === "document_link"
  ) return t;
  return "comment"; // includes legacy 'pin'
}

interface RectGeom { x: number; y: number; w: number; h: number }
interface DrawGeom { points: { x: number; y: number }[] }
interface StampGeom { label: string }
interface LineGeom { x1: number; y1: number; x2: number; y2: number }
interface DocLinkGeom { target_document_id: number }

function parseGeom<T>(json: string | null): T | null {
  if (!json) return null;
  try { return JSON.parse(json) as T; } catch { return null; }
}

// Human summary for the rail when a mark has no comment text.
function annoSummary(a: AnnotationRow): string {
  const t = normType(a.annotation_type);
  if (t === "stamp") {
    const g = parseGeom<StampGeom>(a.geometry_json);
    return g?.label ? `Stamp: ${g.label}` : "Stamp";
  }
  return TOOL_DEFS.find((d) => d.tool === t)?.label ?? "Annotation";
}

// Annotations v2 - human "target" line on rail cards: WHAT the annotation is
// attached to (stamp label / area / pin position), independent of the note.
function annoTarget(a: AnnotationRow): string {
  const t = normType(a.annotation_type);
  if (t === "stamp") {
    const g = parseGeom<StampGeom>(a.geometry_json);
    return `Stamp "${g?.label ?? "?"}" on p.${a.page}`;
  }
  if (t === "highlight" || t === "underline" || t === "strikethrough") {
    return `${TOOL_DEFS.find((d) => d.tool === t)?.label} area on p.${a.page}`;
  }
  if (t === "drawing") return `Freehand mark on p.${a.page}`;
  if (t === "sticky") return `Sticky note on p.${a.page}`;
  if (t === "line") return `Line on p.${a.page}`;
  if (t === "anchor") return `Anchor on p.${a.page}`;
  if (t === "permalink") return `Permalink on p.${a.page}`;
  if (t === "document_link") {
    const g = parseGeom<DocLinkGeom>(a.geometry_json);
    return g ? `Link to Document #${g.target_document_id}` : `Document link on p.${a.page}`;
  }
  return a.timestamp_seconds !== null ? "Timed comment" : `Pin on p.${a.page}`;
}

// CMS-176: absolute, shareable link to a specific point on this asset's page.
// AssetPageView.tsx parses page/x/y and scrolls-into-view + pulses a marker.
function buildPermalinkUrl(assetId: number, page: number, x: number, y: number): string {
  const url = new URL(`/asset-view/${assetId}`, window.location.origin);
  url.searchParams.set("page", String(page));
  url.searchParams.set("x", x.toFixed(4));
  url.searchParams.set("y", y.toFixed(4));
  return url.toString();
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Find in Document (CMS-176) - client-side, using the pdf.js document proxy
// react-pdf already loads. Per page: getTextContent() -> normalize each text
// item to a 0..1 rect using the same bottom-left-origin-to-percentage math the
// backend's claim-scan PDF extraction independently already uses
// (x = tx/vw, y = 1-(ty+ih)/vh). Matching is per text-item, not concatenated
// page text - a query split across two adjacent text runs won't be found;
// documented limitation, not a silent gap.
// ---------------------------------------------------------------------------
interface PageTextItem { str: string; rect: RectGeom }

async function extractPageText(pdfProxy: PDFDocumentProxy, pageNum: number): Promise<PageTextItem[]> {
  const page = await pdfProxy.getPage(pageNum);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const items: PageTextItem[] = [];
  for (const it of content.items) {
    if (!("str" in it) || !it.str.trim()) continue;
    const tx = it.transform[4];
    const ty = it.transform[5];
    const w = it.width || 0;
    const h = it.height || Math.abs(it.transform[3]) || 10;
    if (viewport.width <= 0 || viewport.height <= 0) continue;
    items.push({
      str: it.str,
      rect: {
        x: tx / viewport.width,
        y: 1 - (ty + h) / viewport.height,
        w: w / viewport.width,
        h: h / viewport.height,
      },
    });
  }
  return items;
}

interface FindMatch { page: number; rect: RectGeom; str: string }

const ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5] as const;
const STATUS_COLORS: Record<AnnotationRow["status"], { pin: string; chip: string }> = {
  open:      { pin: "bg-blue-600 ring-blue-200",       chip: "bg-blue-100 text-blue-800 border-blue-300" },
  resolved:  { pin: "bg-emerald-600 ring-emerald-200", chip: "bg-emerald-100 text-emerald-800 border-emerald-300" },
  wont_fix:  { pin: "bg-slate-500 ring-slate-200",     chip: "bg-slate-100 text-slate-700 border-slate-300" },
};

function humanizeBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function tier3Description(cat: AssetCategory, fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (cat === "adobe") {
    if (ext === "indd")     return "Adobe InDesign source file";
    if (ext === "idml")     return "Adobe InDesign IDML package";
    if (ext === "ai")       return "Adobe Illustrator source file";
    if (ext === "psd")      return "Adobe Photoshop source file";
    if (ext === "eps")      return "Encapsulated PostScript source file";
    if (ext === "afdesign") return "Affinity Designer source file";
    if (ext === "afpub")    return "Affinity Publisher source file";
    return "Adobe source file";
  }
  if (cat === "archive")  return "Designer package archive";
  if (cat === "metadata") return `${ext.toUpperCase()} metadata file`;
  return "File";
}

// Nearest discrete zoom level to a continuous scale - used when the user
// breaks out of fit-page mode with the +/- buttons so the jump feels natural.
function nearestZoomIdx(scale: number): number {
  let best = 0;
  for (let i = 1; i < ZOOM_LEVELS.length; i++) {
    if (Math.abs(ZOOM_LEVELS[i] - scale) < Math.abs(ZOOM_LEVELS[best] - scale)) best = i;
  }
  return best;
}

// HTML pages are laid out at the web-capture window size (chromeCapture.ts CAPTURE_WINDOW).
const HTML_W = 1440;
const HTML_H = 900;
/** An HTML page's scroll position and full size, in its own CSS pixels. */
interface HtmlView { sx: number; sy: number; w: number; h: number }

/**
 * For HTML, the annotation overlay sits on a plane the size of the whole page,
 * moved by its scroll and clipped to the frame, so marks are page coordinates
 * and travel with the content. Anything else renders the overlay as is.
 */
function HtmlPagePlane({ enabled, view, scale, onWheel, children }: {
  enabled: boolean; view: HtmlView; scale: number;
  onWheel: (e: React.WheelEvent) => void; children: React.ReactNode;
}) {
  if (!enabled) return <>{children}</>;
  return (
    <div className="absolute inset-0 z-20 overflow-hidden pointer-events-none" onWheel={onWheel}>
      <div
        className="absolute"
        style={{ left: -view.sx * scale, top: -view.sy * scale, width: view.w * scale, height: view.h * scale }}
        data-viewer-content="1"
      >
        {children}
      </div>
    </div>
  );
}

/** Flip annotation callouts away from page edges (matches VideoPlayer). */
function calloutSideClasses(x: number, y: number) {
  return cn(
    x > 0.65 ? "right-4" : "left-4",
    y < 0.35 ? "top-4" : "bottom-4",
  );
}

/** Narrow right-edge tab used when a side panel is collapsed. */
export function PanelEdgeTab({
  label,
  count,
  countClassName,
  secondaryCount,
  secondaryCountClassName,
  onClick,
  testId,
}: {
  label: string;
  count?: number;
  countClassName?: string;
  secondaryCount?: number;
  secondaryCountClassName?: string;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`Show ${label}`}
      data-testid={testId}
      className="w-9 shrink-0 border-l bg-white hover:bg-muted/40 flex flex-col items-center gap-2 py-3 text-muted-foreground hover:text-foreground transition-colors"
    >
      <ChevronLeft className="h-4 w-4 shrink-0" />
      <span
        className="text-[10px] font-semibold uppercase tracking-wider select-none"
        style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}
      >
        {label}
      </span>
      {!!count && count > 0 && (
        <span className={cn("text-[10px] font-bold min-w-5 h-5 px-1 rounded-full flex items-center justify-center", countClassName ?? "bg-blue-600 text-white")}>
          {count > 99 ? "99+" : count}
        </span>
      )}
      {!!secondaryCount && secondaryCount > 0 && (
        <span className={cn("text-[10px] font-bold min-w-5 h-5 px-1 rounded-full flex items-center justify-center", secondaryCountClassName ?? "bg-emerald-600 text-white")}>
          {secondaryCount > 99 ? "99+" : secondaryCount}
        </span>
      )}
    </button>
  );
}

/**
 * Where the annotations of something OTHER than a document asset live — a CRM email template under
 * review. The viewer, toolbar, rail, replies and statuses are the same; only the endpoints, the
 * permission and the framed page change, and claims (a document-only concept) are off.
 */
export interface AnnotationSource {
  /** React Query key of the annotation list. */
  queryKey: readonly unknown[];
  /** GET lists, POST creates. */
  annotationsUrl: string;
  /** PATCH / DELETE one annotation. */
  annotationUrl: (id: number) => string;
  /** POST a reply to an annotation. */
  repliesUrl: (annotationId: number) => string;
  /** DELETE one reply. */
  replyUrl: (replyId: number) => string;
  /** The framed HTML page that is annotated. */
  fileUrl: string;
  /** May the signed-in user add and change marks? */
  canAnnotate: boolean;
  /** May they set a mark open / resolved / won't fix (default: canAnnotate)? E.g. the creator working through comments. */
  canResolve?: boolean;
  /** The annotation tools offered (default: all of them). */
  tools?: string[];
  /** Width the page is laid out at, in CSS pixels (an email is far narrower than a captured web page). */
  htmlWidth?: number;
  /** Absolute link to a point, for the Permalink tool. */
  permalinkUrl?: (page: number, x: number, y: number) => string;
}

// ---------------------------------------------------------------------------
// AssetPreviewContent - the full viewer + annotation rail, extracted from the
// modal so the dedicated Asset Page View route (Prompt 1) can reuse the exact
// same rendering and annotation behavior full-screen. Callers should key this
// component by asset id so per-asset state (page, zoom, pins) resets cleanly.
// ---------------------------------------------------------------------------
export function AssetPreviewContent({
  asset, isDesigner = false, watermarkPreviews = false, defaultFitPage = false,
  initialPage = 1, targetPoint = null,
  className, source,
}: {
  asset: AssetRow;
  /** Annotate something other than a document asset (see AnnotationSource). */
  source?: AnnotationSource;
  isDesigner?: boolean;
  watermarkPreviews?: boolean;
  // Asset Page View opens with the whole page fitted to the viewing area.
  defaultFitPage?: boolean;
  // Deep-link support (?page=N on the Asset Page View route).
  initialPage?: number;
  // CMS-176: Permalink deep-link support (?page=N&x=..&y=.. on the Asset Page
  // View route) - scrolls into view and pulses a marker once rendered.
  targetPoint?: { x: number; y: number } | null;
  className?: string;
}) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const { confirm, dialog } = useConfirm();
  const [pageNum, setPageNum] = useState(Math.max(1, Math.floor(initialPage) || 1));
  const [numPages, setNumPages] = useState(1);
  const [zoomIdx, setZoomIdx] = useState(2);
  const [fitPage, setFitPage] = useState(defaultFitPage);
  // Prompt 2 - annotation toolbar. activeTool null = navigation mode.
  const [activeTool, setActiveTool] = useState<ViewerTool | null>(null);
  // Claim anchoring: rect captured by drag, awaiting a claim pick.
  const [pendingClaimRect, setPendingClaimRect] = useState<RectGeom | null>(null);
  const [markColor, setMarkColor] = useState<string>(DEFAULT_COLOR);
  const [stampLabel, setStampLabel] = useState<string>(STAMP_PRESETS[0]);
  const [pendingPin, setPendingPin] = useState<{ x: number; y: number; tool: "comment" | "sticky" | "anchor" } | null>(null);
  const [pendingComment, setPendingComment] = useState("");
  // CMS-176: Document Link - click position captured while the target picker
  // is open; the annotation is created only once a target document is picked.
  const [pendingDocLink, setPendingDocLink] = useState<{ x: number; y: number } | null>(null);
  // CMS-176: Select vs. Grab & Pan - a navigation mode independent of
  // activeTool (matches the reference toolbar's own grouping). Selecting Pan
  // clears any active annotation tool/in-progress mark and vice versa.
  const [viewMode, setViewMode] = useState<"select" | "pan">("select");
  const [isPanning, setIsPanning] = useState(false);
  const panSessionRef = useRef<{ startX: number; startY: number; scrollLeft: number; scrollTop: number } | null>(null);
  // CMS-176: Find in Document - pdf.js document proxy captured on load, so
  // getTextContent() can run per page without a second fetch/parse.
  const [pdfProxy, setPdfProxy] = useState<PDFDocumentProxy | null>(null);
  const pageTextCacheRef = useRef<Map<number, PageTextItem[]>>(new Map());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatches, setFindMatches] = useState<FindMatch[]>([]);
  const [findActiveIdx, setFindActiveIdx] = useState(0);
  const [findLoading, setFindLoading] = useState(false);
  // CMS-176: Permalink deep-link - pulses the target marker once, then clears.
  const [pulseTarget, setPulseTarget] = useState(false);
  // Annotations v2 - mark captured (rect/draw/stamp) but awaiting the optional
  // "why this annotation" note before saving.
  const [pendingMark, setPendingMark] = useState<{
    type: AnnoTool;
    geometry: RectGeom | DrawGeom | StampGeom | LineGeom | DocLinkGeom;
    anchor: { x: number; y: number };
    x?: number; y?: number;
    color: string;
  } | null>(null);
  // Annotations v2 - reply threads + note editing state.
  const [expandedReplies, setExpandedReplies] = useState<Set<number>>(new Set());
  const [replyDrafts, setReplyDrafts] = useState<Record<number, string>>({});
  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  // Transient drag state for rectangle tools and freehand drawing.
  const [dragRect, setDragRect] = useState<{ start: { x: number; y: number }; cur: { x: number; y: number } } | null>(null);
  const [drawPts, setDrawPts] = useState<{ x: number; y: number }[] | null>(null);
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [expandedRefCards, setExpandedRefCards] = useState<Set<number>>(new Set());
  const viewerRef = useRef<HTMLDivElement>(null);
  // Collapsed unless this asset already has annotations; user can still toggle.
  const [railOpen, setRailOpen] = useState((asset.annotation_count ?? 0) > 0);
  const [annListOpen, setAnnListOpen] = useState((asset.annotation_count ?? 0) > 0);
  const railTouched = useRef(false);
  const openRail = () => { railTouched.current = true; setRailOpen(true); };
  const closeRail = () => { railTouched.current = true; setRailOpen(false); };

  // Document collaboration gate + brand/molecule for claim picker scope.
  // Shares the React Query cache with the document detail page / Asset Page View.
  const docMetaQ = useQuery({
    queryKey: ["document", asset.document_id],
    queryFn: () => apiFetch<{
      canAnnotate: boolean;
      isLocked: boolean;
      document: { brand_id: number | null; molecule_id: number | null };
    }>(`/api/documents/${asset.document_id}`),
    enabled: !source,
  });
  const canAnnotateDoc = source ? source.canAnnotate : docMetaQ.data?.canAnnotate !== false && !docMetaQ.data?.isLocked;

  // Fit-page support: track the scrollable viewer's size and the PDF page's
  // natural (scale=1) dimensions, then compute the scale that fits the whole
  // page inside the viewing area.
  const [viewerSize, setViewerSize] = useState<{ w: number; h: number } | null>(null);
  const [pageDims, setPageDims] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = viewerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) setViewerSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fitScale = useMemo(() => {
    if (!viewerSize || !pageDims || pageDims.w <= 0 || pageDims.h <= 0) return 1;
    // p-4 padding on the viewer -> leave a small margin so the page never clips.
    return Math.max(0.1, Math.min((viewerSize.w - 48) / pageDims.w, (viewerSize.h - 48) / pageDims.h));
  }, [viewerSize, pageDims]);

  // HTML pages scroll inside their frame and reflow with its width, so marks
  // placed on the frame drift off the content. The page is laid out at the
  // web-capture window size and only scaled to fit (no reflow when the rail
  // opens), and a captured page reports its full size and scroll position
  // (services/webCapture/viewerHelper.ts) so marks are stored and drawn in
  // page coordinates. A page that never reports (uploaded HTML, older
  // captures) keeps the frame-sized default.
  const htmlFrameRef = useRef<HTMLIFrameElement>(null);
  const frameW = source?.htmlWidth ?? HTML_W;
  // An email (a source) is shown whole, like an inbox shows it: its frame grows to the height the page
  // reports, starting short so the reported height is the email's own. A captured web page keeps a
  // fixed window it scrolls inside.
  const [htmlView, setHtmlView] = useState<HtmlView>({ sx: 0, sy: 0, w: frameW, h: source ? 400 : HTML_H });
  const [htmlReported, setHtmlReported] = useState(false); // the page has said where it is
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== htmlFrameRef.current?.contentWindow || e.data?.type !== "sciagen-capture-view") return;
      // The page is untrusted: keep only sane numbers.
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, 0), 1e6) : 0);
      setHtmlView({ sx: n(e.data.sx), sy: n(e.data.sy), w: n(e.data.w) || frameW, h: n(e.data.h) || HTML_H });
      setHtmlReported(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  const frameH = source ? Math.min(Math.max(htmlView.h, 200), 20000) : HTML_H;
  const htmlScale = viewerSize ? Math.min(1, Math.max(0.1, (viewerSize.w - 48) / frameW)) : 1;
  const postToHtml = (msg: { type: string; [k: string]: unknown }) => htmlFrameRef.current?.contentWindow?.postMessage(msg, "*");

  // CMS-176: Permalink deep-link - scroll the target point into view and
  // pulse its marker once the page has had a frame to render/size.
  useEffect(() => {
    if (!targetPoint) return;
    setPulseTarget(true);
    const hideTimer = window.setTimeout(() => setPulseTarget(false), 2500);
    const raf = requestAnimationFrame(() => {
      if (isHtml) {
        // The page scrolls inside its frame: it centres the point itself,
        // once loaded. Sent when it first reports (this effect runs again then).
        if (htmlReported) postToHtml({ type: "sciagen-scroll-to", nx: targetPoint.x, ny: targetPoint.y });
        return;
      }
      const inner = viewerRef.current?.querySelector("[data-viewer-content='1']") as HTMLElement | null;
      const container = viewerRef.current;
      if (!inner || !container) return;
      container.scrollTo({
        left: Math.max(0, targetPoint.x * inner.offsetWidth - container.clientWidth / 2),
        top: Math.max(0, targetPoint.y * inner.offsetHeight - container.clientHeight / 2),
        behavior: "smooth",
      });
    });
    return () => { window.clearTimeout(hideTimer); cancelAnimationFrame(raf); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetPoint, pageNum, zoomIdx, fitPage, htmlReported]);

  const category: AssetCategory = categorizeAsset(asset.file_name, asset.mime_type);
  const isPdf       = category === "pdf";
  const isImage     = category === "image";
  const isVideo     = category === "video";
  const isAudio     = category === "audio";
  const isOffice    = category === "presentation" || category === "document" || category === "spreadsheet";
  const isTier3     = category === "adobe" || category === "archive" || category === "metadata" || category === "other";
  const isHtml      = category === "html";
  const isLocked    = asset.is_locked === 1;

  // Tier 2 (Office) - we render the converted PDF when conversion is done.
  // The streaming endpoint already picks the right variant; for the PDF
  // renderer we just point at /file.
  const officeConverted = isOffice && asset.conversion_status === "completed";
  const renderAsPdf = isPdf || officeConverted;
  const supportsSpatialAnnotations = renderAsPdf || isImage || isHtml;
  const supportsAnnotations = supportsSpatialAnnotations || isVideo; // Step 17: video gets time-coded annotations

  const fileUrl = source?.fileUrl ?? `/api/assets/${asset.id}/file`;
  const originalUrl = `/api/assets/${asset.id}/file?variant=original`;

  const annKey = source?.queryKey ?? ["asset", asset.id, "annotations"];
  const annotationsUrl = source?.annotationsUrl ?? `/api/assets/${asset.id}/annotations`;
  const annotationUrl = (id: number) => source?.annotationUrl(id) ?? `/api/annotations/${id}`;
  const annotationsQ = useQuery({
    queryKey: annKey,
    queryFn: () => apiFetch<AnnotationRow[]>(annotationsUrl),
    enabled: supportsAnnotations,
  });

  useEffect(() => {
    if (railTouched.current || !annotationsQ.isSuccess) return;
    const has = (annotationsQ.data?.length ?? 0) > 0;
    setRailOpen(has);
    setAnnListOpen(has);
  }, [annotationsQ.isSuccess, annotationsQ.data]);

  const createMut = useMutation({
    mutationFn: (payload: {
      x?: number; y?: number; page?: number; comment?: string;
      timestamp_seconds?: number; time_range_end_seconds?: number;
      annotation_type?: AnnoTool;
      geometry_json?: RectGeom | DrawGeom | StampGeom | LineGeom | DocLinkGeom;
      color?: string;
    }) =>
      apiFetch<AnnotationRow>(annotationsUrl, {
        method: "POST", body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: annKey });
      if (!source) qc.invalidateQueries({ queryKey: ["document", asset.document_id, "assets"] });
      setPendingPin(null); setPendingComment(""); setPendingMark(null);
      setRailOpen(true);
      setAnnListOpen(true);
    },
    onError: (e: Error) => toast({ title: "Could not save annotation", description: e.message, variant: "destructive" }),
  });
  const replyMut = useMutation({
    mutationFn: ({ annotationId, body }: { annotationId: number; body: string }) =>
      apiFetch<ReplyRow>(source?.repliesUrl(annotationId) ?? `/api/annotations/${annotationId}/replies`, {
        method: "POST", body: JSON.stringify({ body }),
      }),
    onSuccess: (_r, vars) => {
      qc.invalidateQueries({ queryKey: annKey });
      setReplyDrafts((d) => ({ ...d, [vars.annotationId]: "" }));
    },
    onError: (e: Error) => toast({ title: "Could not post reply", description: e.message, variant: "destructive" }),
  });
  const deleteReplyMut = useMutation({
    mutationFn: (id: number) => apiFetch<unknown>(source?.replyUrl(id) ?? `/api/annotation-replies/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: annKey }),
    onError: (e: Error) => toast({ title: "Delete failed", description: e.message, variant: "destructive" }),
  });
  const patchMut = useMutation({
    mutationFn: ({ id, body }: { id: number; body: Partial<Pick<AnnotationRow, "comment" | "status">> }) =>
      apiFetch<AnnotationRow>(annotationUrl(id), { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: annKey }),
    onError: (e: Error) => toast({ title: "Update failed", description: e.message, variant: "destructive" }),
  });
  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch<unknown>(annotationUrl(id), { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: annKey });
      if (!source) qc.invalidateQueries({ queryKey: ["document", asset.document_id, "assets"] });
    },
    onError: (e: Error) => toast({ title: "Delete failed", description: e.message, variant: "destructive" }),
  });

  // Claim anchors - placemarks binding approved claims to page regions.
  const anchorsQ = useQuery({
    queryKey: ["document", asset.document_id, "claim-anchors", asset.id],
    queryFn: () => apiFetch<ClaimAnchorRow[]>(`/api/documents/${asset.document_id}/claim-anchors?asset_id=${asset.id}`),
    enabled: !source && (renderAsPdf || isImage),
  });
  const createAnchorMut = useMutation({
    mutationFn: (payload: { page: number; geometry_json: RectGeom & { kind: "rect" }; claim_id: number }) =>
      apiFetch<ClaimAnchorRow>(`/api/documents/${asset.document_id}/claim-anchors`, {
        method: "POST",
        body: JSON.stringify({ asset_id: asset.id, ...payload }),
      }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["document", asset.document_id, "claim-anchors"] });
      qc.invalidateQueries({ queryKey: ["document", asset.document_id, "claims"] });
      setPendingClaimRect(null);
      const extras = (r as unknown as { auto_linked_safety_claims?: unknown[] }).auto_linked_safety_claims ?? [];
      toast({
        title: "Claim anchored",
        description: extras.length ? `Fair Balance: ${extras.length} paired safety claim(s) auto-linked to the document.` : undefined,
      });
    },
    onError: (e: Error) => {
      setPendingClaimRect(null);
      const payload = (e as Error & { payload?: { error?: string; detail?: string } }).payload;
      const detail = payload?.detail ? ` — ${payload.detail}` : "";
      toast({
        title: "Could not anchor claim",
        description: `${e.message}${detail}`,
        variant: "destructive",
      });
    },
  });
  const deleteAnchorMut = useMutation({
    mutationFn: (id: number) => apiFetch<unknown>(`/api/claim-anchors/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["document", asset.document_id, "claim-anchors"] }),
    onError: (e: Error) => toast({ title: "Delete failed", description: e.message, variant: "destructive" }),
  });
  const anchorsForPage = useMemo(
    () => (anchorsQ.data ?? []).filter((a) => a.page === pageNum),
    [anchorsQ.data, pageNum],
  );

  const annotationsForPage = useMemo(
    () => (annotationsQ.data ?? []).filter((a) => a.page === pageNum && a.timestamp_seconds === null),
    [annotationsQ.data, pageNum],
  );
  // Step 17: video timed annotations (separate from spatial pins).
  const videoAnnotations = useMemo(
    () => (annotationsQ.data ?? []).filter((a) => a.timestamp_seconds !== null),
    [annotationsQ.data],
  );
  const [videoSeekRequest, setVideoSeekRequest] = useState<{ id: number; ts: number } | null>(null);

  // Normalized 0..1 point on the page content, or null when outside it.
  function pagePoint(e: { clientX: number; clientY: number }): { x: number; y: number } | null {
    const inner = viewerRef.current?.querySelector("[data-viewer-content='1']") as HTMLElement | null;
    if (!inner) return null;
    const rect = inner.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }
  const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

  // CMS-176: Find in Document - search every page's cached text (extracting +
  // caching any page not yet visited), across the whole document, not just
  // the current page. Matches on other pages are simply invisible until
  // navigated to - by design, same as any single-page-at-a-time viewer.
  async function runFind(query: string) {
    const q = query.trim().toLowerCase();
    if (!q || !pdfProxy) { setFindMatches([]); setFindActiveIdx(0); return; }
    setFindLoading(true);
    try {
      const all: FindMatch[] = [];
      for (let p = 1; p <= numPages; p++) {
        let items = pageTextCacheRef.current.get(p);
        if (!items) {
          items = await extractPageText(pdfProxy, p);
          pageTextCacheRef.current.set(p, items);
        }
        for (const it of items) {
          if (it.str.toLowerCase().includes(q)) all.push({ page: p, rect: it.rect, str: it.str });
        }
      }
      setFindMatches(all);
      setFindActiveIdx(0);
      if (all.length > 0) setPageNum(all[0].page);
    } finally {
      setFindLoading(false);
    }
  }

  // Debounced live search - 400ms after the user stops typing.
  useEffect(() => {
    if (!findOpen) return;
    const t = window.setTimeout(() => { void runFind(findQuery); }, 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findQuery, findOpen, pdfProxy]);

  function goToMatch(idx: number) {
    if (findMatches.length === 0) return;
    const n = ((idx % findMatches.length) + findMatches.length) % findMatches.length;
    setFindActiveIdx(n);
    setPageNum(findMatches[n].page);
  }

  const toolsEnabled = !isLocked && supportsAnnotations && !isVideo && canAnnotateDoc;

  function handleViewerClick(e: React.MouseEvent<HTMLDivElement>) {
    if (!toolsEnabled || !activeTool) return;
    if (activeTool === "comment" || activeTool === "sticky" || activeTool === "anchor") {
      if (pendingPin || pendingMark) return;
      const p = pagePoint(e);
      if (!p) return;
      setPendingPin({ ...p, tool: activeTool });
      setPendingComment("");
      return;
    }
    if (activeTool === "stamp") {
      const p = pagePoint(e);
      if (!p || createMut.isPending || pendingMark) return;
      // Annotations v2 - capture the mark, then ask for the optional note.
      setPendingMark({
        type: "stamp", geometry: { label: stampLabel }, anchor: p,
        x: p.x, y: p.y, color: markColor,
      });
      setPendingComment("");
    }
    if (activeTool === "permalink") {
      // CMS-176: one-click create-and-copy - no popup, unlike comment/anchor.
      const p = pagePoint(e);
      if (!p || createMut.isPending) return;
      createMut.mutate(
        { annotation_type: "permalink", x: p.x, y: p.y, page: pageNum, comment: "" },
        {
          onSuccess: async () => {
            const url = (source?.permalinkUrl?.(pageNum, p.x, p.y) ?? buildPermalinkUrl(asset.id, pageNum, p.x, p.y));
            const copied = await copyToClipboard(url);
            toast({
              title: copied ? "Permalink copied" : "Permalink created",
              description: copied ? url : "Couldn't copy automatically - open it from the annotation rail.",
            });
          },
        },
      );
      return;
    }
    if (activeTool === "document_link") {
      // CMS-176: capture the click position, then open the target picker -
      // the annotation is only created once a document is picked.
      if (pendingDocLink || createMut.isPending) return;
      const p = pagePoint(e);
      if (!p) return;
      setPendingDocLink(p);
      return;
    }
    // Rect/draw/line tools create on mouseup, not click.
  }

  function handleViewerMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    if (!toolsEnabled || !activeTool || e.button !== 0) return;
    const isRectTool = activeTool === "highlight" || activeTool === "underline" || activeTool === "strikethrough" || activeTool === "claim";
    // Line reuses dragRect's start/cur pair as its two endpoints rather than
    // a rect's corner+size - handleViewerMouseUp branches on activeTool.
    if (!isRectTool && activeTool !== "drawing" && activeTool !== "line") return;
    const p = pagePoint(e);
    if (!p) return;
    e.preventDefault(); // avoid text/image selection while dragging
    if (isRectTool || activeTool === "line") setDragRect({ start: p, cur: p });
    else setDrawPts([p]);
  }

  function handleViewerMouseMove(e: React.MouseEvent<HTMLDivElement>) {
    if (dragRect) {
      const inner = viewerRef.current?.querySelector("[data-viewer-content='1']") as HTMLElement | null;
      if (!inner) return;
      const rect = inner.getBoundingClientRect();
      setDragRect({ ...dragRect, cur: {
        x: clamp01((e.clientX - rect.left) / rect.width),
        y: clamp01((e.clientY - rect.top) / rect.height),
      }});
    } else if (drawPts) {
      const inner = viewerRef.current?.querySelector("[data-viewer-content='1']") as HTMLElement | null;
      if (!inner) return;
      const rect = inner.getBoundingClientRect();
      const p = {
        x: clamp01((e.clientX - rect.left) / rect.width),
        y: clamp01((e.clientY - rect.top) / rect.height),
      };
      setDrawPts((pts) => {
        if (!pts || pts.length >= 2000) return pts;
        const last = pts[pts.length - 1];
        // Skip sub-pixel jitter to keep paths compact.
        if (Math.abs(p.x - last.x) < 0.002 && Math.abs(p.y - last.y) < 0.002) return pts;
        return [...pts, p];
      });
    }
  }

  function handleViewerMouseUp() {
    if (dragRect && activeTool === "line") {
      const { start, cur } = dragRect;
      setDragRect(null);
      const len = Math.hypot(cur.x - start.x, cur.y - start.y);
      if (len > 0.004 && !createMut.isPending && !pendingMark) {
        setPendingMark({
          type: "line", geometry: { x1: start.x, y1: start.y, x2: cur.x, y2: cur.y },
          anchor: { x: (start.x + cur.x) / 2, y: (start.y + cur.y) / 2 }, color: markColor,
        });
        setPendingComment("");
      }
    } else if (dragRect) {
      const x = Math.min(dragRect.start.x, dragRect.cur.x);
      const y = Math.min(dragRect.start.y, dragRect.cur.y);
      const w = Math.abs(dragRect.cur.x - dragRect.start.x);
      const h = Math.abs(dragRect.cur.y - dragRect.start.y);
      setDragRect(null);
      if (w > 0.004 && h > 0.004 && activeTool && !createMut.isPending && !pendingMark) {
        if (activeTool === "claim") {
          // Open the claim picker; the anchor is created after a claim is picked.
          setPendingClaimRect({ x, y, w, h });
        } else {
          // Annotations v2 - capture the mark, then ask for the optional note.
          setPendingMark({
            type: activeTool as AnnoTool, geometry: { x, y, w, h },
            anchor: { x: Math.min(1, x + w), y }, color: markColor,
          });
          setPendingComment("");
        }
      }
    } else if (drawPts) {
      const pts = drawPts;
      setDrawPts(null);
      if (pts.length >= 2 && !createMut.isPending && !pendingMark) {
        const last = pts[pts.length - 1];
        setPendingMark({
          type: "drawing", geometry: { points: pts },
          anchor: { x: last.x, y: last.y }, color: markColor,
        });
        setPendingComment("");
      }
    }
  }

  // CMS-176: Select vs. Grab & Pan - window-level listeners write
  // scrollLeft/scrollTop directly (imperative DOM writes, not React state) so
  // a drag doesn't force a re-render per pixel moved.
  function startPan(e: React.MouseEvent<HTMLDivElement>) {
    if (viewMode !== "pan" || e.button !== 0) return;
    const el = viewerRef.current;
    if (!el) return;
    e.preventDefault();
    panSessionRef.current = { startX: e.clientX, startY: e.clientY, scrollLeft: el.scrollLeft, scrollTop: el.scrollTop };
    setIsPanning(true);
    const onMove = (ev: MouseEvent) => {
      const s = panSessionRef.current;
      if (!s) return;
      el.scrollLeft = s.scrollLeft - (ev.clientX - s.startX);
      el.scrollTop = s.scrollTop - (ev.clientY - s.startY);
    };
    const onUp = () => {
      panSessionRef.current = null;
      setIsPanning(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  // Mutual exclusivity: picking a tool always returns to Select mode.
  function pickTool(tool: ViewerTool) {
    setActiveTool((t) => (t === tool ? null : tool));
    setViewMode("select");
    setPendingPin(null); setDragRect(null); setDrawPts(null); setPendingMark(null); setPendingDocLink(null);
  }
  // Mutual exclusivity: picking Pan always clears any active tool/in-progress mark.
  function pickViewMode(mode: "select" | "pan") {
    setViewMode(mode);
    if (mode === "pan") {
      setActiveTool(null);
      setPendingPin(null); setDragRect(null); setDrawPts(null); setPendingMark(null);
      setPendingClaimRect(null); setPendingDocLink(null);
    }
  }

  const zoom = fitPage ? fitScale : ZOOM_LEVELS[zoomIdx];
  // A flex item that is wider than a `justify-center` scroll container is
  // centered into negative horizontal space. The browser cannot scroll to
  // that negative area, which makes the left side of a high-zoom PDF appear
  // clipped. Keep pages centered while they fit, but anchor overflowing pages
  // at the scroll origin so both edges remain reachable.
  const previewOverflowsHorizontally = Boolean(
    !fitPage && viewerSize && (
      (renderAsPdf && pageDims && pageDims.w * zoom + 32 > viewerSize.w) ||
      // Images use an explicit width based on the viewer width below. They
      // need the same start anchoring as PDFs once that zoomed width exceeds
      // the viewport; otherwise flex centering hides the left edge at a
      // negative, unreachable scroll position.
      (isImage && (viewerSize.w - 48) * zoom + 32 > viewerSize.w)
    ),
  );
  const { Icon: CatIcon, tint: catTint } = styleFor(category, asset.file_name);

  function zoomStep(delta: -1 | 1) {
    if (fitPage) {
      setFitPage(false);
      setZoomIdx(Math.min(ZOOM_LEVELS.length - 1, Math.max(0, nearestZoomIdx(fitScale) + delta)));
      return;
    }
    setZoomIdx((i) => Math.min(ZOOM_LEVELS.length - 1, Math.max(0, i + delta)));
  }

  return (
    <div className={cn("flex-1 overflow-hidden flex min-h-0 relative", className)}>
      {/* Viewer */}
      <div className="flex flex-col overflow-hidden border-r bg-slate-100 flex-1 min-w-0 min-h-0">
        {/* Designer watermark banner - always visible when user is a designer */}
        {isDesigner && (
          <div className="flex items-center justify-center gap-2 px-3 py-1.5 bg-amber-100 border-b border-amber-300 text-amber-900 text-[11px] font-bold tracking-widest uppercase select-none">
            ! DRAFT - NOT FOR DISTRIBUTION
          </div>
        )}
        {/* Toolbar (only for paginated/zoomable/annotatable content) */}
        {(renderAsPdf || isImage || isHtml) && (
          <div className="flex items-center gap-2 px-3 py-2 border-b bg-white overflow-x-auto shrink-0">
            {renderAsPdf && (
              <>
                <Button size="sm" variant="ghost" onClick={() => setPageNum((p) => Math.max(1, p - 1))} disabled={pageNum <= 1}>
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <span className="text-xs">Page {pageNum} of {numPages}</span>
                <Button size="sm" variant="ghost" onClick={() => setPageNum((p) => Math.min(numPages, p + 1))} disabled={pageNum >= numPages}>
                  <ChevronRight className="h-4 w-4" />
                </Button>
                <div className="h-4 w-px bg-border mx-1" />
              </>
            )}
            {!isHtml && (
              <>
                <Button size="sm" variant="ghost" onClick={() => zoomStep(-1)} disabled={!fitPage && zoomIdx <= 0}>
                  <ZoomOut className="h-4 w-4" />
                </Button>
                <span className="text-xs w-12 text-center">{fitPage ? "Fit" : `${Math.round(zoom * 100)}%`}</span>
                <Button size="sm" variant="ghost" onClick={() => zoomStep(1)} disabled={!fitPage && zoomIdx >= ZOOM_LEVELS.length - 1}>
                  <ZoomIn className="h-4 w-4" />
                </Button>
                <Button
                  size="sm"
                  variant={fitPage ? "default" : "ghost"}
                  onClick={() => setFitPage((v) => !v)}
                  title="Fit whole page to window"
                  data-testid="button-fit-page"
                >
                  <Scan className="h-4 w-4" />
                </Button>
              </>
            )}
            {toolsEnabled && (
              <>
                <div className="h-4 w-px bg-border mx-1" />
                {/* CMS-176: Select vs. Grab & Pan - a navigation mode, independent
                    of the annotation tools; picking either clears any active tool. */}
                <div className="flex items-center gap-0.5 rounded-md border p-0.5" data-testid="view-mode-toggle">
                  <Button
                    size="sm"
                    variant={viewMode === "select" ? "default" : "ghost"}
                    className="h-7 px-2"
                    onClick={() => pickViewMode("select")}
                    title="Select"
                    data-testid="button-mode-select"
                  >
                    <MousePointer2 className="h-4 w-4" />
                  </Button>
                  <Button
                    size="sm"
                    variant={viewMode === "pan" ? "default" : "ghost"}
                    className="h-7 px-2"
                    onClick={() => pickViewMode("pan")}
                    title="Grab & Pan"
                    data-testid="button-mode-pan"
                  >
                    <Hand className="h-4 w-4" />
                  </Button>
                </div>
              </>
            )}
            {renderAsPdf && pdfProxy && (
              <Button
                size="sm"
                variant={findOpen ? "default" : "ghost"}
                onClick={() => setFindOpen((v) => !v)}
                title="Find in Document"
                data-testid="button-find-in-document"
              >
                <SearchIcon className="h-4 w-4" />
              </Button>
            )}
            <div className="flex-1" />
            {isLocked ? (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Lock className="h-3.5 w-3.5" /> Locked at approval
              </span>
            ) : toolsEnabled && (
              <div className="flex items-center gap-1 flex-wrap" data-testid="annotation-toolbar">
                {TOOL_DEFS.filter(({ tool }) => !source?.tools || source.tools.includes(tool)).map(({ tool, label, Icon }) => (
                  <Button
                    key={tool}
                    size="sm"
                    variant={activeTool === tool ? "default" : "ghost"}
                    onClick={() => pickTool(tool)}
                    title={label}
                    data-testid={`button-tool-${tool}`}
                  >
                    <Icon className="h-4 w-4" />
                  </Button>
                ))}
                {!source && (renderAsPdf || isImage) && (
                  <>
                    <div className="h-4 w-px bg-border mx-0.5" />
                    <Button
                      size="sm"
                      variant={activeTool === "claim" ? "default" : "ghost"}
                      className={cn(activeTool !== "claim" && "text-emerald-700 hover:text-emerald-800")}
                      onClick={() => pickTool("claim")}
                      title="Link Claim - drag a box over the claim text to bind an approved claim"
                      data-testid="button-tool-claim"
                    >
                      <Link2 className="h-4 w-4" />
                    </Button>
                  </>
                )}
                {activeTool === "stamp" && (
                  <select
                    className="h-8 text-xs border rounded px-1 bg-white"
                    value={stampLabel}
                    onChange={(e) => setStampLabel(e.target.value)}
                    data-testid="select-stamp-label"
                  >
                    {STAMP_PRESETS.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                )}
                {activeTool && !["comment", "claim", "anchor", "permalink", "document_link"].includes(activeTool) && (
                  <div className="flex items-center gap-1 ml-1" data-testid="color-picker">
                    {COLOR_PRESETS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={cn(
                          "h-5 w-5 rounded-full border-2",
                          markColor === c ? "border-slate-800 scale-110" : "border-transparent",
                        )}
                        style={{ backgroundColor: c }}
                        onClick={() => setMarkColor(c)}
                        title={c}
                        data-testid={`color-${c.slice(1)}`}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* CMS-176: Find in Document - expandable panel below the main toolbar */}
        {findOpen && renderAsPdf && (
          <div className="flex items-center gap-2 px-3 py-1.5 border-b bg-slate-50 shrink-0" data-testid="find-in-document-panel">
            <SearchIcon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <input
              type="text"
              autoFocus
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") goToMatch(findActiveIdx + (e.shiftKey ? -1 : 1));
                if (e.key === "Escape") setFindOpen(false);
              }}
              placeholder="Find in document…"
              className="h-7 flex-1 min-w-0 text-xs border rounded px-2 bg-white"
              data-testid="input-find-in-document"
            />
            <span className="text-[11px] text-muted-foreground shrink-0 w-16 text-center" data-testid="text-find-match-count">
              {findLoading ? "Searching…" : findMatches.length > 0 ? `${findActiveIdx + 1} of ${findMatches.length}` : findQuery.trim() ? "No matches" : ""}
            </span>
            <Button size="sm" variant="ghost" className="h-7 w-7 p-0" disabled={findMatches.length === 0}
              onClick={() => goToMatch(findActiveIdx - 1)} title="Previous match" data-testid="button-find-prev">
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button size="sm" variant="ghost" className="h-7 w-7 p-0" disabled={findMatches.length === 0}
              onClick={() => goToMatch(findActiveIdx + 1)} title="Next match" data-testid="button-find-next">
              <ChevronRight className="h-4 w-4" />
            </Button>
            <Button size="sm" variant="ghost" className="h-7 w-7 p-0"
              onClick={() => { setFindOpen(false); setFindQuery(""); setFindMatches([]); }} title="Close find" data-testid="button-find-close">
              <XIcon className="h-4 w-4" />
            </Button>
          </div>
        )}

        {/* Scrollable viewer */}
        <div
          ref={viewerRef}
          className={cn(
            "flex-1 overflow-auto flex items-start p-4",
            previewOverflowsHorizontally ? "justify-start" : "justify-center",
            viewMode === "pan" ? (isPanning ? "cursor-grabbing select-none" : "cursor-grab") : activeTool && toolsEnabled && "cursor-crosshair select-none",
          )}
          onClick={handleViewerClick}
          onMouseDown={(e) => { if (viewMode === "pan") { startPan(e); return; } handleViewerMouseDown(e); }}
          onMouseMove={handleViewerMouseMove}
          onMouseUp={handleViewerMouseUp}
          onMouseLeave={handleViewerMouseUp}
          data-testid="preview-viewer"
        >
          <div
            className={cn(
              "relative",
              // For annotatable content (PDF pages and images) the wrapper MUST
              // shrink-wrap the rendered content: annotation coordinates are
              // normalized against this element's rect, so its size has to track
              // the page/image exactly - never the viewer width. (A w-full
              // wrapper drifts pins horizontally on window resize / sidebar
              // collapse because the viewer resizes while the canvas doesn't.)
              renderAsPdf || isImage || isHtml ? "inline-block" : "inline-block w-full max-w-full",
            )}
            // HTML: the page plane inside the overlay is the coordinate space.
            data-viewer-content={isHtml ? undefined : "1"}
          >
            {/* F1: External-designer preview watermark - light gray diagonal
                repeated text over the preview area. Purely visual deterrent;
                the server independently blocks source downloads. */}
            {watermarkPreviews && (
              <div
                className="pointer-events-none absolute inset-0 z-10 overflow-hidden select-none"
                aria-hidden="true"
                data-testid="preview-watermark"
              >
                <div className="absolute -inset-1/2 flex flex-wrap items-center justify-center gap-x-16 gap-y-20 rotate-[-30deg]">
                  {Array.from({ length: 40 }).map((_, i) => (
                    <span key={i} className="text-2xl font-bold tracking-widest text-gray-400/30 whitespace-nowrap">
                      DRAFT - NOT FOR DISTRIBUTION
                    </span>
                  ))}
                </div>
              </div>
            )}
            {renderAsPdf && fileUrl && (
              <Document
                file={fileUrl}
                onLoadSuccess={(p) => { setNumPages(p.numPages); setPdfProxy(p); }}
                onLoadError={(e) => toast({ title: "PDF load error", description: e.message, variant: "destructive" })}
                loading={<div className="p-12 text-sm text-muted-foreground">Loading PDF…</div>}
              >
                <Page
                  pageNumber={pageNum}
                  scale={zoom}
                  onLoadSuccess={(p) => setPageDims({ w: p.originalWidth, h: p.originalHeight })}
                  renderAnnotationLayer={false}
                />
              </Document>
            )}
            {isImage && fileUrl && (
              <img
                src={fileUrl}
                alt={asset.file_name}
                style={fitPage
                  ? { maxWidth: viewerSize ? viewerSize.w - 48 : "100%", maxHeight: viewerSize ? viewerSize.h - 48 : "75vh", width: "auto" }
                  // Non-fit zoom: explicit pixel width derived from the live
                  // viewer size (kept fresh by the ResizeObserver above). A
                  // percentage width can't be used here - the shrink-wrapped
                  // annotation wrapper's width depends on this image, so a %
                  // would be cyclic. No max-height: the img box must equal the
                  // drawn image exactly or pins drift vertically.
                  : { width: viewerSize ? `${Math.max(1, (viewerSize.w - 48) * zoom)}px` : `${zoom * 100}vw`, maxWidth: "none" }}
                className="block object-contain"
              />
            )}
            {isVideo && fileUrl && (
              <VideoPlayer
                src={fileUrl}
                annotations={videoAnnotations.map((a) => ({
                  id: a.id,
                  timestamp_seconds: a.timestamp_seconds,
                  time_range_end_seconds: a.time_range_end_seconds,
                  comment: a.comment,
                  status: a.status,
                  author_name: a.author_name,
                  x: a.x,
                  y: a.y,
                }))}
                canAnnotate={!isLocked && canAnnotateDoc}
                highlightId={highlightId}
                seekRequest={videoSeekRequest}
                onSeekHandled={() => setVideoSeekRequest(null)}
                isCreating={createMut.isPending}
                onCreate={async ({ timestamp_seconds, x, y, comment }) => {
                  await createMut.mutateAsync({ timestamp_seconds, x, y, comment });
                }}
              />
            )}
            {isAudio && fileUrl && (
              <div className="flex flex-col items-center gap-4 p-12 bg-white rounded border w-full max-w-xl mx-auto" data-testid="preview-audio-card">
                <div className={cn("h-32 w-32 rounded-full flex items-center justify-center", catTint)}>
                  <CatIcon className="h-16 w-16" />
                </div>
                <div className="text-center">
                  <p className="font-medium text-sm">{asset.file_name}</p>
                  <p className="text-xs text-muted-foreground">{humanizeBytes(asset.file_size)}</p>
                </div>
                <audio src={fileUrl} controls preload="metadata" className="w-full" data-testid="preview-audio">
                  Your browser does not support HTML5 audio.
                </audio>
              </div>
            )}
            {isHtml && fileUrl && (
              <div
                className="relative bg-white rounded ring-1 ring-border overflow-hidden"
                style={{ width: frameW * htmlScale, height: frameH * htmlScale }}
                data-testid="preview-html"
              >
                <iframe
                  ref={htmlFrameRef}
                  src={fileUrl}
                  title={asset.file_name}
                  className="absolute left-0 top-0 border-0 origin-top-left"
                  style={{ width: frameW, height: frameH, transform: `scale(${htmlScale})` }}
                  sandbox="allow-scripts"
                />
              </div>
            )}

            {/* Office in non-completed state - show a friendly fallback inside the viewer */}
            {isOffice && !officeConverted && (
              <div className="flex flex-col items-center gap-4 p-12 bg-white rounded border max-w-md mx-auto text-center" data-testid="preview-office-fallback">
                <div className={cn("h-20 w-20 rounded flex items-center justify-center", catTint)}>
                  <CatIcon className="h-10 w-10" />
                </div>
                <div>
                  <p className="font-medium text-sm">{asset.file_name}</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {asset.conversion_status === "pending" && "Converting to PDF - refresh in a few seconds…"}
                    {asset.conversion_status === "failed" && "PDF conversion failed. Download the original to view."}
                    {asset.conversion_status === "unavailable" && "PDF conversion not available in this environment - download to view."}
                  </p>
                </div>
                {originalUrl && !isDesigner && (
                  <a href={originalUrl} download={asset.file_name}>
                    <Button size="sm" variant="default">
                      <Download className="h-3.5 w-3.5 mr-1.5" /> Download original
                    </Button>
                  </a>
                )}
              </div>
            )}

            {/* Tier 3 - download-only metadata card */}
            {isTier3 && (
              <div className="flex flex-col items-center gap-4 p-12 bg-white rounded border max-w-md mx-auto text-center" data-testid="preview-tier3-card">
                <div className={cn("h-24 w-24 rounded flex items-center justify-center", catTint)}>
                  <CatIcon className="h-12 w-12" />
                </div>
                <div className="space-y-1 w-full">
                  <p className="font-medium text-base truncate">{asset.file_name}</p>
                  <p className="text-xs text-muted-foreground">{tier3Description(category, asset.file_name)}</p>
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs w-full text-left mt-2">
                  <dt className="text-muted-foreground">Size</dt>
                  <dd>{humanizeBytes(asset.file_size)}</dd>
                  <dt className="text-muted-foreground">Version</dt>
                  <dd>v{asset.version_major}.{asset.version_minor}</dd>
                  <dt className="text-muted-foreground">Uploaded by</dt>
                  <dd className="truncate">{asset.uploaded_by_name ?? "?"}</dd>
                  <dt className="text-muted-foreground">Uploaded at</dt>
                  <dd>{new Date(asset.uploaded_at).toLocaleString()}</dd>
                </dl>
                {originalUrl && !isDesigner && (
                  <a href={originalUrl} download={asset.file_name} className="w-full">
                    <Button size="sm" variant="default" className="w-full">
                      <Download className="h-4 w-4 mr-1.5" /> Download
                    </Button>
                  </a>
                )}
                <p className="text-[11px] text-muted-foreground italic flex items-center gap-1">
                  <Info className="h-3 w-3" /> This file type cannot be previewed inline.
                </p>
              </div>
            )}

            {/* Annotation overlay - only for spatial annotation targets. All marks
                use normalized 0..1 coords rendered as percentages, so they
                stay glued to page content at any zoom level. */}
            {supportsSpatialAnnotations && (
              <HtmlPagePlane
                enabled={isHtml}
                view={htmlView}
                scale={htmlScale}
                // With a tool picked the overlay takes the mouse, so pass the wheel on to the page.
                onWheel={(e) => postToHtml({ type: "sciagen-scroll-by", dx: e.deltaX, dy: e.deltaY })}
              >
              <div className={cn(
                "absolute inset-0 z-20",
                activeTool && toolsEnabled ? "pointer-events-auto" : "pointer-events-none",
              )}>
                {/* Drawing paths - one SVG stretched over the page; percentage
                    viewBox + non-scaling stroke keeps line width constant. */}
                <svg
                  className="absolute inset-0 h-full w-full"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                >
                  {annotationsForPage
                    .filter((a) => normType(a.annotation_type) === "drawing")
                    .map((a) => {
                      const g = parseGeom<DrawGeom>(a.geometry_json);
                      if (!g || g.points.length < 2) return null;
                      return (
                        <polyline
                          key={a.id}
                          points={g.points.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
                          fill="none"
                          stroke={a.color ?? DEFAULT_COLOR}
                          strokeWidth={highlightId === a.id ? 4 : 2.5}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          vectorEffect="non-scaling-stroke"
                          opacity={a.status === "open" ? 0.95 : 0.5}
                          data-testid={`drawing-${a.id}`}
                        />
                      );
                    })}
                  {drawPts && drawPts.length >= 2 && (
                    <polyline
                      points={drawPts.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
                      fill="none" stroke={markColor} strokeWidth={2.5}
                      strokeLinecap="round" strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {/* CMS-176: Line tool - saved lines + in-progress drag preview */}
                  {annotationsForPage
                    .filter((a) => normType(a.annotation_type) === "line")
                    .map((a) => {
                      const g = parseGeom<LineGeom>(a.geometry_json);
                      if (!g) return null;
                      return (
                        <line
                          key={a.id}
                          x1={g.x1 * 100} y1={g.y1 * 100} x2={g.x2 * 100} y2={g.y2 * 100}
                          stroke={a.color ?? DEFAULT_COLOR}
                          strokeWidth={highlightId === a.id ? 4 : 2.5}
                          strokeLinecap="round"
                          vectorEffect="non-scaling-stroke"
                          opacity={a.status === "open" ? 0.95 : 0.5}
                          data-testid={`line-${a.id}`}
                        />
                      );
                    })}
                  {dragRect && activeTool === "line" && (
                    <line
                      x1={dragRect.start.x * 100} y1={dragRect.start.y * 100}
                      x2={dragRect.cur.x * 100} y2={dragRect.cur.y * 100}
                      stroke={markColor} strokeWidth={2.5} strokeDasharray="4 3"
                      strokeLinecap="round" vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {/* CMS-176: Find in Document - match highlights, current page only */}
                  {findMatches
                    .map((m, i) => ({ m, i }))
                    .filter(({ m }) => m.page === pageNum)
                    .map(({ m, i }) => (
                      <rect
                        key={i}
                        x={m.rect.x * 100} y={m.rect.y * 100}
                        width={Math.max(m.rect.w, 0.002) * 100} height={Math.max(m.rect.h, 0.002) * 100}
                        fill={i === findActiveIdx ? "#f97316" : "#facc15"}
                        opacity={i === findActiveIdx ? 0.55 : 0.35}
                        data-testid={`find-match-${i}`}
                      />
                    ))}
                </svg>
                {/* Rect marks: highlight / underline / strikethrough */}
                {annotationsForPage.map((a) => {
                  const t = normType(a.annotation_type);
                  if (t !== "highlight" && t !== "underline" && t !== "strikethrough") return null;
                  const g = parseGeom<RectGeom>(a.geometry_json);
                  if (!g) return null;
                  const color = a.color ?? DEFAULT_COLOR;
                  const dim = a.status !== "open";
                  const base = {
                    left: `${g.x * 100}%`,
                    width: `${g.w * 100}%`,
                  };
                  return (
                    <div
                      key={a.id}
                      className={cn("absolute pointer-events-auto", highlightId === a.id && "ring-2 ring-blue-400")}
                      style={
                        t === "highlight"
                          ? { ...base, top: `${g.y * 100}%`, height: `${g.h * 100}%`, backgroundColor: color, opacity: dim ? 0.15 : 0.35 }
                          : t === "underline"
                            ? { ...base, top: `${(g.y + g.h) * 100}%`, height: 0, borderBottom: `2px solid ${color}`, opacity: dim ? 0.4 : 0.9 }
                            : { ...base, top: `${(g.y + g.h / 2) * 100}%`, height: 0, borderBottom: `2px solid ${color}`, opacity: dim ? 0.4 : 0.9 }
                      }
                      title={a.comment || annoSummary(a)}
                      data-testid={`mark-${a.id}`}
                    />
                  );
                })}
                {/* In-progress rect drag preview */}
                {dragRect && activeTool && (() => {
                  const x = Math.min(dragRect.start.x, dragRect.cur.x);
                  const y = Math.min(dragRect.start.y, dragRect.cur.y);
                  const w = Math.abs(dragRect.cur.x - dragRect.start.x);
                  const h = Math.abs(dragRect.cur.y - dragRect.start.y);
                  const isClaim = activeTool === "claim";
                  return (
                    <div
                      className="absolute border border-dashed"
                      style={{
                        left: `${x * 100}%`, top: `${y * 100}%`,
                        width: `${w * 100}%`, height: `${h * 100}%`,
                        borderColor: isClaim ? "#059669" : markColor,
                        backgroundColor: isClaim ? "#05966922" : activeTool === "highlight" ? markColor : "transparent",
                        opacity: activeTool === "highlight" ? 0.3 : 0.9,
                      }}
                    />
                  );
                })()}
                {/* Claim anchors - inline emerald highlights with a margin marker.
                    Clicking an anchor highlights + scrolls to its card in the
                    Claims panel (two-way navigation). */}
                {anchorsForPage.map((a) => {
                  const g = parseGeom<RectGeom>(a.geometry_json);
                  if (!g) return null;
                  return (
                    <div key={`anchor-wrap-${a.id}`}>
                      {/* Margin marker at the anchor's vertical position */}
                      <div
                        className="absolute pointer-events-none w-1 rounded-r bg-emerald-600"
                        style={{ left: 0, top: `${g.y * 100}%`, height: `${Math.max(g.h, 0.01) * 100}%` }}
                        data-testid={`claim-anchor-marker-${a.id}`}
                      />
                      <div
                        className={cn(
                          "absolute pointer-events-auto border-2 border-emerald-600/80 bg-emerald-400/15 rounded-sm cursor-pointer hover:bg-emerald-400/25",
                          highlightId === -a.id && "ring-2 ring-emerald-400",
                        )}
                        style={{
                          left: `${g.x * 100}%`, top: `${g.y * 100}%`,
                          width: `${g.w * 100}%`, height: `${g.h * 100}%`,
                        }}
                        title={`Claim: ${a.claim_text}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setRailOpen(true);
                          setHighlightId(-a.id);
                          window.setTimeout(() => {
                            document.getElementById(`claim-card-${a.id}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                          }, 50);
                          setTimeout(() => setHighlightId((v) => (v === -a.id ? null : v)), 2500);
                        }}
                        data-testid={`claim-anchor-${a.id}`}
                      >
                        <span className="absolute -top-2.5 -left-2.5 h-5 w-5 rounded-full bg-emerald-600 text-white flex items-center justify-center shadow">
                          <ShieldCheck className="h-3 w-3" />
                        </span>
                      </div>
                    </div>
                  );
                })}
                {/* Pending claim rect (awaiting picker) */}
                {pendingClaimRect && (
                  <div
                    className="absolute border-2 border-dashed border-emerald-600 bg-emerald-400/10"
                    style={{
                      left: `${pendingClaimRect.x * 100}%`, top: `${pendingClaimRect.y * 100}%`,
                      width: `${pendingClaimRect.w * 100}%`, height: `${pendingClaimRect.h * 100}%`,
                    }}
                  />
                )}
                {/* Stamps */}
                {annotationsForPage.map((a) => {
                  if (normType(a.annotation_type) !== "stamp") return null;
                  const g = parseGeom<StampGeom>(a.geometry_json);
                  const color = a.color ?? DEFAULT_COLOR;
                  return (
                    <div
                      key={a.id}
                      className={cn(
                        "absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto px-2 py-0.5 rounded border-2 font-bold uppercase tracking-wider text-[11px] bg-white/80 shadow",
                        highlightId === a.id && "ring-2 ring-blue-400",
                        a.status !== "open" && "opacity-50",
                      )}
                      style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%`, borderColor: color, color }}
                      title={a.comment || annoSummary(a)}
                      data-testid={`stamp-${a.id}`}
                    >
                      {g?.label ?? "Stamp"}
                    </div>
                  );
                })}
                {/* Sticky notes - colored note squares dropped at a point */}
                {annotationsForPage.map((a) => {
                  if (normType(a.annotation_type) !== "sticky") return null;
                  const color = a.color ?? DEFAULT_COLOR;
                  return (
                    <div
                      key={a.id}
                      className={cn(
                        "absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto h-7 w-7 rounded-sm shadow-md border border-black/10 flex items-center justify-center",
                        highlightId === a.id && "ring-2 ring-blue-400 scale-110",
                        a.status !== "open" && "opacity-50",
                      )}
                      style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%`, backgroundColor: color }}
                      title={a.comment || "Sticky note"}
                      data-testid={`sticky-${a.id}`}
                    >
                      <StickyNote className="h-4 w-4 text-black/60" />
                    </div>
                  );
                })}
                {/* CMS-176: Anchor - generic named bookmark, point placement */}
                {annotationsForPage.map((a) => {
                  if (normType(a.annotation_type) !== "anchor") return null;
                  return (
                    <div
                      key={a.id}
                      className={cn(
                        "absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto h-6 w-6 rounded-full bg-violet-600 ring-2 ring-violet-200 shadow flex items-center justify-center",
                        highlightId === a.id && "scale-125 transition-transform",
                        a.status !== "open" && "opacity-50",
                      )}
                      style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }}
                      title={a.comment || "Anchor"}
                      data-testid={`anchor-${a.id}`}
                    >
                      <AnchorIcon className="h-3.5 w-3.5 text-white" />
                    </div>
                  );
                })}
                {/* CMS-176: Permalink Link - clicking a saved marker re-copies its link */}
                {annotationsForPage.map((a) => {
                  if (normType(a.annotation_type) !== "permalink") return null;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      className={cn(
                        "absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto h-6 w-6 rounded-full bg-sky-600 ring-2 ring-sky-200 shadow flex items-center justify-center",
                        highlightId === a.id && "scale-125 transition-transform",
                        a.status !== "open" && "opacity-50",
                      )}
                      style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }}
                      title="Copy permalink"
                      onClick={async (e) => {
                        e.stopPropagation();
                        const url = (source?.permalinkUrl?.(a.page, a.x, a.y) ?? buildPermalinkUrl(asset.id, a.page, a.x, a.y));
                        const copied = await copyToClipboard(url);
                        toast({ title: copied ? "Permalink copied" : "Couldn't copy", description: copied ? url : undefined });
                      }}
                      data-testid={`permalink-${a.id}`}
                    >
                      <Link className="h-3.5 w-3.5 text-white" />
                    </button>
                  );
                })}
                {/* CMS-176: Document Link - clicking a saved marker opens the target document */}
                {annotationsForPage.map((a) => {
                  if (normType(a.annotation_type) !== "document_link") return null;
                  const g = parseGeom<DocLinkGeom>(a.geometry_json);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      className={cn(
                        "absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto h-6 w-6 rounded-full bg-teal-600 ring-2 ring-teal-200 shadow flex items-center justify-center",
                        highlightId === a.id && "scale-125 transition-transform",
                        a.status !== "open" && "opacity-50",
                      )}
                      style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }}
                      title={g ? `Open Document #${g.target_document_id}` : "Document link"}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (g) openInNewTab(`/app/documents/${g.target_document_id}`);
                      }}
                      data-testid={`document-link-${a.id}`}
                    >
                      <FileSymlink className="h-3.5 w-3.5 text-white" />
                    </button>
                  );
                })}
                {/* CMS-176: Permalink deep-link target - pulses once on arrival */}
                {targetPoint && (
                  <div
                    className={cn(
                      "absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none h-8 w-8 rounded-full ring-4 ring-orange-400/70",
                      pulseTarget && "animate-ping",
                    )}
                    style={{ left: `${targetPoint.x * 100}%`, top: `${targetPoint.y * 100}%` }}
                    data-testid="permalink-target-pulse"
                  />
                )}
                {/* Comment pins (incl. legacy 'pin' rows) */}
                {annotationsForPage.map((a, i) => {
                  if (normType(a.annotation_type) !== "comment") return null;
                  const c = STATUS_COLORS[a.status];
                  const isHi = highlightId === a.id;
                  return (
                    <div
                      key={a.id}
                      className={cn(
                        "absolute -translate-x-1/2 -translate-y-full pointer-events-auto",
                        isHi && "z-10",
                      )}
                      style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }}
                      title={`${a.author_name ?? "?"}: ${a.comment.slice(0, 30)}${a.comment.length > 30 ? "…" : ""}`}
                      data-testid={`pin-${a.id}`}
                    >
                      <div className={cn(
                        "h-6 w-6 rounded-full text-[11px] font-semibold text-white flex items-center justify-center ring-2 shadow",
                        c.pin,
                        isHi && "scale-125 transition-transform",
                      )}>
                        {i + 1}
                      </div>
                    </div>
                  );
                })}
                {pendingPin && (
                  <div
                    className="absolute -translate-x-1/2 -translate-y-full pointer-events-auto"
                    style={{ left: `${pendingPin.x * 100}%`, top: `${pendingPin.y * 100}%` }}
                  >
                    {pendingPin.tool === "sticky" ? (
                      <div className="h-7 w-7 rounded-sm shadow-md border border-black/10 flex items-center justify-center" style={{ backgroundColor: markColor }}>
                        <StickyNote className="h-4 w-4 text-black/60" />
                      </div>
                    ) : pendingPin.tool === "anchor" ? (
                      <div className="h-6 w-6 rounded-full bg-violet-600 ring-2 ring-violet-200 shadow flex items-center justify-center">
                        <AnchorIcon className="h-3.5 w-3.5 text-white" />
                      </div>
                    ) : (
                      <div className="h-6 w-6 rounded-full bg-amber-500 ring-2 ring-amber-200 shadow flex items-center justify-center">
                        <MapPin className="h-3 w-3 text-white" />
                      </div>
                    )}
                    <div
                      className={cn(
                        "absolute bg-white border rounded-md shadow-lg p-3 w-72 z-20",
                        calloutSideClasses(pendingPin.x, pendingPin.y),
                      )}
                      data-testid="popover-new-annotation"
                    >
                      <Textarea
                        value={pendingComment}
                        onChange={(e) => setPendingComment(e.target.value)}
                        placeholder={pendingPin.tool === "sticky" ? "Sticky note text…" : pendingPin.tool === "anchor" ? "Bookmark label…" : "Comment…"}
                        rows={3}
                        maxLength={1000}
                        autoFocus
                        data-testid="input-annotation-comment"
                      />
                      <div className="flex justify-end gap-2 mt-2">
                        <Button size="sm" variant="ghost" onClick={() => { setPendingPin(null); setPendingComment(""); }}>Cancel</Button>
                        <Button
                          size="sm"
                          onClick={() => createMut.mutate({
                            annotation_type: pendingPin.tool,
                            x: pendingPin.x, y: pendingPin.y, page: pageNum, comment: pendingComment.trim(),
                            ...(pendingPin.tool === "sticky" ? { color: markColor } : {}),
                          })}
                          disabled={!pendingComment.trim() || createMut.isPending}
                          data-testid="button-save-annotation"
                        >
                          {createMut.isPending ? "Saving…" : "Save"}
                        </Button>
                      </div>
                    </div>
                  </div>
                )}
                {/* Annotations v2 - captured mark awaiting its optional note */}
                {pendingMark && (
                  <>
                    {"w" in pendingMark.geometry && (
                      <div
                        className="absolute border-2 border-dashed"
                        style={{
                          left: `${(pendingMark.geometry as RectGeom).x * 100}%`,
                          top: `${(pendingMark.geometry as RectGeom).y * 100}%`,
                          width: `${(pendingMark.geometry as RectGeom).w * 100}%`,
                          height: `${(pendingMark.geometry as RectGeom).h * 100}%`,
                          borderColor: pendingMark.color,
                          backgroundColor: pendingMark.type === "highlight" ? `${pendingMark.color}44` : "transparent",
                        }}
                      />
                    )}
                    <div
                      className="absolute pointer-events-auto z-20"
                      style={{ left: `${pendingMark.anchor.x * 100}%`, top: `${pendingMark.anchor.y * 100}%` }}
                    >
                      <div
                        className={cn(
                          "absolute bg-white border rounded-md shadow-lg p-3 w-72",
                          calloutSideClasses(pendingMark.anchor.x, pendingMark.anchor.y),
                        )}
                        data-testid="popover-new-mark-note"
                      >
                        <p className="text-[11px] font-medium text-muted-foreground mb-1.5">
                          {TOOL_DEFS.find((d) => d.tool === pendingMark.type)?.label} - add a note (optional)
                        </p>
                        <Textarea
                          value={pendingComment}
                          onChange={(e) => setPendingComment(e.target.value)}
                          placeholder="Note / why this annotation…"
                          rows={3}
                          maxLength={1000}
                          autoFocus
                          data-testid="input-mark-note"
                        />
                        <div className="flex justify-end gap-2 mt-2">
                          <Button size="sm" variant="ghost" onClick={() => { setPendingMark(null); setPendingComment(""); }}>Cancel</Button>
                          <Button
                            size="sm"
                            onClick={() => createMut.mutate({
                              annotation_type: pendingMark.type, page: pageNum,
                              geometry_json: pendingMark.geometry, color: pendingMark.color,
                              comment: pendingComment.trim(),
                              ...(pendingMark.x !== undefined ? { x: pendingMark.x, y: pendingMark.y } : {}),
                            })}
                            disabled={createMut.isPending}
                            data-testid="button-save-mark"
                          >
                            {createMut.isPending ? "Saving…" : "Save"}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
              </HtmlPagePlane>
            )}
          </div>
        </div>
      </div>

      {/* Claim picker for the pending anchor rect */}
      {pendingClaimRect && (
        <ClaimPickerDialog
          linkedIds={new Set()}
          brandId={docMetaQ.data?.document.brand_id ?? null}
          onClose={() => setPendingClaimRect(null)}
          onPick={(claimId) => {
            if (!pendingClaimRect || createAnchorMut.isPending) return;
            createAnchorMut.mutate({
              page: pageNum,
              geometry_json: { kind: "rect", ...pendingClaimRect },
              claim_id: claimId,
            });
          }}
        />
      )}

      {/* CMS-176: Document Link target picker for the pending click position */}
      {pendingDocLink && (
        <DocumentLinkPickerDialog
          onClose={() => setPendingDocLink(null)}
          onPick={(documentId) => {
            if (!pendingDocLink || createMut.isPending) return;
            createMut.mutate({
              annotation_type: "document_link",
              x: pendingDocLink.x, y: pendingDocLink.y, page: pageNum,
              geometry_json: { target_document_id: documentId },
              comment: "",
            });
            setPendingDocLink(null);
          }}
        />
      )}

      {supportsAnnotations && !railOpen && (
        <PanelEdgeTab
          label="Annotations"
          count={annotationsQ.data?.length ?? asset.annotation_count ?? 0}
          secondaryCount={anchorsQ.data?.length ?? 0}
          secondaryCountClassName="bg-emerald-600 text-white"
          onClick={openRail}
          testId="button-show-annotation-rail"
        />
      )}

      {/* Right rail: claims + annotation list (only when annotations make sense) */}
      {supportsAnnotations && railOpen && (
        <aside
          className={cn(
            "bg-white border-l flex flex-col min-h-0 shrink-0 z-20",
            "w-[min(360px,42vw)]",
          )}
          data-testid="panel-annotation-rail"
        >
          <div className="flex items-center gap-1 px-2 py-1.5 border-b shrink-0">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex-1 px-1">
              Review
            </h3>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              onClick={closeRail}
              title="Collapse annotations"
              data-testid="button-hide-annotation-rail"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
          <div className="flex-1 overflow-y-auto p-3">
          {(renderAsPdf || isImage) && (anchorsQ.data?.length ?? 0) > 0 && (
            <div className="mb-4">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">Claims</h4>
              <ul className="space-y-2">
                {(anchorsQ.data ?? []).map((a) => {
                  const refs = a.references ?? [];
                  const expanded = expandedRefCards.has(a.id);
                  const shownRefs = expanded ? refs : refs.slice(0, 3);
                  const claimText = a.claim_text ?? "";
                  const claimLabel = a.claim_name?.trim()
                    || (claimText.length > 40 ? claimText.slice(0, 40) + "…" : claimText);
                  const footerDate = a.claim_approved_at ?? a.created_at;
                  return (
                    <li
                      key={a.id}
                      id={`claim-card-${a.id}`}
                      className={cn(
                        "border border-emerald-200 bg-emerald-50/50 rounded p-2.5 text-xs cursor-pointer hover:bg-emerald-50",
                        highlightId === -a.id && "ring-2 ring-emerald-400",
                      )}
                      onClick={() => {
                        setPageNum(a.page);
                        setHighlightId(-a.id);
                        setTimeout(() => setHighlightId((v) => (v === -a.id ? null : v)), 2500);
                      }}
                      data-testid={`claim-anchor-row-${a.id}`}
                    >
                      {/* Header: the claim STATEMENT -- CMS-80: clicking it
                          navigates to the claim's page in the Claims Library,
                          separate from the card's own page-jump onClick. */}
                      <div className="flex items-start gap-2">
                        <span className="h-5 w-5 shrink-0 rounded-full bg-emerald-600 text-white flex items-center justify-center mt-0.5">
                          <ShieldCheck className="h-3 w-3" />
                        </span>
                        <p
                          className="font-medium leading-snug whitespace-pre-wrap break-words hover:underline hover:text-emerald-800"
                          title="Open this claim in the Claims Library"
                          onClick={(e) => { e.stopPropagation(); openInNewTab(`/app/admin/claims/${a.claim_id}`); }}
                          data-testid={`link-claim-${a.id}`}
                        >
                          {a.claim_text}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 mt-1.5 ml-7">
                        <span className="text-[10px] px-1.5 py-0.5 rounded border font-medium bg-emerald-100 text-emerald-800 border-emerald-300">
                          {a.claim_type}
                        </span>
                        <span className="text-[10px] text-muted-foreground">p.{a.page}</span>
                      </div>
                      {/* Reference documents / PI sections with versions --
                          CMS-80: each reference is clickable, going to the
                          referenced document or PI (highlighted in the PI
                          Documents list). */}
                      {refs.length > 0 && (
                        <div className="mt-2 ml-7 space-y-0.5">
                          {shownRefs.map((r) => {
                            const refHref = r.ref_type === "document"
                              ? `/app/documents/${r.ref_document_id}`
                              : r.pi_document_id != null
                                ? `/app/admin/reference/pi-documents?highlight=${r.pi_document_id}`
                                : null;
                            return (
                              <div key={r.id} className="text-[11px] text-foreground/80 flex items-start gap-1">
                                <span className="text-emerald-700 mt-[3px]">*</span>
                                <span
                                  className={cn(refHref && "cursor-pointer hover:underline hover:text-emerald-800")}
                                  onClick={refHref ? (e) => { e.stopPropagation(); openInNewTab(refHref); } : undefined}
                                  data-testid={`link-claim-ref-${r.id}`}
                                >
                                  {r.title ?? (r.ref_type === "document" ? `Document #${r.ref_document_id}` : `PI section #${r.ref_pi_section_id}`)}
                                  {r.section_code ? ` (${r.section_code})` : ""}
                                  {r.version_label ? ` (${r.version_label})` : ""}
                                </span>
                              </div>
                            );
                          })}
                          {refs.length > 3 && (
                            <button
                              type="button"
                              className="text-[10px] text-emerald-700 hover:underline"
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedRefCards((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(a.id)) next.delete(a.id); else next.add(a.id);
                                  return next;
                                });
                              }}
                              data-testid={`button-show-more-refs-${a.id}`}
                            >
                              {expanded ? "Show less" : `Show ${refs.length - 3} more`}
                            </button>
                          )}
                        </div>
                      )}
                      {(a.substantiation?.length ?? 0) > 0 && (
                        <p className="mt-1.5 ml-7 text-[10px] text-muted-foreground">
                          Substantiated by:{" "}
                          {(a.substantiation ?? []).map((s, i) => (
                            <span key={s.pi_section_id}>
                              {i > 0 && "; "}
                              <span
                                className="cursor-pointer hover:underline hover:text-emerald-800"
                                onClick={(e) => { e.stopPropagation(); openInNewTab(`/app/admin/reference/pi-documents?highlight=${s.pi_document_id}`); }}
                                data-testid={`link-substantiation-${s.pi_section_id}`}
                              >
                                {s.section_code ? `${s.section_code} ` : ""}{s.section_name}{s.page_reference ? ` (p.${s.page_reference})` : ""}
                              </span>
                            </span>
                          ))}
                        </p>
                      )}
                      {/* Footer: NAME · ID · author · date · version */}
                      <div className="text-[10px] text-muted-foreground mt-2 ml-7 border-t border-emerald-100 pt-1.5">
                        {claimLabel} · {a.claim_id}
                        {a.claim_author_name ? ` · ${a.claim_author_name}` : ""}
                        {` · ${new Date(footerDate).toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" })}`}
                        {a.claim_version != null ? ` (v${a.claim_version}.0)` : ""}
                      </div>
                      {!isLocked && (
                        <div className="mt-1.5 ml-7">
                          <Button size="sm" variant="ghost" className="h-6 px-2 text-[10px] text-red-600 hover:text-red-700"
                            onClick={async (e) => {
                              e.stopPropagation();
                              if (await confirm({
                                title: "Remove this claim anchor?",
                                description: "The claim stays linked to the document.",
                                confirmLabel: "Remove",
                              })) {
                                deleteAnchorMut.mutate(a.id);
                              }
                            }}
                            data-testid={`button-delete-anchor-${a.id}`}>
                            Remove anchor
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <button
            type="button"
            className="flex items-center gap-2 w-full text-left mb-2"
            onClick={() => setAnnListOpen((o) => !o)}
            data-testid="button-toggle-annotations-section"
          >
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex-1">
              Annotations
              {(annotationsQ.data?.length ?? 0) > 0 ? ` (${annotationsQ.data!.length})` : ""}
            </h4>
            <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground transition-transform", !annListOpen && "-rotate-90")} />
          </button>
          {annListOpen && (
            <>
          {isLocked && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2 mb-3">
              Asset locked at approval - annotations are read-only.
            </p>
          )}
          {annotationsQ.data && annotationsQ.data.length === 0 && (
            <p className="text-xs text-muted-foreground italic">No annotations yet.</p>
          )}
          <ul className="space-y-2">
            {(annotationsQ.data ?? []).map((a, i) => {
              const c = STATUS_COLORS[a.status];
              const mine = user?.id === a.author_id;
              const repliesOpen = expandedReplies.has(a.id);
              const replyDraft = replyDrafts[a.id] ?? "";
              return (
                <li
                  key={a.id}
                  className={cn(
                    "border rounded p-2 text-xs cursor-pointer hover:bg-muted/40",
                    highlightId === a.id && "ring-2 ring-indigo-400",
                  )}
                  style={a.color ? { borderLeft: `3px solid ${a.color}` } : undefined}
                  onClick={() => {
                    setHighlightId(a.id);
                    if (a.timestamp_seconds !== null) {
                      setVideoSeekRequest({ id: a.id, ts: a.timestamp_seconds });
                    } else {
                      setPageNum(a.page);
                    }
                    setTimeout(() => setHighlightId(null), 1600);
                  }}
                  data-testid={`annotation-row-${a.id}`}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <span className={cn("h-5 w-5 rounded-full text-white text-[10px] font-semibold flex items-center justify-center", c.pin)}>
                      {(annotationsQ.data ?? []).findIndex((x) => x.id === a.id) + 1 || i + 1}
                    </span>
                    <span className={cn("text-[10px] px-1.5 py-0.5 rounded border font-medium", c.chip)}>
                      {a.status.replace("_", " ")}
                    </span>
                    {a.timestamp_seconds !== null ? (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 inline-flex items-center gap-1" data-testid={`ts-${a.id}`}>
                        <MapPin className="h-2.5 w-2.5" />
                        {formatTime(a.timestamp_seconds)}
                      </span>
                    ) : (
                      <span className="text-[10px] text-muted-foreground">p.{a.page}</span>
                    )}
                    {normType(a.annotation_type) !== "comment" && (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded border font-medium inline-flex items-center gap-1"
                        style={a.color ? { borderColor: a.color, color: a.color } : undefined}
                        data-testid={`type-badge-${a.id}`}
                      >
                        {annoSummary(a)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {a.author_name ?? "?"} · {new Date(a.created_at).toLocaleString()}
                  </div>
                  <p className="mt-0.5 text-[10px] text-muted-foreground" data-testid={`target-${a.id}`}>
                    {annoTarget(a)}
                  </p>
                  {normType(a.annotation_type) === "permalink" && (
                    <button
                      type="button"
                      className="mt-1 text-[10px] text-sky-700 hover:underline inline-flex items-center gap-1"
                      onClick={async (e) => {
                        e.stopPropagation();
                        const url = (source?.permalinkUrl?.(a.page, a.x, a.y) ?? buildPermalinkUrl(asset.id, a.page, a.x, a.y));
                        const copied = await copyToClipboard(url);
                        toast({ title: copied ? "Permalink copied" : "Couldn't copy", description: copied ? url : undefined });
                      }}
                      data-testid={`button-copy-permalink-${a.id}`}
                    >
                      <Copy className="h-2.5 w-2.5" /> Copy link
                    </button>
                  )}
                  {editingNoteId === a.id ? (
                    <div className="mt-1" onClick={(e) => e.stopPropagation()}>
                      <Textarea
                        value={noteDraft}
                        onChange={(e) => setNoteDraft(e.target.value)}
                        rows={2}
                        maxLength={1000}
                        autoFocus
                        placeholder="Note / why this annotation…"
                        data-testid={`input-edit-note-${a.id}`}
                      />
                      <div className="flex justify-end gap-2 mt-1">
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-[10px]" onClick={() => setEditingNoteId(null)}>Cancel</Button>
                        <Button
                          size="sm" className="h-6 px-2 text-[10px]"
                          disabled={patchMut.isPending || (["comment", "pin", "sticky"].includes(a.annotation_type) && !noteDraft.trim())}
                          onClick={() => { patchMut.mutate({ id: a.id, body: { comment: noteDraft.trim() } }); setEditingNoteId(null); }}
                          data-testid={`button-save-note-${a.id}`}
                        >
                          Save
                        </Button>
                      </div>
                    </div>
                  ) : a.comment ? (
                    <p className="mt-1 whitespace-pre-wrap break-words">{a.comment}</p>
                  ) : (
                    <p className="mt-1 italic text-muted-foreground">No note</p>
                  )}
                  {a.status === "resolved" && a.resolved_in_version_label != null && (
                    <p className="mt-1 text-[10px] text-emerald-700 font-medium" data-testid={`resolved-in-v-${a.id}`}>
                      ✓ Resolved in v{a.resolved_in_version_label}
                      {a.resolver_name && ` by ${a.resolver_name}`}
                    </p>
                  )}
                  {/* Annotations v2 - reply thread. Discussion stays open for
                      any reader even on locked/approved assets. */}
                  <div className="mt-2" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="text-[10px] text-indigo-700 hover:underline inline-flex items-center gap-1"
                      onClick={() => setExpandedReplies((prev) => {
                        const next = new Set(prev);
                        if (next.has(a.id)) next.delete(a.id); else next.add(a.id);
                        return next;
                      })}
                      data-testid={`button-replies-${a.id}`}
                    >
                      <MessageSquare className="h-3 w-3" />
                      {a.reply_count === 0 ? "Reply" : `${a.reply_count} ${a.reply_count === 1 ? "reply" : "replies"}`}
                    </button>
                    {repliesOpen && (
                      <div className="mt-1.5 space-y-1.5 border-l-2 border-muted pl-2">
                        {(a.replies ?? []).map((r) => (
                          <div key={r.id} className="group" data-testid={`reply-${r.id}`}>
                            <div className="text-[10px] text-muted-foreground flex items-center gap-1.5">
                              <span className="font-medium text-foreground/80">{r.author_name ?? "?"}</span>
                              <span>{new Date(r.created_at).toLocaleString()}</span>
                              {user?.id === r.author_id && (
                                <button
                                  type="button"
                                  className="text-red-600 opacity-0 group-hover:opacity-100 hover:underline"
                                  onClick={async () => {
                                    if (await confirm({ title: "Delete reply?", confirmLabel: "Delete" })) {
                                      deleteReplyMut.mutate(r.id);
                                    }
                                  }}
                                  data-testid={`button-delete-reply-${r.id}`}
                                >
                                  Delete
                                </button>
                              )}
                            </div>
                            <p className="text-[11px] whitespace-pre-wrap break-words">{r.body}</p>
                          </div>
                        ))}
                        <div className="flex items-end gap-1.5 pt-0.5">
                          <Textarea
                            value={replyDraft}
                            onChange={(e) => setReplyDrafts((d) => ({ ...d, [a.id]: e.target.value }))}
                            rows={1}
                            maxLength={1000}
                            placeholder="Reply…"
                            className="min-h-[28px] text-[11px] py-1"
                            data-testid={`input-reply-${a.id}`}
                          />
                          <Button
                            size="sm" className="h-7 px-2 text-[10px]"
                            disabled={!replyDraft.trim() || replyMut.isPending}
                            onClick={() => replyMut.mutate({ annotationId: a.id, body: replyDraft.trim() })}
                            data-testid={`button-post-reply-${a.id}`}
                          >
                            Post
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                  {mine && editingNoteId !== a.id && (
                    <div className="mt-1.5" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="text-[10px] text-muted-foreground hover:text-foreground hover:underline"
                        onClick={() => { setEditingNoteId(a.id); setNoteDraft(a.comment); }}
                        data-testid={`button-edit-note-${a.id}`}
                      >
                        Edit note
                      </button>
                    </div>
                  )}
                  {!isLocked && (!source || (source.canResolve ?? source.canAnnotate)) && (
                    <div className="flex items-center gap-2 mt-2 flex-wrap">
                      {a.status === "open" && (
                        <>
                          <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]"
                            onClick={(e) => { e.stopPropagation(); patchMut.mutate({ id: a.id, body: { status: "resolved" } }); }}
                            data-testid={`button-resolve-${a.id}`}>
                            Resolve
                          </Button>
                          <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]"
                            onClick={(e) => { e.stopPropagation(); patchMut.mutate({ id: a.id, body: { status: "wont_fix" } }); }}>
                            Won't fix
                          </Button>
                        </>
                      )}
                      {a.status !== "open" && (
                        <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]"
                          onClick={(e) => { e.stopPropagation(); patchMut.mutate({ id: a.id, body: { status: "open" } }); }}>
                          Reopen
                        </Button>
                      )}
                      {mine && (!source || source.canAnnotate) && (
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-[10px] text-red-600 hover:text-red-700"
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (await confirm({ title: "Delete annotation?", confirmLabel: "Delete" })) {
                              deleteMut.mutate(a.id);
                            }
                          }}>
                          Delete
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
            </>
          )}
          </div>
        </aside>
      )}
      {dialog}
    </div>
  );
}

// ---------------------------------------------------------------------------
// CMS-176: Document Link target picker. No new backend endpoint - GET
// /api/search already returns tenant-scoped, canRead-filtered, brand-DAC-
// filtered documents matching a query, exactly the guarantee this picker
// needs (and exactly what the create-endpoint's ownership check independently
// re-verifies server-side in case a request bypasses this dialog).
// ---------------------------------------------------------------------------
interface SearchDocResult { id: number; document_number: string; title: string; current_stage_name: string | null }

function DocumentLinkPickerDialog({
  onClose, onPick,
}: {
  onClose: () => void;
  onPick: (documentId: number) => void;
}) {
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(search.trim()), 400);
    return () => window.clearTimeout(t);
  }, [search]);
  const searchQ = useQuery({
    queryKey: ["search-documents", debounced],
    queryFn: () => apiFetch<{ documents: SearchDocResult[] }>(`/api/search?q=${encodeURIComponent(debounced)}`),
    enabled: debounced.length >= 2,
  });
  const results = searchQ.data?.documents ?? [];

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl" data-testid="dialog-document-link-picker">
        <DialogHeader>
          <DialogTitle>Link to Document</DialogTitle>
          <DialogDescription>Search by document number or title. Only documents you can read are shown.</DialogDescription>
        </DialogHeader>
        <div className="relative">
          <SearchIcon className="h-4 w-4 absolute left-2.5 top-2.5 text-muted-foreground" />
          <Input
            placeholder="Search documents…" autoFocus
            value={search} onChange={(e) => setSearch(e.target.value)}
            className="pl-8" data-testid="input-search-document-link"
          />
        </div>
        <div className="max-h-96 overflow-y-auto space-y-2 mt-2">
          {debounced.length < 2 ? (
            <p className="text-sm text-muted-foreground italic p-4">Type at least 2 characters to search.</p>
          ) : searchQ.isLoading ? (
            <p className="text-sm text-muted-foreground p-4">Searching…</p>
          ) : results.length === 0 ? (
            <p className="text-sm text-muted-foreground italic p-4">No matching documents.</p>
          ) : results.map((d) => (
            <button
              key={d.id}
              onClick={() => onPick(d.id)}
              className="w-full text-left rounded-md border border-border bg-card p-3 hover:bg-muted/40 transition-colors"
              data-testid={`pick-document-${d.id}`}
            >
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs font-mono text-muted-foreground">{d.document_number}</span>
                {d.current_stage_name && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded border text-muted-foreground">{d.current_stage_name}</span>
                )}
              </div>
              <div className="text-sm">{d.title}</div>
            </button>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AssetPreviewModal({
  asset, onClose, isDesigner = false, watermarkPreviews = false,
}: { asset: AssetRow | null; onClose: () => void; isDesigner?: boolean; watermarkPreviews?: boolean }) {
  if (!asset) return null;
  const category = categorizeAsset(asset.file_name, asset.mime_type);
  const isOffice = category === "presentation" || category === "document" || category === "spreadsheet";
  const officeConverted = isOffice && asset.conversion_status === "completed";
  const isLocked = asset.is_locked === 1;

  return (
    <Dialog open={!!asset} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogPortal>
        <DialogOverlay className="bg-black/60" />
        <DialogContent className="!max-w-[1280px] w-[92vw] h-[88vh] p-0 gap-0 flex flex-col overflow-hidden">
          {/* Header */}
          <div className="flex items-center gap-3 px-4 pr-12 py-3 border-b">
            <span className="font-medium text-sm truncate flex-1">{asset.file_name}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted border font-mono">v{asset.version_major}.{asset.version_minor}</span>
            {officeConverted && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200"
                data-testid="badge-converted-from">
                <Sparkles className="h-3.5 w-3.5" /> Converted from {asset.file_name.split(".").pop()?.toUpperCase()}
              </span>
            )}
            {isLocked && (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300"
                data-testid="badge-approved-modal">
                <ShieldCheck className="h-3.5 w-3.5" /> APPROVED
              </span>
            )}
          </div>

          {/* Body - shared with the Asset Page View route */}
          <AssetPreviewContent
            key={asset.id}
            asset={asset}
            isDesigner={isDesigner}
            watermarkPreviews={watermarkPreviews}
          />
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
