/**
 * The visual email builder (Standard Template Library, subtype Email).
 *
 * The canvas is an editing approximation; the Preview toggle shows the server-compiled email in a sandboxed
 * iframe, and publish freezes exactly that. The server re-validates every save (services/emailDesign/), so the
 * canvas never has to be the security boundary — author HTML is shown here as stripped text only.
 *
 * Drag model: blocks move anywhere in the flow — within a column, across columns and rows — and new blocks drag
 * in from the palette. Free x/y positioning does not exist on purpose: Outlook ignores it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCrmFunctions } from "@/lib/crm-email-feature";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  DndContext, DragOverlay, PointerSensor, useDraggable, useDroppable, useSensor, useSensors,
  type DragEndEvent, type DragOverEvent, type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  AlertTriangle, ArrowDown, ArrowUp, Bold, Braces, Eye, GripVertical, ImageIcon, Italic, Link2,
  List, ListOrdered, Loader2, Lock, Maximize2, Minimize2, Monitor, Palette, Pencil, Plus, Redo2,
  Smartphone, Tablet, Trash2, Type, Underline, Undo2, UploadCloud, FileInput,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import { PICK_BRIDGE } from "@/pages/admin/email-preview-html";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  BLOCK_HINT, BLOCK_LABEL, BLOCK_TYPES, FONT_GROUP, FONT_GROUPS, FONT_KEYS, FONT_LABEL, FONT_STACK, INLINE_FONT_SIZES, MERGE_FIELD_TOKENS, SALESFORCE_INSERT_TOKENS,
  allBlocks, cloneDesign, findBlock, newBlock, newRow, separateHtmlRows,
  type BlockType, type DesignIssue, type EmailBlock, type EmailDesign, type EmailDesignSettings, type EmailImage,
  type InsertToken, type LayoutDetail, type EmailRow,
} from "./design-types";
import { ImagePickerDialog } from "./ImagePicker";
import { HtmlBlockInspector, HtmlBlockView, HtmlImportDialog, setHtmlPicture, useHtmlImportAccess } from "./HtmlBlock";
import { ResizeHandle, usePanelWidth } from "./ResizeHandle";

const stripHtml = (html: string): string =>
  html.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();

// ---------------------------------------------------------------------------
// Block approximation on the canvas
// ---------------------------------------------------------------------------
function BlockView({ b, d }: { b: EmailBlock; d: EmailDesign }) {
  const s = d.settings;
  const font = FONT_STACK[s.font];
  switch (b.type) {
    case "logo":
      return b.src
        ? <img src={b.src} alt={b.alt} style={{ width: b.width, maxWidth: "100%" }} className={b.align === "center" ? "mx-auto" : b.align === "right" ? "ml-auto" : ""} />
        : <div className="h-10 w-40 rounded bg-muted/60 flex items-center justify-center text-xs text-muted-foreground">Logo</div>;
    case "hero":
      return (
        <div className="flex items-center gap-3 rounded px-4 py-4" style={{ background: s.primary }}>
          <div className="flex-1">
            <div style={{ color: s.onPrimary, fontFamily: font }} className="text-lg font-bold leading-snug">{b.text || "Claim"}</div>
            {b.subtext ? <div style={{ color: s.onPrimary }} className="text-xs mt-1 opacity-90">{b.subtext}</div> : null}
          </div>
          {b.src
            ? <img src={b.src} alt={b.alt} className="w-20 h-20 object-cover rounded-xl border-2 border-white" />
            : <div className="w-16 h-16 rounded-xl border-2 border-dashed border-white/60 flex items-center justify-center text-white/70"><ImageIcon className="h-5 w-5" /></div>}
        </div>
      );
    case "headline":
      return <h2 style={{ color: s.ink, fontFamily: font }} className="text-xl font-bold leading-tight">{b.text || "Headline"}</h2>;
    case "text": {
      const t = stripHtml(b.html ?? "");
      return <p style={{ color: s.ink, fontFamily: font }} className="text-sm leading-relaxed whitespace-pre-line">{t ? (t.length > 400 ? `${t.slice(0, 400)}…` : t) : <span className="text-muted-foreground">Empty text</span>}</p>;
    }
    case "image":
      return b.src
        ? <img src={b.src} alt={b.alt} style={{ width: b.width, maxWidth: "100%" }} className={`rounded ${b.align === "center" ? "mx-auto" : b.align === "right" ? "ml-auto" : ""}`} />
        : <div className="h-24 rounded border-2 border-dashed flex items-center justify-center gap-2 text-sm text-muted-foreground"><ImageIcon className="h-4 w-4" /> Pick a picture</div>;
    case "button":
      return (
        <div className={b.align === "center" ? "text-center" : b.align === "right" ? "text-right" : ""}>
          <span className="inline-block rounded-full px-6 py-2.5 text-sm font-bold" style={{ background: s.primary, color: s.onPrimary, fontFamily: font }}>{b.text || "Button"}</span>
        </div>
      );
    case "divider":
      return <div className="border-t" style={{ borderColor: s.primary + "55" }} />;
    case "spacer":
      return <div style={{ height: b.height }} className="rounded border border-dashed border-muted-foreground/30 flex items-center justify-center text-[10px] text-muted-foreground">{b.height} px</div>;
    case "attachments":
      return (
        <div className="space-y-1.5">
          <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Attached documents appear here</div>
          {["Document 1", "Document 2"].map((l) => (
            <span key={l} className="mr-2 inline-block rounded-full px-5 py-2 text-xs font-bold opacity-70" style={{ background: s.primary, color: s.onPrimary }}>{l}</span>
          ))}
        </div>
      );
    case "mandatory":
      return (
        <div className="border-t pt-2" style={{ borderColor: s.primary + "55" }}>
          <p className="text-xs text-muted-foreground whitespace-pre-line">{stripHtml(b.html ?? "") || "Mandatory information"}</p>
        </div>
      );
    case "html":
      return <HtmlBlockView b={b} />;
    case "footer":
      return (
        <div>
          <div className="h-1" style={{ background: s.primary + "55" }} />
          <div className="h-2 mb-2" style={{ background: s.primary }} />
          <div className="flex items-end justify-between gap-3">
            <div className="text-[11px] text-muted-foreground leading-snug">{(b.lines ?? []).map((l, i) => <div key={i}>{l}</div>)}</div>
            {b.src ? <img src={b.src} alt={b.alt} className="w-24" /> : null}
          </div>
        </div>
      );
  }
}

function SortableBlock({
  b, d, selected, onSelect,
}: { b: EmailBlock; d: EmailDesign; selected: boolean; onSelect: () => void }) {
  const locked = b.lock ?? {};
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: b.id, disabled: locked.move === true });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.4 : 1 }}
      className={`group relative rounded-md border bg-white px-3 py-2 ${selected ? "ring-2 ring-primary border-primary" : "hover:border-primary/50"}`}
      onClick={(e) => { e.stopPropagation(); onSelect(); }}
    >
      <div className="absolute -left-0.5 top-1/2 -translate-y-1/2 -translate-x-full pr-1 opacity-0 group-hover:opacity-100">
        <button
          type="button"
          className={`p-0.5 text-muted-foreground ${locked.move ? "cursor-not-allowed opacity-40" : "cursor-grab active:cursor-grabbing"}`}
          aria-label={`Drag ${BLOCK_LABEL[b.type]}`}
          {...attributes}
          {...listeners}
        >
          <GripVertical className="h-4 w-4" />
        </button>
      </div>
      <BlockView b={b} d={d} />
      {(locked.content || locked.style || locked.move || locked.remove) && (
        <Lock className="absolute right-1.5 top-1.5 h-3 w-3 text-amber-600" aria-label="This block is locked" />
      )}
    </div>
  );
}

function ColumnArea({
  rowIdx, colIdx, blocks, d, selectedId, onSelect,
}: {
  rowIdx: number; colIdx: number; blocks: EmailBlock[]; d: EmailDesign;
  selectedId: string | null; onSelect: (id: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `col:${rowIdx}:${colIdx}` });
  return (
    <div ref={setNodeRef} className={`flex-1 min-h-[3rem] space-y-1.5 rounded ${isOver ? "bg-primary/5 outline-dashed outline-1 outline-primary/40" : ""}`}>
      <SortableContext items={blocks.map((b) => b.id)} strategy={verticalListSortingStrategy}>
        {blocks.map((b) => (
          <SortableBlock key={b.id} b={b} d={d} selected={selectedId === b.id} onSelect={() => onSelect(b.id)} />
        ))}
      </SortableContext>
      {blocks.length === 0 && <div className="h-12 rounded border border-dashed flex items-center justify-center text-[11px] text-muted-foreground">Drop blocks here</div>}
    </div>
  );
}

/** A blank canvas has no column yet; this is the drop target for the very first block. */
function EmptyCanvasDrop() {
  const { setNodeRef, isOver } = useDroppable({ id: "canvas:empty" });
  return (
    <div
      ref={setNodeRef}
      className={`rounded-lg border-2 border-dashed p-10 text-center text-sm text-muted-foreground ${isOver ? "border-primary bg-primary/5 text-primary" : ""}`}
    >
      Drag your first block here — it gets its own full-width zone.
    </div>
  );
}

function PaletteItem({ type }: { type: BlockType }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `palette:${type}` });
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      className={`cursor-grab active:cursor-grabbing rounded-md border bg-white px-2.5 py-2 text-xs hover:border-primary/60 ${isDragging ? "opacity-40" : ""}`}
    >
      <div className="font-medium">{BLOCK_LABEL[type]}</div>
      <div className="text-[10px] text-muted-foreground leading-tight">{BLOCK_HINT[type]}</div>
    </div>
  );
}

const ROW_LAYOUTS: Array<{ label: string; widths: number[] }> = [
  { label: "One column", widths: [100] },
  { label: "Two columns (50 / 50)", widths: [50, 50] },
  { label: "Two columns (67 / 33)", widths: [67, 33] },
  { label: "Two columns (33 / 67)", widths: [33, 67] },
  { label: "Three columns", widths: [33, 33, 34] },
];

function AddRowButton({ onAdd }: { onAdd: (widths: number[]) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="mx-auto flex items-center gap-1 rounded-full border bg-white px-3 py-1 text-[11px] text-muted-foreground hover:border-primary hover:text-primary">
          <Plus className="h-3 w-3" /> Add zone
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center">
        {ROW_LAYOUTS.map((l) => (
          <DropdownMenuItem key={l.label} onClick={() => onAdd(l.widths)}>{l.label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------

/**
 * Where a builder reads and writes. The library page binds it to /api/admin/email-layouts;
 * a CRM draft (migration 170) binds it to its template's design endpoints and embeds the
 * builder in the editor page, in "draft" mode: locks are enforced, not editable, and the
 * layout's colours and font are read-only.
 */
export interface BuilderIO {
  /** Stable cache key for this builder instance. */
  key: string;
  mode: "library" | "draft";
  title: string;
  /** Library page link; null embeds the builder without a header back link. */
  backTo?: string | null;
  load: () => Promise<{ design: EmailDesign; revision: number; issues: DesignIssue[]; status?: { label: string; published: boolean } | null }>;
  /** What the text toolbar's insert menu offers. Default: the Salesforce merge fields; a CRM draft adds its rep fields. */
  insertTokens?: InsertToken[];
  /**
   * Offered in the Insert-field menu: create a new rep field (text or picklist) without leaving the
   * builder. The host opens its field dialog and calls `done(key)` once the field exists, so the
   * builder can drop {{key}} at the caret of the text area the menu belonged to.
   */
  onCreateField?: (kind: "text" | "picklist", done: (key: string) => void) => void;
  save: (design: EmailDesign, revision: number) => Promise<{ revision: number; issues: DesignIssue[]; status?: { label: string; published: boolean } | null }>;
  /**
   * `opts` carries the rep-field preview the CRM draft offers: "rep" renders each picklist as a
   * working dropdown and each text field as a box (what the rep sees on the iPad), "doctor" the
   * chosen or default values (what the doctor gets). `choices` is what the author picked in those
   * dropdowns. Preview only — the saved design and the published payload keep the raw {{tokens}}.
   */
  preview: (design: EmailDesign, opts?: { mode?: "rep" | "doctor"; choices?: Record<string, string> }) => Promise<{ html: string; issues: DesignIssue[] }>;
  /** Library only: freeze the draft as a published version. `changeNote` says what changed (required on a re-publish). */
  publish?: (changeNote: string) => Promise<{ note: string; status: { label: string; published: boolean } }>;
  /** Library only: was the layout published before? Then publishing again asks what changed. */
  publishedBefore?: () => boolean;
  /** Layout height of the whole builder. */
  heightClass?: string;
}

export function EmailBuilder({ io }: { io: BuilderIO }) {
  // Without Approved Email the merge fields are not presented as Salesforce's.
  const crmEmailOn = useCrmFunctions().email_template;
  const { confirm, dialog } = useConfirm();
  const detailQ = useQuery({
    queryKey: ["email-builder", io.key],
    queryFn: io.load,
  });

  const [design, setDesignState] = useState<EmailDesign | null>(null);
  const [selected, setSelected] = useState<string | "settings" | null>(null);
  const [issues, setIssues] = useState<DesignIssue[]>([]);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error" | "conflict">("saved");
  const [mode, setMode] = useState<"design" | "preview">("design");
  const [previewWidth, setPreviewWidth] = useState<"desktop" | "tablet" | "phone">("desktop");
  const [fullscreen, setFullscreen] = useState(false);
  const [previewHtml, setPreviewHtml] = useState("");
  // Rep-field preview (CRM drafts): how the tokens render, and what the author picked in the dropdowns.
  const [previewAs, setPreviewAs] = useState<"rep" | "doctor">("rep");
  const [pickChoices, setPickChoices] = useState<Record<string, string>>({});
  // A picture place: a block's own picture, or (marker) one inside a Custom HTML block.
  const [picking, setPicking] = useState<null | { blockId: string; marker?: string }>(null);
  // Pasted HTML (plan Phase 5): a whole email (library) or into one Custom HTML block.
  const htmlAccess = useHtmlImportAccess().data;
  const canPasteHtml = !!htmlAccess?.enabled && !!htmlAccess?.allowed;
  const [importing, setImporting] = useState<null | { whole: boolean; blockId?: string }>(null);
  // Publish: a re-publish (the layout was published before) asks what changed.
  const [publishOpen, setPublishOpen] = useState(false);
  const [changeNote, setChangeNote] = useState("");
  const [publishing, setPublishing] = useState(false);
  // Resizable side panels: the blocks list (left) and the settings / code panel (right, up to ~70% of the window).
  const leftMax = useCallback(() => Math.min(420, window.innerWidth * 0.3), []);
  const rightMax = useCallback(() => Math.max(320, window.innerWidth * 0.7), []);
  const leftPanel = usePanelWidth("left", 192, 150, leftMax);
  const rightPanel = usePanelWidth("right", 320, 260, rightMax);
  const [dragging, setDragging] = useState<string | null>(null);
  const [statusChip, setStatusChip] = useState<{ label: string; published: boolean } | null>(null);

  const revisionRef = useRef(0);
  const undoRef = useRef<EmailDesign[]>([]);
  const redoRef = useRef<EmailDesign[]>([]);
  const dragSnapshot = useRef<EmailDesign | null>(null);
  const loadedRef = useRef(false);

  useEffect(() => {
    if (detailQ.data && !loadedRef.current) {
      loadedRef.current = true;
      const loaded = cloneDesign(detailQ.data.design);
      separateHtmlRows(loaded);
      setDesignState(loaded);
      setIssues(detailQ.data.issues);
      revisionRef.current = detailQ.data.revision;
      setStatusChip(detailQ.data.status ?? null);
    }
  }, [detailQ.data]);

  /** Every user edit goes through here: snapshots for undo, then mutates a clone. */
  const update = useCallback((fn: (d: EmailDesign) => void) => {
    setDesignState((prev) => {
      if (!prev) return prev;
      undoRef.current.push(cloneDesign(prev));
      if (undoRef.current.length > 50) undoRef.current.shift();
      redoRef.current = [];
      const next = cloneDesign(prev);
      fn(next);
      separateHtmlRows(next);
      return next;
    });
  }, []);

  const undo = useCallback(() => {
    setDesignState((prev) => {
      const last = undoRef.current.pop();
      if (!prev || !last) return prev;
      redoRef.current.push(cloneDesign(prev));
      return last;
    });
  }, []);
  const redo = useCallback(() => {
    setDesignState((prev) => {
      const next = redoRef.current.pop();
      if (!prev || !next) return prev;
      undoRef.current.push(cloneDesign(prev));
      return next;
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
      if (e.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  // Autosave, 1.2 s after the last change. A stale revision means another tab saved: stop and say so.
  const skipFirstSave = useRef(true);
  useEffect(() => {
    if (!design) return;
    if (skipFirstSave.current) { skipFirstSave.current = false; return; }
    if (saveState === "conflict") return;
    setSaveState("saving");
    const t = setTimeout(() => {
      io.save(design, revisionRef.current)
        .then((res) => {
          revisionRef.current = res.revision;
          if (res.status) setStatusChip(res.status);
          setSaveState("saved");
        })
        .catch((err: Error & { code?: string }) => {
          if (err.code === "stale_revision" || err.code === "stale_draft_design") setSaveState("conflict");
          else { setSaveState("error"); toast({ title: "Save failed", description: err.message, variant: "destructive" }); }
        });
    }, 1200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [design, io.key]);

  // Live preview + live checks, 700 ms after the last change.
  useEffect(() => {
    if (!design) return;
    const t = setTimeout(() => {
      io.preview(design, { mode: previewAs, choices: pickChoices })
        .then((res) => { setPreviewHtml(res.html); setIssues(res.issues); })
        .catch(() => undefined);
    }, 700);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [design, io.key, previewAs, pickChoices]);

  // Rep view: a dropdown inside the preview iframe reports the option picked (the PICK_BRIDGE
  // script posts it up); the next preview renders with that choice, like the legacy editor.
  useEffect(() => {
    if (io.mode !== "draft") return;
    const listen = (e: MessageEvent) => {
      const d = e.data as { cmsPreviewPick?: boolean; key?: unknown; value?: unknown } | null;
      if (!d || d.cmsPreviewPick !== true || typeof d.key !== "string" || typeof d.value !== "string") return;
      setPickChoices((c) => ({ ...c, [d.key as string]: d.value as string }));
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [io.mode]);

  // ----- drag and drop ------------------------------------------------------
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  /** Where a droppable or block id sits: row index, column index and insertion index. */
  const locate = useCallback((d: EmailDesign, overId: string): [number, number, number] | null => {
    const col = /^col:(\d+):(\d+)$/.exec(overId);
    if (col) {
      const r = Number(col[1]); const c = Number(col[2]);
      return d.rows[r]?.columns[c] ? [r, c, d.rows[r].columns[c].blocks.length] : null;
    }
    return findBlock(d, overId);
  }, []);

  /**
   * A drop into the column holding a pasted email (Custom HTML block): the row index where a new full-width row
   * goes instead (above the email when dropped on its upper half or before it, below otherwise), or null when the
   * column holds no pasted email.
   */
  const besidePastedEmail = (d: EmailDesign, to: [number, number, number], overId: string, e: DragEndEvent): number | null => {
    const blocks = d.rows[to[0]].columns[to[1]].blocks;
    const htmlAt = blocks.findIndex((b) => b.type === "html");
    if (htmlAt < 0) return null;
    let after = to[2] > htmlAt;
    if (blocks[to[2]]?.id === overId && blocks[to[2]].type === "html") {
      const a = e.active.rect.current.translated;
      const o = e.over?.rect;
      after = a && o ? a.top + a.height / 2 > o.top + o.height / 2 : true;
    }
    return to[0] + (after ? 1 : 0);
  };

  const onDragStart = (e: DragStartEvent) => {
    setDragging(String(e.active.id));
    dragSnapshot.current = design ? cloneDesign(design) : null;
  };

  const onDragOver = (e: DragOverEvent) => {
    const activeId = String(e.active.id);
    const overId = e.over ? String(e.over.id) : null;
    if (!overId || activeId.startsWith("palette:")) return;
    setDesignState((prev) => {
      if (!prev) return prev;
      const from = findBlock(prev, activeId);
      const to = locate(prev, overId);
      if (!from || !to) return prev;
      if (from[0] === to[0] && from[1] === to[1]) return prev; // same column — sorting handles it
      if (prev.rows[to[0]].columns[to[1]].blocks.some((b) => b.type === "html")) return prev; // the pasted email's own row
      const next = cloneDesign(prev);
      const [block] = next.rows[from[0]].columns[from[1]].blocks.splice(from[2], 1);
      const insertAt = Math.min(to[2], next.rows[to[0]].columns[to[1]].blocks.length);
      next.rows[to[0]].columns[to[1]].blocks.splice(insertAt, 0, block);
      return next;
    });
  };

  const onDragEnd = (e: DragEndEvent) => {
    setDragging(null);
    const activeId = String(e.active.id);
    const overId = e.over ? String(e.over.id) : null;
    const snapshot = dragSnapshot.current;
    dragSnapshot.current = null;

    if (activeId.startsWith("palette:")) {
      const type = activeId.slice("palette:".length) as BlockType;
      if (!overId) return;
      setDesignState((prev) => {
        if (!prev) return prev;
        const next = cloneDesign(prev);
        if (overId === "canvas:empty") {
          // The first block on a blank canvas brings its own full-width zone.
          const row = newRow([100]);
          row.columns[0].blocks.push(newBlock(type));
          next.rows.push(row);
        } else {
          const to = locate(prev, overId);
          if (!to) return prev;
          const beside = besidePastedEmail(prev, to, overId, e);
          if (beside !== null) {
            const row = newRow([100]);
            row.columns[0].blocks.push(newBlock(type));
            next.rows.splice(beside, 0, row);
          } else {
            next.rows[to[0]].columns[to[1]].blocks.splice(to[2], 0, newBlock(type));
          }
        }
        if (snapshot) { undoRef.current.push(snapshot); redoRef.current = []; }
        return next;
      });
      return;
    }

    setDesignState((prev) => {
      if (!prev) return prev;
      let next = prev;
      if (overId && overId !== activeId) {
        const from = findBlock(prev, activeId);
        const to = locate(prev, overId);
        const beside = from && to && !(from[0] === to[0] && from[1] === to[1]) ? besidePastedEmail(prev, to, overId, e) : null;
        if (from && beside !== null) {
          next = cloneDesign(prev);
          const [block] = next.rows[from[0]].columns[from[1]].blocks.splice(from[2], 1);
          const row = newRow([100]);
          row.columns[0].blocks.push(block);
          next.rows.splice(beside, 0, row);
          // The row it left may now be empty.
          if (next.rows[from[0] + (beside <= from[0] ? 1 : 0)]?.columns.every((c) => c.blocks.length === 0)) {
            next.rows.splice(from[0] + (beside <= from[0] ? 1 : 0), 1);
          }
        } else if (from && to && from[0] === to[0] && from[1] === to[1] && from[2] !== to[2]) {
          next = cloneDesign(prev);
          const col = next.rows[from[0]].columns[from[1]].blocks;
          const [block] = col.splice(from[2], 1);
          col.splice(Math.min(to[2], col.length), 0, block);
        }
      }
      if (snapshot && JSON.stringify(next) !== JSON.stringify(snapshot)) {
        undoRef.current.push(snapshot);
        redoRef.current = [];
      }
      return next;
    });
  };

  const onDragCancel = () => {
    setDragging(null);
    if (dragSnapshot.current) setDesignState(dragSnapshot.current);
    dragSnapshot.current = null;
  };

  // ----- actions ------------------------------------------------------------
  const selectedBlock = useMemo(() => {
    if (!design || !selected || selected === "settings") return null;
    return allBlocks(design).find((b) => b.id === selected) ?? null;
  }, [design, selected]);

  const publish = () => {
    if (!io.publish) return;
    const blockers = issues.filter((i) => i.level === "block");
    if (blockers.length > 0) {
      toast({ title: "Fix the red issues first", description: blockers[0].message, variant: "destructive" });
      return;
    }
    setChangeNote("");
    setPublishOpen(true);
  };
  const confirmPublish = async () => {
    if (!io.publish) return;
    setPublishing(true);
    try {
      const res = await io.publish(changeNote.trim());
      setStatusChip(res.status);
      setPublishOpen(false);
      toast({ title: res.note });
    } catch (err) {
      toast({ title: "Publish refused", description: (err as Error).message, variant: "destructive" });
    } finally {
      setPublishing(false);
    }
  };

  const deleteBlock = (id: string) => {
    const b = selectedBlock && selectedBlock.id === id ? selectedBlock : allBlocks(design!).find((x) => x.id === id);
    if (b?.lock?.remove || b?.required) {
      toast({ title: "This block is fixed", description: "It is required in this layout and cannot be removed.", variant: "destructive" });
      return;
    }
    update((d) => {
      const at = findBlock(d, id);
      if (at) d.rows[at[0]].columns[at[1]].blocks.splice(at[2], 1);
    });
    setSelected(null);
  };

  if (detailQ.isLoading || !design) {
    return <div className="p-10 flex justify-center"><Loader2 className="h-6 w-6 animate-spin" /></div>;
  }
  const blockers = issues.filter((i) => i.level === "block");
  const warns = issues.filter((i) => i.level === "warn");

  return (
    <div className={fullscreen ? "fixed inset-0 z-50 flex flex-col bg-background" : `flex flex-col ${io.heightClass ?? "h-[calc(100vh-6rem)]"}`}>
      {dialog}
      <ImagePickerDialog
        open={picking !== null}
        onClose={() => setPicking(null)}
        onPick={(img: EmailImage) => {
          const target = picking?.blockId;
          if (!target) return;
          const marker = picking?.marker;
          update((d) => {
            const at = findBlock(d, target);
            if (!at) return;
            const b = d.rows[at[0]].columns[at[1]].blocks[at[2]];
            if (marker) {
              b.html = setHtmlPicture(b.html ?? "", marker, img.path, img.alt || img.fileName.replace(/\.[a-z0-9]+$/i, ""));
              return;
            }
            b.src = img.path;
            if (!b.alt) b.alt = img.alt || img.fileName.replace(/\.[a-z0-9]+$/i, "");
          });
        }}
      />
      <Dialog open={publishOpen} onOpenChange={(o) => { if (!publishing) setPublishOpen(o); }}>
        <DialogContent className="sm:max-w-lg" data-testid="dialog-publish-layout">
          <DialogHeader>
            <DialogTitle>{io.publishedBefore?.() ? "Publish this layout again?" : "Publish this layout?"}</DialogTitle>
            <DialogDescription>
              The compiled email is frozen as a new version. Templates will use exactly these bytes; later edits open a new draft version.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="layout-change-note">
              {io.publishedBefore?.()
                ? <>What changed in this version? <span className="text-red-600">*</span></>
                : <>Note <span className="font-normal text-muted-foreground">(optional)</span></>}
            </Label>
            <Textarea
              id="layout-change-note"
              rows={3}
              value={changeNote}
              onChange={(e) => setChangeNote(e.target.value)}
              placeholder={io.publishedBefore?.() ? "For example: new hero picture and updated mandatory information." : "Anything the library should know about this version."}
              maxLength={1000}
              data-testid="input-change-note"
            />
            {io.publishedBefore?.() && (
              <p className="text-[11px] text-muted-foreground">Required when publishing again: it is kept with the version and in the audit log.</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPublishOpen(false)} disabled={publishing}>Cancel</Button>
            <Button onClick={confirmPublish} disabled={publishing || (!!io.publishedBefore?.() && !changeNote.trim())} data-testid="button-confirm-publish">
              {publishing && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />} Publish
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <HtmlImportDialog
        open={importing !== null}
        whole={importing?.whole ?? false}
        onClose={() => setImporting(null)}
        onImported={(res) => {
          const target = importing;
          if (!target) return;
          if (target.whole && res.design) {
            // The pasted email replaces the rows and brings its look (brand colour, text colour, font, page
            // background), so the layout's own blocks (buttons, mandatory information, footer) match it.
            update((d) => {
              d.rows = res.design!.rows as EmailRow[];
              d.settings = { ...d.settings, ...(res.look ?? {}) };
            });
            setSelected(null);
          } else if (target.blockId) {
            update((d) => {
              const at = findBlock(d, target.blockId!);
              if (!at) return;
              const b = d.rows[at[0]].columns[at[1]].blocks[at[2]];
              b.html = res.block.html;
              b.css = res.block.css;
            });
          }
        }}
      />

      {/* Header */}
      <div className="flex items-center gap-3 border-b bg-background px-4 py-2">
        {io.backTo && <Link to={io.backTo} className="text-sm text-muted-foreground hover:underline">← Library</Link>}
        <h1 className="font-semibold text-sm truncate">{io.title}</h1>
        {statusChip && (
          <Badge variant="outline" className={statusChip.published ? "border-emerald-300 text-emerald-700" : ""}>
            {statusChip.label}
          </Badge>
        )}
        <span className="text-xs text-muted-foreground w-24">
          {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved" : saveState === "error" ? "Save failed" : ""}
        </span>
        {saveState === "conflict" && (
          <span className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-0.5">
            Someone else saved this layout — <button className="underline" onClick={() => window.location.reload()}>reload</button> to continue.
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={undo} aria-label="Undo"><Undo2 className="h-4 w-4" /></Button>
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={redo} aria-label="Redo"><Redo2 className="h-4 w-4" /></Button>
          <Separator orientation="vertical" className="h-5" />
          <Button size="sm" variant={mode === "design" ? "secondary" : "ghost"} className="h-7" onClick={() => setMode("design")}>
            <Pencil className="h-3.5 w-3.5 mr-1" /> Design
          </Button>
          <Button size="sm" variant={mode === "preview" ? "secondary" : "ghost"} className="h-7" onClick={() => setMode("preview")}>
            <Eye className="h-3.5 w-3.5 mr-1" /> Preview
          </Button>
          {io.mode === "library" && canPasteHtml && (
            <Button size="sm" variant="ghost" className="h-7" onClick={() => setImporting({ whole: true })} title="Paste a whole email designed in another tool" data-testid="button-paste-whole-email">
              <FileInput className="h-3.5 w-3.5 mr-1" /> Paste HTML
            </Button>
          )}
          <Button
            size="icon" variant="ghost" className="h-7 w-7"
            onClick={() => setFullscreen((f) => !f)}
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            title={fullscreen ? "Exit full screen (Esc)" : "Full screen"}
          >
            {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </Button>
          {io.publish && (
            <>
              <Separator orientation="vertical" className="h-5" />
              <Button size="sm" className="h-7" onClick={publish} disabled={saveState === "conflict"}>
                <UploadCloud className="h-3.5 w-3.5 mr-1" /> Publish
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-1 min-h-0">
        {/* Palette */}
        <DndContext sensors={sensors} onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
          <aside className="shrink-0 bg-muted/20 p-2 space-y-1.5 overflow-y-auto" style={{ width: leftPanel.width }}>
            <div className="text-[10px] font-semibold uppercase text-muted-foreground px-1">Blocks — drag in</div>
            {BLOCK_TYPES.filter((t) => t !== "html" || canPasteHtml).map((t) => <PaletteItem key={t} type={t} />)}
          </aside>

          <ResizeHandle side="left" width={leftPanel.width} onResize={leftPanel.setWidth} onReset={leftPanel.reset} label="Blocks panel width" />

          {/* Canvas or preview */}
          <main className="flex-1 min-w-0 overflow-y-auto bg-muted/40" onClick={() => setSelected(null)}>
            {mode === "preview" ? (
              <div className="p-4">
                <div className="mb-2 flex items-center justify-center gap-1.5">
                  <Button size="sm" variant={previewWidth === "desktop" ? "secondary" : "ghost"} className="h-7" onClick={() => setPreviewWidth("desktop")}>
                    <Monitor className="h-3.5 w-3.5 mr-1" /> Desktop
                  </Button>
                  <Button size="sm" variant={previewWidth === "tablet" ? "secondary" : "ghost"} className="h-7" onClick={() => setPreviewWidth("tablet")}>
                    <Tablet className="h-3.5 w-3.5 mr-1" /> iPad
                  </Button>
                  <Button size="sm" variant={previewWidth === "phone" ? "secondary" : "ghost"} className="h-7" onClick={() => setPreviewWidth("phone")}>
                    <Smartphone className="h-3.5 w-3.5 mr-1" /> Phone
                  </Button>
                  {io.mode === "draft" && (
                    <>
                      <Separator orientation="vertical" className="h-5 mx-1" />
                      <span className="inline-flex rounded-md border overflow-hidden text-[11px]" role="group" aria-label="Preview as">
                        {([["rep", "Rep view"], ["doctor", "Doctor's email"]] as const).map(([m, text]) => (
                          <button
                            key={m}
                            type="button"
                            aria-pressed={previewAs === m}
                            onClick={() => setPreviewAs(m)}
                            className={`px-2 py-1 ${previewAs === m ? "bg-indigo-600 text-white" : "bg-background hover:bg-muted"}`}
                            data-testid={`preview-as-${m}`}
                          >
                            {text}
                          </button>
                        ))}
                      </span>
                    </>
                  )}
                </div>
                {/* Rep view needs the tiny bridge script (a dropdown posts its pick up), so only then
                    may the sandbox run scripts; the HTML itself is server-compiled either way. */}
                <iframe
                  title="Email preview"
                  sandbox={io.mode === "draft" && previewAs === "rep" ? "allow-scripts" : ""}
                  srcDoc={io.mode === "draft" && previewAs === "rep" ? previewHtml + PICK_BRIDGE : previewHtml}
                  className={`mx-auto block bg-white rounded-lg border ${fullscreen ? "h-[calc(100vh-7rem)]" : "h-[calc(100vh-12rem)]"}`}
                  style={{ width: previewWidth === "desktop" ? "100%" : previewWidth === "tablet" ? 820 : 390, maxWidth: "100%" }}
                />
              </div>
            ) : (
              <div className="mx-auto my-5 w-[640px] max-w-full px-2 space-y-2" style={{ background: "transparent" }}>
                <div className="rounded-xl p-3 space-y-2" style={{ background: design.settings.background }}>
                  <div className="rounded-xl bg-white shadow-sm p-3 space-y-2">
                    {design.rows.map((row, rIdx) => (
                      <div key={row.id}>
                        <div
                          className="group/row relative rounded-md p-1.5"
                          style={row.background === "primary" ? { background: design.settings.primary + "22" } : row.background && row.background !== "none" ? { background: row.background + "22" } : undefined}
                        >
                          <RowToolbar
                            row={row} rIdx={rIdx} total={design.rows.length} design={design}
                            onChange={update} onToast={(m) => toast({ title: m, variant: "destructive" })}
                            onConfirm={(n) => confirm({ title: `Delete this row and its ${n} blocks?`, confirmLabel: "Delete row", description: "Every block in the row goes. To remove one block, select it and use its delete button." })}
                          />
                          <div className="flex gap-2">
                            {row.columns.map((col, cIdx) => (
                              <div key={cIdx} style={{ width: `${col.width}%` }} className="min-w-0 flex">
                                <ColumnArea rowIdx={rIdx} colIdx={cIdx} blocks={col.blocks} d={design} selectedId={typeof selected === "string" ? selected : null} onSelect={setSelected} />
                              </div>
                            ))}
                          </div>
                        </div>
                        <div className="py-1 opacity-0 hover:opacity-100 focus-within:opacity-100 flex">
                          <AddRowButton onAdd={(widths) => update((d) => d.rows.splice(rIdx + 1, 0, newRow(widths)))} />
                        </div>
                      </div>
                    ))}
                    {design.rows.length === 0 && (
                      <div className="space-y-2">
                        <EmptyCanvasDrop />
                        <div className="flex"><AddRowButton onAdd={(widths) => update((d) => d.rows.push(newRow(widths)))} /></div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </main>

          <DragOverlay>
            {dragging ? (
              <div className="rounded-md border bg-white px-3 py-1.5 text-xs shadow-lg">
                {dragging.startsWith("palette:") ? BLOCK_LABEL[dragging.slice(8) as BlockType] : "Move block"}
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>

        <ResizeHandle side="right" width={rightPanel.width} onResize={rightPanel.setWidth} onReset={rightPanel.reset} label="Settings panel width" />

        {/* Inspector + issues */}
        <aside className="shrink-0 bg-background overflow-y-auto" style={{ width: rightPanel.width }}>
          <div className="p-3 space-y-3">
            <div className="flex gap-1.5">
              <Button size="sm" variant={selected === "settings" ? "secondary" : "outline"} className="h-7 flex-1" onClick={() => setSelected("settings")}>
                Colours &amp; font
              </Button>
            </div>
            {selected === "settings" && <SettingsPanel design={design} onChange={update} draft={io.mode === "draft"} />}
            {selectedBlock && selectedBlock.type === "html" && (
              <HtmlBlockInspector
                key={selectedBlock.id}
                b={selectedBlock}
                access={htmlAccess}
                contentLocked={selectedBlock.lock?.content === true}
                onChange={(fn) => update((d) => { const at = findBlock(d, selectedBlock.id); if (at) fn(d.rows[at[0]].columns[at[1]].blocks[at[2]]); })}
                onPickPicture={(marker) => setPicking({ blockId: selectedBlock.id, marker })}
                onDelete={() => deleteBlock(selectedBlock.id)}
                onPaste={() => setImporting({ whole: false, blockId: selectedBlock.id })}
              />
            )}
            {selectedBlock && selectedBlock.type !== "html" && (
              <Inspector
                key={selectedBlock.id}
                b={selectedBlock}
                mode={io.mode}
                settings={design.settings}
                tokens={io.insertTokens ?? (crmEmailOn ? SALESFORCE_INSERT_TOKENS : MERGE_FIELD_TOKENS)}
                onCreateField={io.onCreateField}
                onChange={(fn) => update((d) => { const at = findBlock(d, selectedBlock.id); if (at) fn(d.rows[at[0]].columns[at[1]].blocks[at[2]]); })}
                onPickImage={() => setPicking({ blockId: selectedBlock.id })}
                onDelete={() => deleteBlock(selectedBlock.id)}
              />
            )}
            {!selectedBlock && selected !== "settings" && (
              <p className="text-xs text-muted-foreground">Click a block to edit it, or drag new blocks in from the left.</p>
            )}

            <Separator />
            <div>
              <div className="text-[10px] font-semibold uppercase text-muted-foreground mb-1.5">Checks</div>
              {issues.length === 0 && <p className="text-xs text-emerald-700">All good — ready to publish.</p>}
              <ul className="space-y-1.5">
                {[...blockers, ...warns].map((i, n) => (
                  <li key={`${i.key}-${n}`}>
                    <button
                      type="button"
                      className={`w-full text-left text-xs rounded border px-2 py-1.5 ${i.level === "block" ? "border-red-200 bg-red-50 text-red-800" : "border-amber-200 bg-amber-50 text-amber-800"}`}
                      onClick={() => { if (i.blockId) { setSelected(i.blockId); setMode("design"); } }}
                    >
                      <AlertTriangle className="inline h-3 w-3 mr-1 -mt-0.5" />
                      {i.message}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
function RowToolbar({
  row, rIdx, total, design, onChange, onToast, onConfirm,
}: {
  row: EmailDesign["rows"][number]; rIdx: number; total: number; design: EmailDesign;
  onChange: (fn: (d: EmailDesign) => void) => void; onToast: (msg: string) => void;
  onConfirm: (blockCount: number) => Promise<boolean>;
}) {
  const fixed = row.columns.some((c) => c.blocks.some((b) => b.lock?.remove || b.required));
  return (
    <div className="absolute -right-1 -top-2.5 z-10 hidden group-hover/row:flex items-center gap-0.5 rounded-full border bg-white px-1 py-0.5 shadow-sm">
      <Select
        value={row.background === "primary" ? "primary" : row.background && row.background !== "none" ? "custom" : "none"}
        onValueChange={(v) => onChange((d) => { d.rows[rIdx].background = v === "none" ? undefined : v === "primary" ? "primary" : design.settings.primary; })}
      >
        <SelectTrigger className="h-6 w-[88px] text-[10px] border-0 shadow-none"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="none">No colour</SelectItem>
          <SelectItem value="primary">Brand band</SelectItem>
          <SelectItem value="custom">Custom…</SelectItem>
        </SelectContent>
      </Select>
      {row.background && row.background !== "none" && row.background !== "primary" && (
        <input
          type="color"
          className="h-5 w-6 cursor-pointer border-0 bg-transparent p-0"
          value={row.background}
          onChange={(e) => onChange((d) => { d.rows[rIdx].background = e.target.value; })}
          aria-label="Row colour"
        />
      )}
      <Button size="icon" variant="ghost" className="h-5 w-5" disabled={rIdx === 0} aria-label="Move row up"
        onClick={() => onChange((d) => { const [r] = d.rows.splice(rIdx, 1); d.rows.splice(rIdx - 1, 0, r); })}>
        <ArrowUp className="h-3 w-3" />
      </Button>
      <Button size="icon" variant="ghost" className="h-5 w-5" disabled={rIdx === total - 1} aria-label="Move row down"
        onClick={() => onChange((d) => { const [r] = d.rows.splice(rIdx, 1); d.rows.splice(rIdx + 1, 0, r); })}>
        <ArrowDown className="h-3 w-3" />
      </Button>
      <Button size="icon" variant="ghost" className="h-5 w-5 text-red-600" aria-label="Delete row"
        onClick={async () => {
          if (fixed) { onToast("This row holds a fixed block and cannot be deleted."); return; }
          const count = row.columns.reduce((n, c) => n + c.blocks.length, 0);
          if (count > 1 && !(await onConfirm(count))) return;
          onChange((d) => d.rows.splice(rIdx, 1));
        }}>
        <Trash2 className="h-3 w-3" />
      </Button>
    </div>
  );
}

/** The email's colours and font: the layout sets them first, and a template draft may change its own copy. */
function SettingsPanel({ design, onChange, draft }: { design: EmailDesign; onChange: (fn: (d: EmailDesign) => void) => void; draft?: boolean }) {
  const s = design.settings;
  const color = (label: string, key: keyof EmailDesign["settings"]) => (
    <div className="flex items-center justify-between gap-2">
      <Label className="text-xs">{label}</Label>
      <input
        type="color"
        value={String(s[key])}
        onChange={(e) => onChange((d) => { (d.settings as unknown as Record<string, unknown>)[key] = e.target.value; })}
        className="h-7 w-10 cursor-pointer rounded border p-0.5"
        aria-label={label}
      />
    </div>
  );
  return (
    <div className="space-y-2.5 rounded-md border p-2.5">
      {color("Brand colour", "primary")}
      {color("Text on brand colour", "onPrimary")}
      {color("Body text", "ink")}
      {color("Page background", "background")}
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs">Font</Label>
        <Select value={s.font} onValueChange={(v) => onChange((d) => { d.settings.font = v as EmailDesign["settings"]["font"]; })}>
          <SelectTrigger className="h-7 w-40 text-xs" style={{ fontFamily: FONT_STACK[s.font] }}><SelectValue /></SelectTrigger>
          <SelectContent className="max-h-80">
            {/* Grouped, each name shown in its own font. */}
            {FONT_GROUPS.map((g) => (
              <SelectGroup key={g}>
                <SelectLabel className="text-[10px] uppercase text-muted-foreground">{g}</SelectLabel>
                {FONT_KEYS.filter((f) => FONT_GROUP[f] === g).map((f) => (
                  <SelectItem key={f} value={f} style={{ fontFamily: FONT_STACK[f] }}>{FONT_LABEL[f]}</SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p className="text-[10px] text-muted-foreground">
        {draft
          ? "Started from the layout. Changes here apply to this template only; the layout in the library stays as it is."
          : "Templates made from this layout start with these, and may change them."}
      </p>
    </div>
  );
}

function Inspector({
  b, mode, settings, tokens, onCreateField, onChange, onPickImage, onDelete,
}: {
  b: EmailBlock;
  mode: "library" | "draft";
  settings: EmailDesignSettings;
  tokens: InsertToken[];
  onCreateField?: (kind: "text" | "picklist", done: (key: string) => void) => void;
  onChange: (fn: (b: EmailBlock) => void) => void;
  onPickImage: () => void;
  onDelete: () => void;
}) {
  const htmlRef = useRef<HTMLTextAreaElement | null>(null);
  const crmEmailOn = useCrmFunctions().email_template;
  const set = <K extends keyof EmailBlock>(key: K, value: EmailBlock[K]) => onChange((x) => { x[key] = value; });
  const contentLocked = b.lock?.content === true;
  const styleLocked = b.lock?.style === true;

  const textField = (label: string, key: "text" | "subtext" | "alt", max = 300) => (
    <div>
      <Label className="text-xs">{label}</Label>
      <Input className="h-8 text-sm" maxLength={max} value={b[key] ?? ""} disabled={contentLocked} onChange={(e) => set(key, e.target.value)} />
    </div>
  );

  return (
    <div className="space-y-2.5 rounded-md border p-2.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold">{BLOCK_LABEL[b.type]}</span>
        <Button size="icon" variant="ghost" className="h-6 w-6 text-red-600" onClick={onDelete} aria-label="Delete block">
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      </div>
      {contentLocked && <p className="text-[10px] text-amber-700">The content of this block is locked.</p>}

      {(b.type === "logo" || b.type === "image" || b.type === "hero" || b.type === "footer") && (
        <div className="space-y-1.5">
          <Button size="sm" variant="outline" className="h-7 w-full text-xs" onClick={onPickImage} disabled={contentLocked}>
            <ImageIcon className="h-3.5 w-3.5 mr-1" /> {b.src ? "Change picture" : "Pick a picture"}
          </Button>
          {b.src && (
            <div className="flex items-center gap-1.5">
              <img src={b.src} alt="" className="h-8 w-12 object-contain border rounded" />
              <Button size="sm" variant="ghost" className="h-6 text-[10px]" disabled={contentLocked} onClick={() => set("src", null)}>Remove</Button>
            </div>
          )}
          {textField("Alternative text", "alt", 200)}
        </div>
      )}

      {(b.type === "headline" || b.type === "button") && textField(b.type === "button" ? "Label" : "Headline", "text")}
      {b.type === "hero" && (
        <>
          {textField("Claim", "text", 200)}
          {textField("Line under the claim", "subtext", 300)}
        </>
      )}

      {(b.type === "text" || b.type === "mandatory") && (
        <div>
          <Label className="text-xs">Text</Label>
          <TextTools
            taRef={htmlRef}
            value={b.html ?? ""}
            onChange={(html) => set("html", html)}
            disabled={contentLocked}
            settings={settings}
            tokens={tokens}
            onCreateField={onCreateField}
          />
          <Textarea
            ref={htmlRef}
            rows={b.type === "mandatory" ? 5 : 9}
            className="text-xs font-mono rounded-t-none border-t-0 focus-visible:ring-0"
            value={b.html ?? ""}
            disabled={contentLocked}
            onChange={(e) => set("html", e.target.value)}
          />
          <p className="text-[10px] text-muted-foreground mt-0.5">
            Select text, then use the tools above. Paragraphs as &lt;p&gt;…&lt;/p&gt;; anything unsafe is removed by the server.
          </p>
        </div>
      )}

      {b.type === "button" && (
        <div>
          <Label className="text-xs">Link (https, mailto or tel)</Label>
          <Input className="h-8 text-sm" value={b.href ?? ""} disabled={contentLocked} onChange={(e) => set("href", e.target.value)} />
        </div>
      )}
      {b.type === "image" && (
        <div>
          <Label className="text-xs">Click opens (optional)</Label>
          <Input className="h-8 text-sm" value={b.href ?? ""} disabled={contentLocked} onChange={(e) => set("href", e.target.value)} />
        </div>
      )}

      {(b.type === "logo" || b.type === "image") && (
        <div>
          <Label className="text-xs">Width: {b.width ?? 0} px</Label>
          <input
            type="range" min={40} max={600} step={4} value={b.width ?? 200} disabled={styleLocked}
            onChange={(e) => set("width", Number(e.target.value))} className="w-full"
          />
        </div>
      )}
      {(b.type === "logo" || b.type === "image" || b.type === "button") && (
        <div className="flex items-center justify-between gap-2">
          <Label className="text-xs">Align</Label>
          <Select value={b.align ?? "left"} onValueChange={(v) => set("align", v as EmailBlock["align"])} disabled={styleLocked}>
            <SelectTrigger className="h-7 w-28 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="left">Left</SelectItem>
              <SelectItem value="center">Centre</SelectItem>
              <SelectItem value="right">Right</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
      {b.type === "spacer" && (
        <div>
          <Label className="text-xs">Height: {b.height ?? 16} px</Label>
          <input type="range" min={4} max={120} step={4} value={b.height ?? 16} disabled={styleLocked}
            onChange={(e) => set("height", Number(e.target.value))} className="w-full" />
        </div>
      )}
      {b.type === "footer" && (
        <div>
          <Label className="text-xs">Footer lines (one per line, up to 4)</Label>
          <Textarea
            rows={3} className="text-xs" disabled={contentLocked}
            value={(b.lines ?? []).join("\n")}
            onChange={(e) => set("lines", e.target.value.split("\n").slice(0, 4))}
          />
        </div>
      )}

      {mode === "library" ? (
        <>
          <Separator />
          <div className="space-y-1.5">
            <div className="text-[10px] font-semibold uppercase text-muted-foreground flex items-center gap-1"><Lock className="h-3 w-3" /> Locks for drafts</div>
            {([["content", "Content fixed"], ["style", "Look fixed"], ["move", "Position fixed"], ["remove", "Cannot be removed"]] as const).map(([key, label]) => (
              <div key={key} className="flex items-center justify-between">
                <Label className="text-xs">{label}</Label>
                <Switch
                  checked={b.lock?.[key] === true}
                  onCheckedChange={(v) => onChange((x) => { x.lock = { ...x.lock, [key]: v || undefined }; if (!Object.values(x.lock).some(Boolean)) x.lock = undefined; })}
                />
              </div>
            ))}
            <div className="flex items-center justify-between">
              <Label className="text-xs">Required to publish</Label>
              <Switch checked={b.required === true} onCheckedChange={(v) => onChange((x) => { x.required = v || undefined; })} />
            </div>
            <p className="text-[10px] text-muted-foreground">Locks bind the {crmEmailOn ? "CRM drafts" : "drafts"} made from this layout; the server enforces them.</p>
          </div>
        </>
      ) : (b.lock?.content || b.lock?.style || b.lock?.move || b.lock?.remove || b.required) ? (
        <p className="text-[10px] text-amber-700 flex items-center gap-1">
          <Lock className="h-3 w-3" /> Parts of this block are fixed by the layout and cannot be changed in a template.
        </p>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The text toolbar: formatting plus every placeholder, right above the text
// area. Only markup the server-side sanitiser keeps is offered — colours from
// the layout's palette, the sanctioned font sizes, https/mailto/tel links.
// ---------------------------------------------------------------------------
function TextTools({
  taRef, value, onChange, disabled, settings, tokens, onCreateField,
}: {
  taRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (html: string) => void;
  disabled: boolean;
  settings: EmailDesignSettings;
  tokens: InsertToken[];
  onCreateField?: (kind: "text" | "picklist", done: (key: string) => void) => void;
}) {
  const read = () => {
    const el = taRef.current;
    if (!el || el.selectionStart == null) return null;
    return { s: el.selectionStart, e: el.selectionEnd ?? el.selectionStart };
  };
  const apply = (next: string, caret: number) => {
    onChange(next);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) { el.focus(); el.setSelectionRange(caret, caret); }
    });
  };
  /** Wrap the selected text; without a selection nothing happens (the hint says to select first). */
  const wrap = (open: string, close: string) => {
    const r = read();
    if (!r || r.s === r.e) return;
    apply(value.slice(0, r.s) + open + value.slice(r.s, r.e) + close + value.slice(r.e), r.e + open.length + close.length);
  };
  const insert = (text: string) => {
    const r = read();
    const s = r ? r.s : value.length;
    const e = r ? r.e : s;
    apply(value.slice(0, s) + text + value.slice(e), s + text.length);
  };
  const wrapList = (tag: "ul" | "ol") => {
    const r = read();
    if (!r || r.s === r.e) return;
    const items = value.slice(r.s, r.e).split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (items.length === 0) return;
    const html = `<${tag}>${items.map((l) => `<li>${l}</li>`).join("")}</${tag}>`;
    apply(value.slice(0, r.s) + html + value.slice(r.e), r.s + html.length);
  };
  const link = () => {
    const r = read();
    if (!r || r.s === r.e) return;
    const url = window.prompt("Link address (https://, mailto: or tel:)", "https://");
    if (!url || !/^(https:\/\/|mailto:|tel:)/i.test(url.trim())) return;
    wrap(`<a href="${url.trim()}">`, "</a>");
  };

  const Tool = ({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) => (
    <Button type="button" size="icon" variant="ghost" className="h-7 w-7" disabled={disabled} onClick={onClick} aria-label={label} title={label}>
      {children}
    </Button>
  );
  const swatches: Array<[string, string]> = [
    ["Text colour", settings.ink],
    ["Brand colour", settings.primary],
    ["Muted grey", "#5b5b59"],
  ];
  const groups = [...new Set(tokens.map((t) => t.group))];

  return (
    <div className="mt-1 flex flex-wrap items-center gap-0.5 rounded-t-md border border-b-0 bg-muted/50 px-1 py-1">
      <Tool label="Bold" onClick={() => wrap("<strong>", "</strong>")}><Bold className="h-3.5 w-3.5" /></Tool>
      <Tool label="Italic" onClick={() => wrap("<em>", "</em>")}><Italic className="h-3.5 w-3.5" /></Tool>
      <Tool label="Underline" onClick={() => wrap("<u>", "</u>")}><Underline className="h-3.5 w-3.5" /></Tool>
      <Separator orientation="vertical" className="h-4 mx-0.5" />
      <Tool label="Bulleted list from the selected lines" onClick={() => wrapList("ul")}><List className="h-3.5 w-3.5" /></Tool>
      <Tool label="Numbered list from the selected lines" onClick={() => wrapList("ol")}><ListOrdered className="h-3.5 w-3.5" /></Tool>
      <Tool label="Link the selected text" onClick={link}><Link2 className="h-3.5 w-3.5" /></Tool>
      <Separator orientation="vertical" className="h-4 mx-0.5" />
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" size="icon" variant="ghost" className="h-7 w-7" disabled={disabled} aria-label="Text colour" title="Text colour">
            <Palette className="h-3.5 w-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto p-2">
          <div className="flex gap-1.5">
            {swatches.map(([label, hex]) => (
              <button
                key={hex} type="button" title={`${label} (${hex})`} aria-label={label}
                className="h-7 w-7 rounded-md border hover:scale-110 transition-transform"
                style={{ background: hex }}
                onClick={() => wrap(`<span style="color:${hex}">`, "</span>")}
              />
            ))}
          </div>
          <p className="text-[10px] text-muted-foreground mt-1.5 max-w-[180px]">
            Only the layout's palette survives into the email — other colours are removed.
          </p>
        </PopoverContent>
      </Popover>
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" size="icon" variant="ghost" className="h-7 w-7" disabled={disabled} aria-label="Font size" title="Font size">
            <Type className="h-3.5 w-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto p-1.5">
          <div className="flex items-end gap-1">
            {INLINE_FONT_SIZES.map((n) => (
              <button
                key={n} type="button" title={`${n} px`}
                className="rounded px-1.5 py-0.5 hover:bg-muted font-medium"
                style={{ fontSize: Math.min(n, 18) }}
                onClick={() => wrap(`<span style="font-size:${n}px">`, "</span>")}
              >
                {n}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
      <div className="ml-auto" />
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" size="sm" variant="outline" className="h-7 text-[11px]" disabled={disabled}>
            <Braces className="h-3.5 w-3.5 mr-1" /> Insert field
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64 p-0 max-h-72 overflow-y-auto">
          {groups.map((group) => (
            <div key={group} className="py-1">
              <div className="px-3 py-1 text-[10px] font-semibold uppercase text-muted-foreground sticky top-0 bg-popover">{group}</div>
              {tokens.filter((t) => t.group === group).map((t) => (
                <button
                  key={t.token} type="button"
                  className="w-full px-3 py-1.5 text-left text-xs hover:bg-muted"
                  onClick={() => insert(`{{${t.token}}}`)}
                >
                  <span className="font-medium">{t.label}</span>
                  <span className="float-right font-mono text-[10px] text-muted-foreground">{"{{"}{t.token}{"}}"}</span>
                  {t.hint && <div className="text-[10px] text-muted-foreground">{t.hint}</div>}
                </button>
              ))}
            </div>
          ))}
          {onCreateField && (
            <div className="py-1 border-t">
              <div className="px-3 py-1 text-[10px] font-semibold uppercase text-muted-foreground">New rep field</div>
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-xs hover:bg-muted"
                data-testid="create-text-field"
                onClick={() => onCreateField("text", (key) => insert(`{{${key}}}`))}
              >
                <span className="font-medium">Text the rep types…</span>
                <div className="text-[10px] text-muted-foreground">An input box on the iPad; its text lands where the field sits.</div>
              </button>
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-xs hover:bg-muted"
                data-testid="create-picklist-field"
                onClick={() => onCreateField("picklist", (key) => insert(`{{${key}}}`))}
              >
                <span className="font-medium">Picklist the rep chooses from…</span>
                <div className="text-[10px] text-muted-foreground">You define the options; the rep picks one on the iPad.</div>
              </button>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
