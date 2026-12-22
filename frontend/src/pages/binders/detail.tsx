import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive, ArchiveRestore, ArrowDown, ArrowUp, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Eye, FilePlus, Files,
  Filter, Folder, FolderInput, FolderOpen, FolderPlus, GripVertical, Image as ImageIcon, LayoutList, Library,
  CircleCheck, ClipboardList, Link2, ListTree, Loader2, Lock, MoreHorizontal, Pencil, Plus, Search, Settings2, ShieldCheck, Trash2, Unlock,
  Wand2, X,
} from "lucide-react";
import { apiDelete, apiFetch, apiPatch, apiPost } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { DocumentBulkToolbar } from "@/components/documents/DocumentBulkToolbar";
import { AddExistingDocumentsDialog } from "@/components/binders/AddExistingDocumentsDialog";
import { ArchiveDialog, BinderSettingsDialog, MoveDialog, SectionNameDialog, VisibilityDialog } from "@/components/binders/BinderDialogs";
import { LifecycleBadge, VisibilityBadge } from "@/components/binders/BinderBadges";
import { BinderVersionHistory, BindingDialog, LockDialog } from "@/components/binders/BinderLockBinding";
import { FilingRuleDialog } from "@/components/binders/FilingRuleDialog";
import { PlannedDocumentDialog } from "@/components/binders/PlannedDocumentDialog";
import { CompliancePackagePanel, useComplianceEnabled, type CompliancePackage } from "@/components/binders/CompliancePackagePanel";
import { FileDropZone } from "@/components/documents/FileDropZone";
import { ArchivedBadge } from "@/components/documents/ArchivedBadge";
import { stashDroppedFiles } from "@/lib/pendingUploads";
import {
  BINDERS_KEY, DND_DOC, DND_SECTION, binderDetailKey, boundLabel, fetchBinderDetail, hasDragType, nudgeIds, readDrag,
  reorderIds, sectionLabel,
  type BinderOutline, type BinderRow, type DragDoc, type DragSection, type OutlineMember, type OutlineSection,
  type PlannedSlot,
} from "@/components/binders/binderApi";

type Layout = "outline" | "compact";
type ShowFilter = "all" | "direct" | "bound" | "unbound" | "auto" | "manual";
const LAYOUT_KEY = "binders.layout";
const PAGE_SIZE = 50;

type Row =
  | { kind: "section"; section: OutlineSection }
  | { kind: "doc"; member: OutlineMember; section: OutlineSection }
  | { kind: "pager"; section: OutlineSection }
  | { kind: "planned"; slot: PlannedSlot; section: OutlineSection };

type Pending =
  | { kind: "create"; parentId: number | null; title: string }
  | { kind: "rename"; section: OutlineSection }
  | { kind: "number"; section: OutlineSection }
  | { kind: "moveSection"; section: OutlineSection }
  | { kind: "moveDoc"; member: OutlineMember; fromId: number }
  | { kind: "delete"; section: OutlineSection }
  | { kind: "settings" }
  | { kind: "visibility" }
  | { kind: "archive" }
  | { kind: "add"; sectionId: number }
  | { kind: "binding"; sectionId: number; sectionName: string; documentId?: number; documentNumber?: string }
  | { kind: "lock" }
  | { kind: "unlock" }
  | { kind: "rule"; sectionId: number; sectionName: string }
  | { kind: "planned"; sectionId: number; sectionName: string };

/**
 * Binder page (/app/binders/:id) — Veeva "Viewing Binders" parity.
 *
 *  - Outline view (tree of sections and documents) and Compact view (one
 *    table), remembered per user in localStorage.
 *  - Expand All / Collapse All, breadcrumbs, per-section recursive counts in
 *    parentheses, paging (50) for long sections.
 *  - Outline search over section names/numbers and document number/title only
 *    (not content) — the server narrows the outline.
 *  - Show menu: all documents / direct members only.
 *  - Keyboard (outline): ↑ ↓ move, → expand, ← collapse, Enter opens.
 *  - Native HTML5 drag-and-drop: drag documents to reorder within a section or
 *    onto another section to move; drag a section onto a sibling to reorder it,
 *    or onto another section to nest it there. Every drag action has an
 *    accessible equivalent (Move up / Move down / Move… in the row menu).
 *
 * Nothing here decides visibility: every count and every document comes from
 * the server, filtered by the caller's own read access.
 */
export default function BinderPage() {
  const params = useParams();
  const binderId = Number(params.id);
  const navigate = useNavigate();
  const createdDocumentId = useLocation().state?.createdDocumentId;
  function documentPath(documentId: number) {
    const path = `/app/documents/${documentId}`;
    return documentId === createdDocumentId ? `${path}?binder_id=${binderId}` : path;
  }
  const qc = useQueryClient();
  const { user, userType } = useAuth();
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  const isViewOnly = (user?.roles ?? []).includes("stakeholder");

  const [layout, setLayout] = useState<Layout>(() => {
    try { return window.localStorage.getItem(LAYOUT_KEY) === "compact" ? "compact" : "outline"; } catch { return "outline"; }
  });
  useEffect(() => { try { window.localStorage.setItem(LAYOUT_KEY, layout); } catch { /* ignore */ } }, [layout]);

  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => { const t = setTimeout(() => setQ(search.trim()), 300); return () => clearTimeout(t); }, [search]);
  const [show, setShow] = useState<ShowFilter>("all");
  const [expanded, setExpanded] = useState<Set<number> | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [sectionSelected, setSectionSelected] = useState<Set<number>>(new Set());
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [sectionPages, setSectionPages] = useState<Record<number, { page: number; members: OutlineMember[] }>>({});
  const [focus, setFocus] = useState(0);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const outlineRef = useRef<HTMLDivElement>(null);

  const detailQ = useQuery({ queryKey: binderDetailKey(binderId), queryFn: () => fetchBinderDetail(binderId), enabled: Number.isInteger(binderId) });
  const outlineQ = useQuery({
    queryKey: ["document-binders", "outline", binderId, q],
    queryFn: () => apiFetch<BinderOutline>(`/api/document-binders/${binderId}/outline${q ? `?q=${encodeURIComponent(q)}` : ""}`),
    enabled: Number.isInteger(binderId),
    placeholderData: (prev) => prev,
  });
  const allBindersQ = useQuery({
    queryKey: [...BINDERS_KEY],
    queryFn: () => apiFetch<{ binders: BinderRow[] }>("/api/document-binders"),
  });

  const detail = detailQ.data;
  const showNumbers = detail?.show_section_numbers ?? true;
  // Compliance package (migration 111): a "Compliance Package" tab appears only
  // for binders that are packages, and only while the tenant feature is on.
  const complianceEnabled = useComplianceEnabled();
  const packageQ = useQuery({
    queryKey: ["compliance-packages", "by-binder", binderId],
    queryFn: () => apiFetch<{ package: CompliancePackage }>(`/api/compliance-packages/by-binder/${binderId}`).catch(() => null),
    enabled: complianceEnabled && Number.isInteger(binderId),
  });
  const compliancePackage = packageQ.data?.package ?? null;
  const [tab, setTab] = useState<"contents" | "package">("contents");
  useEffect(() => { setTab("contents"); }, [binderId]);
  // A locked binder (this one or an ancestor) freezes everything below it; the
  // server refuses edits with 409 binder_locked — the UI just stops offering them.
  const locked = detail?.lock.governing_binder_id != null;
  // Lifecycle (migration 113) of the top-level binder this page belongs to. An
  // archived binder is read-only until restored (the server refuses edits
  // with 409 binder_archived), exactly like a locked one.
  const lifecycle = detail?.lifecycle.status;
  const archived = lifecycle === "archived";
  const readOnly = locked || archived;
  // Who may manage / unlock (services/binderPermissions.ts) comes from the
  // server on GET /:id, so the UI never re-implements the rule.
  const canManage = detail?.permissions?.can_manage ?? false;
  const canUnlock = detail?.permissions?.can_unlock ?? false;
  const manageOff = readOnly || !canManage;
  // Removing / moving out a document: a manager, or the user who filed it.
  const canTakeOut = (m: OutlineMember) => canManage || m.added_by === user?.id;
  const sections = useMemo(() => outlineQ.data?.sections ?? [], [outlineQ.data]);
  const pageRoot = sections[0];

  // Expand everything on first load and whenever a search narrows the outline.
  useEffect(() => {
    if (sections.length === 0) return;
    if (expanded === null || q) setExpanded(new Set(sections.map((s) => s.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outlineQ.data]);
  useEffect(() => { setSectionPages({}); }, [outlineQ.data]);
  useEffect(() => { setSelectedIds([]); setSectionSelected(new Set()); setExpanded(null); setSearch(""); }, [binderId]);

  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["document-binders"] });
    void qc.invalidateQueries({ queryKey: binderDetailKey(binderId) });
    void qc.invalidateQueries({ queryKey: ["documents"] });
  }, [binderId, qc]);

  async function run<T>(fn: () => Promise<T>, done?: string): Promise<boolean> {
    setBusy(true);
    try {
      await fn();
      if (done) toast({ title: done });
      refresh();
      return true;
    } catch (e) {
      toast({ title: "Binder action failed", description: (e as Error).message, variant: "destructive" });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const membersOf = useCallback((s: OutlineSection): OutlineMember[] => sectionPages[s.id]?.members ?? s.members, [sectionPages]);
  const pageOf = (s: OutlineSection) => sectionPages[s.id]?.page ?? 1;

  async function loadSectionPage(s: OutlineSection, page: number) {
    const res = await apiFetch<{ members: OutlineMember[] }>(`/api/document-binders/${s.id}/documents?page=${page}&per_page=${PAGE_SIZE}`);
    setSectionPages((prev) => ({ ...prev, [s.id]: { page, members: res.members } }));
  }

  // ---- visible rows --------------------------------------------------------
  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    if (!pageRoot) return out;
    const open = expanded ?? new Set<number>();
    const hiddenUnder = new Set<number>();
    for (const s of sections) {
      if (s.parent_binder_id !== null && hiddenUnder.has(s.parent_binder_id)) { hiddenUnder.add(s.id); continue; }
      if (show === "direct" && s.depth > 1) continue;
      out.push({ kind: "section", section: s });
      const isOpen = open.has(s.id) && !(show === "direct" && s.id !== pageRoot.id);
      if (!isOpen) { hiddenUnder.add(s.id); continue; }
      for (const m of membersOf(s)) {
        if (show === "bound" && m.bound_version_id === null) continue;
        if (show === "unbound" && m.bound_version_id !== null) continue;
        if (show === "auto" && m.origin !== "auto") continue;
        if (show === "manual" && m.origin !== "manual") continue;
        out.push({ kind: "doc", member: m, section: s });
      }
      if (show === "all" || show === "direct") {
        for (const p of s.planned ?? []) out.push({ kind: "planned", slot: p, section: s });
      }
      if (!q && s.member_total > PAGE_SIZE) out.push({ kind: "pager", section: s });
    }
    return out;
  }, [sections, expanded, show, pageRoot, membersOf, q]);

  useEffect(() => { if (focus >= rows.length) setFocus(Math.max(0, rows.length - 1)); }, [rows.length, focus]);

  const allVisibleDocIds = useMemo(
    () => Array.from(new Set(rows.flatMap((r) => (r.kind === "doc" ? [r.member.document_id] : [])))),
    [rows],
  );

  // ---- tree helpers ----------------------------------------------------------
  const flatAll = allBindersQ.data?.binders ?? [];
  const siblingsOf = (parentId: number | null) => {
    const fromOutline = sections.filter((b) => b.parent_binder_id === parentId).map((b) => b.id);
    if (fromOutline.length > 0) return fromOutline;
    return flatAll.filter((b) => b.parent_binder_id === parentId).map((b) => b.id);
  };
  const subtreeOf = (id: number): Set<number> => {
    const out = new Set<number>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const b of flatAll) if (b.parent_binder_id !== null && out.has(b.parent_binder_id) && !out.has(b.id)) { out.add(b.id); grew = true; }
    }
    return out;
  };
  const depthIn = (id: number): number => {
    let d = 0;
    let cur = flatAll.find((b) => b.id === id);
    while (cur && cur.parent_binder_id !== null && d < 12) { d++; cur = flatAll.find((b) => b.id === cur!.parent_binder_id); }
    return d;
  };
  const treeOptions = useMemo(() => {
    // Every binder in the tenant, depth-first in position order.
    const out: Array<BinderRow & { depth: number }> = [];
    const walk = (parent: number | null, depth: number) => {
      for (const b of flatAll.filter((x) => x.parent_binder_id === parent)) {
        out.push({ ...b, depth });
        if (depth < 11) walk(b.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [flatAll]);

  // ---- actions ---------------------------------------------------------------
  const reorderSection = (s: OutlineSection, ids: number[]) =>
    run(() => apiPatch("/api/document-binders/order", { parent_binder_id: s.parent_binder_id, binder_ids: ids }));
  const reorderDocs = (sectionId: number, ids: number[]) =>
    run(() => apiPatch(`/api/document-binders/${sectionId}/documents/order`, { document_ids: ids }));
  const moveDoc = (fromId: number, documentId: number, toId: number) =>
    run(() => apiPost(`/api/document-binders/${fromId}/documents/${documentId}/move`, { to_binder_id: toId }), "Document moved");
  const moveSection = (id: number, parentId: number | null) => {
    if (parentId !== null) {
      setExpanded((prev) => new Set(prev ?? []).add(parentId));
    }
    return run(() => apiPatch(`/api/document-binders/${id}`, { parent_binder_id: parentId }), "Section moved");
  };

  function nudgeSection(s: OutlineSection, delta: -1 | 1) {
    const next = nudgeIds(siblingsOf(s.parent_binder_id), s.id, delta);
    if (next) void reorderSection(s, next);
  }
  function nudgeDoc(section: OutlineSection, documentId: number, delta: -1 | 1) {
    const next = nudgeIds(membersOf(section).map((m) => m.document_id), documentId, delta);
    if (next) void reorderDocs(section.id, next);
  }

  // ---- drag and drop -----------------------------------------------------------
  function onDropOnSection(e: React.DragEvent, target: OutlineSection) {
    e.preventDefault();
    setDropTarget(null);
    const doc = readDrag<DragDoc>(e, DND_DOC);
    if (doc) {
      if (doc.fromBinderId !== target.id) void moveDoc(doc.fromBinderId, doc.documentId, target.id);
      return;
    }
    const sec = readDrag<DragSection>(e, DND_SECTION);
    if (!sec || sec.binderId === target.id) return;
    if (sec.parentId === target.parent_binder_id) {
      // Same parent: reorder — the dragged section lands before the target.
      void reorderSection(target, reorderIds(siblingsOf(target.parent_binder_id), sec.binderId, target.id));
    } else if (!subtreeOf(sec.binderId).has(target.id)) {
      // Different parent: nest the dragged section inside the target.
      setExpanded((prev) => new Set(prev ?? []).add(target.id));
      void moveSection(sec.binderId, target.id);
    } else {
      toast({ title: "A section cannot be moved inside itself", variant: "destructive" });
    }
  }
  function onDropOnDoc(e: React.DragEvent, target: OutlineMember, section: OutlineSection) {
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    const doc = readDrag<DragDoc>(e, DND_DOC);
    if (!doc || doc.documentId === target.document_id) return;
    if (doc.fromBinderId === section.id) {
      void reorderDocs(section.id, reorderIds(membersOf(section).map((m) => m.document_id), doc.documentId, target.document_id));
    } else {
      void moveDoc(doc.fromBinderId, doc.documentId, section.id);
    }
  }

  // ---- keyboard (outline) --------------------------------------------------------
  function onKeyDown(e: React.KeyboardEvent) {
    if (layout !== "outline" || rows.length === 0) return;
    const row = rows[focus];
    if (e.key === "ArrowDown") { e.preventDefault(); setFocus((f) => Math.min(rows.length - 1, f + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setFocus((f) => Math.max(0, f - 1)); }
    else if (e.key === "ArrowRight" && row?.kind === "section") { e.preventDefault(); setExpanded((p) => new Set(p ?? []).add(row.section.id)); }
    else if (e.key === "ArrowLeft" && row?.kind === "section") {
      e.preventDefault();
      setExpanded((p) => { const n = new Set(p ?? []); n.delete(row.section.id); return n; });
    } else if (e.key === "Enter" && row) {
      e.preventDefault();
      if (row.kind === "section") navigate(`/app/binders/${row.section.id}`);
      else if (row.kind === "doc") navigate(documentPath(row.member.document_id));
    }
  }
  useEffect(() => {
    outlineRef.current?.querySelector(`[data-row-index="${focus}"]`)?.scrollIntoView({ block: "nearest" });
  }, [focus]);

  // ---- auto-filing (asynchronous bulk job; notification on completion) -----------
  const [autoFiling, setAutoFiling] = useState(false);
  async function autoFile() {
    setAutoFiling(true);
    try {
      const { job_id } = await apiPost<{ job_id: number }>(`/api/document-binders/${binderId}/auto-file`, {});
      toast({ title: "Auto-filing started", description: "You will get a notification when it finishes." });
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const job = await apiFetch<{ status: string; summary: { notification_message?: string } | null; error_message: string | null }>(
          `/api/documents/bulk/jobs/${job_id}?results=0`,
        );
        if (job.status !== "queued" && job.status !== "running") {
          toast({
            title: job.status === "failed" ? "Auto-filing failed" : "Auto-filing finished",
            description: job.summary?.notification_message ?? job.error_message ?? undefined,
            variant: job.status === "failed" ? "destructive" : undefined,
          });
          break;
        }
      }
      refresh();
      void qc.invalidateQueries({ queryKey: ["in-app-notifications"] });
    } catch (e) {
      toast({ title: "Auto-filing not started", description: (e as Error).message, variant: "destructive" });
    } finally {
      setAutoFiling(false);
    }
  }

  // ---- select all in binder (server-resolved; recursive unless "direct") ---------
  async function selectAll() {
    const res = await apiPost<{ ids: number[]; total: number; capped: boolean; limit: number }>(
      "/api/documents/bulk/resolve-selection",
      { mode: "filters", binder_id: binderId, include_descendants: show === "all" },
    );
    setSelectedIds(res.ids);
    if (res.capped) toast({ title: `The first ${res.limit} of ${res.total} documents are selected (bulk limit).` });
  }

  if (!Number.isInteger(binderId)) return <div className="p-8">Invalid binder.</div>;
  if (detailQ.isError) {
    return (
      <div className="p-8 space-y-2">
        <p className="text-sm text-muted-foreground">This binder does not exist or you cannot open it.</p>
        <Link className="underline text-sm" to="/app/binders">Back to Binders</Link>
      </div>
    );
  }

  const binder = detail?.binder;
  const outlineSectionsForDialogs = sections.map((s) => ({ id: s.id, name: s.name, section_number: s.section_number, depth: s.depth }));

  // ---- renderers ---------------------------------------------------------------------
  function sectionMenu(s: OutlineSection, isPageRoot: boolean) {
    const sibs = siblingsOf(s.parent_binder_id);
    const idx = sibs.indexOf(s.id);
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Actions for ${s.name}`} onClick={(e) => e.stopPropagation()}>
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuLabel className="truncate">{sectionLabel(s, showNumbers)}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {!isViewOnly && !readOnly && <DropdownMenuItem onSelect={() => setPending({ kind: "add", sectionId: s.id })}><Plus className="mr-2 h-3.5 w-3.5" /> Add existing documents</DropdownMenuItem>}
          {!isViewOnly && !readOnly && <DropdownMenuItem onSelect={() => navigate(`/app/documents/new?binder_id=${s.id}`)}><FilePlus className="mr-2 h-3.5 w-3.5" /> Create document here</DropdownMenuItem>}
          {!isViewOnly && !readOnly && <DropdownMenuItem onSelect={() => navigate(`/app/documents/upload-multiple?binder_id=${s.id}`)}><Files className="mr-2 h-3.5 w-3.5" /> Upload multiple here</DropdownMenuItem>}
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "binding", sectionId: s.id, sectionName: sectionLabel(s, showNumbers) })}><Link2 className="mr-2 h-3.5 w-3.5" /> Set version binding…</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "rule", sectionId: s.id, sectionName: sectionLabel(s, showNumbers) })} data-testid={`menu-filing-rule-${s.id}`}><Wand2 className="mr-2 h-3.5 w-3.5" /> Filing rules…</DropdownMenuItem>
          {!isViewOnly && <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "planned", sectionId: s.id, sectionName: sectionLabel(s, showNumbers) })}><ClipboardList className="mr-2 h-3.5 w-3.5" /> Add planned document…</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "create", parentId: s.id, title: `New section in "${s.name}"` })}><FolderPlus className="mr-2 h-3.5 w-3.5" /> New subsection</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "create", parentId: s.parent_binder_id, title: `New section beside "${s.name}"` })}><FolderPlus className="mr-2 h-3.5 w-3.5" /> New sibling section</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "rename", section: s })}><Pencil className="mr-2 h-3.5 w-3.5" /> Rename</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "number", section: s })}><ListTree className="mr-2 h-3.5 w-3.5" /> Set section number</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "moveSection", section: s })}><FolderInput className="mr-2 h-3.5 w-3.5" /> Move…</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff || idx <= 0} onSelect={() => nudgeSection(s, -1)}><ArrowUp className="mr-2 h-3.5 w-3.5" /> Move up</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff || idx < 0 || idx >= sibs.length - 1} onSelect={() => nudgeSection(s, 1)}><ArrowDown className="mr-2 h-3.5 w-3.5" /> Move down</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => navigate(`/app/binders/${s.id}/view`)}><Eye className="mr-2 h-3.5 w-3.5" /> View all documents</DropdownMenuItem>
          {!isPageRoot && <DropdownMenuItem onSelect={() => navigate(`/app/binders/${s.id}`)}><FolderOpen className="mr-2 h-3.5 w-3.5" /> Open as binder page</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={manageOff} className="text-destructive focus:text-destructive" onSelect={() => setPending({ kind: "delete", section: s })}><Trash2 className="mr-2 h-3.5 w-3.5" /> Delete (if empty)</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  function docMenu(m: OutlineMember, section: OutlineSection) {
    const list = membersOf(section).map((x) => x.document_id);
    const idx = list.indexOf(m.document_id);
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Actions for ${m.document_number}`} onClick={(e) => e.stopPropagation()}>
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem onSelect={() => navigate(documentPath(m.document_id))}>Open document</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff} onSelect={() => setPending({ kind: "binding", sectionId: section.id, sectionName: sectionLabel(section, showNumbers), documentId: m.document_id, documentNumber: m.document_number })}><Link2 className="mr-2 h-3.5 w-3.5" /> Set version binding…</DropdownMenuItem>
          <DropdownMenuItem disabled={readOnly || !canTakeOut(m)} onSelect={() => setPending({ kind: "moveDoc", member: m, fromId: section.id })}><FolderInput className="mr-2 h-3.5 w-3.5" /> Move to…</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff || idx <= 0} onSelect={() => nudgeDoc(section, m.document_id, -1)}><ArrowUp className="mr-2 h-3.5 w-3.5" /> Move up</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff || idx < 0 || idx >= list.length - 1} onSelect={() => nudgeDoc(section, m.document_id, 1)}><ArrowDown className="mr-2 h-3.5 w-3.5" /> Move down</DropdownMenuItem>
          <DropdownMenuItem disabled={manageOff} onSelect={() => void run(() => apiPatch(`/api/document-binders/${binderId}`, { thumbnail_document_id: m.document_id }), "Thumbnail set")}><ImageIcon className="mr-2 h-3.5 w-3.5" /> Use as binder thumbnail</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={readOnly || !canTakeOut(m)} className="text-destructive focus:text-destructive" onSelect={() => void run(() => apiDelete(`/api/document-binders/${section.id}/documents/${m.document_id}`), "Removed from section")}>
            <X className="mr-2 h-3.5 w-3.5" /> Remove from this section
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  function bindingChip(m: OutlineMember) {
    const bound = m.bound_version_id !== null;
    return (
      <span
        className={cn(
          "inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] border whitespace-nowrap",
          bound ? "bg-indigo-50 text-indigo-700 border-indigo-200" : "bg-muted/50 text-muted-foreground",
        )}
        title={bound ? "Bound to an approved version" : "Unbound — shows the latest version"}
        data-testid={`binding-chip-${m.document_id}`}
      >
        {bound && <Link2 className="h-2.5 w-2.5" aria-label="Bound" />}
        {boundLabel(m)}
      </span>
    );
  }

  function stateBadge(m: OutlineMember) {
    if (!m.document_state_name && !m.current_stage_name) return null;
    const color = m.document_state_color ?? "#64748B";
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border whitespace-nowrap" style={{ backgroundColor: `${color}20`, borderColor: color, color }}>
        {m.document_state_name ?? m.current_stage_name}
      </span>
    );
  }

  const toggleSel = (id: number) => setSelectedIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  // Section checkbox: select (or clear) every readable document in the
  // section and its subsections — resolved on the server with the binder
  // filter, so documents beyond the loaded page are included too. Used to
  // pick a subset of the binder for export and other bulk actions.
  async function toggleSection(s: OutlineSection) {
    const res = await apiPost<{ ids: number[] }>("/api/documents/bulk/resolve-selection", {
      mode: "filters", binder_id: s.id, include_descendants: true,
    });
    const wasSelected = sectionSelected.has(s.id);
    const next = new Set(sectionSelected);
    if (wasSelected) next.delete(s.id); else next.add(s.id);
    setSectionSelected(next);
    setSelectedIds((p) => (wasSelected
      ? p.filter((id) => !res.ids.includes(id))
      : Array.from(new Set([...p, ...res.ids]))));
  }

  function renderOutline() {
    const open = expanded ?? new Set<number>();
    return (
      <div
        ref={outlineRef}
        role="tree"
        aria-label="Binder outline"
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="rounded-md border bg-card focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="binder-outline"
      >
        {rows.map((r, i) => {
          const focused = i === focus;
          if (r.kind === "section") {
            const s = r.section;
            const isOpen = open.has(s.id);
            const key = `s${s.id}`;
            return (
              <div
                key={key}
                role="treeitem"
                aria-expanded={isOpen}
                aria-level={s.depth + 1}
                data-row-index={i}
                draggable={!manageOff && s.id !== pageRoot?.id}
                onDragStart={(e) => {
                  e.dataTransfer.setData(DND_SECTION, JSON.stringify({ binderId: s.id, parentId: s.parent_binder_id } satisfies DragSection));
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(e) => { if (hasDragType(e, DND_DOC) || hasDragType(e, DND_SECTION)) { e.preventDefault(); setDropTarget(key); } }}
                onDragLeave={() => setDropTarget((t) => (t === key ? null : t))}
                onDrop={(e) => onDropOnSection(e, s)}
                onClick={() => setFocus(i)}
                className={cn(
                  "group flex items-center gap-1.5 border-b px-2 py-1.5 text-sm bg-muted/30",
                  focused && "bg-accent",
                  dropTarget === key && "ring-2 ring-primary ring-inset",
                  q && s.matched === false && "opacity-60",
                )}
                style={{ paddingLeft: `${8 + s.depth * 18}px` }}
                data-testid={`binder-section-${s.id}`}
              >
                {s.id !== pageRoot?.id ? <GripVertical className="h-3.5 w-3.5 text-muted-foreground cursor-grab shrink-0" aria-hidden /> : <span className="w-3.5" />}
                <button
                  type="button"
                  className="h-6 w-6 inline-flex items-center justify-center text-muted-foreground"
                  aria-label={isOpen ? "Collapse" : "Expand"}
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpanded((p) => { const n = new Set(p ?? []); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n; });
                  }}
                >
                  {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                </button>
                <Checkbox
                  checked={sectionSelected.has(s.id)}
                  onCheckedChange={() => void toggleSection(s)}
                  onClick={(e) => e.stopPropagation()}
                  aria-label={`Select every document in ${s.name}`}
                  data-testid={`binder-section-check-${s.id}`}
                />
                {isOpen ? <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" /> : <Folder className="h-4 w-4 text-muted-foreground shrink-0" />}
                <Link to={`/app/binders/${s.id}`} className="font-medium truncate hover:underline" onClick={(e) => e.stopPropagation()}>
                  {sectionLabel(s, showNumbers)}
                </Link>
                <span className="text-xs text-muted-foreground" title={`${s.direct_count} directly in this section`}>({s.recursive_count})</span>
                <div className="flex-1" />
                {sectionMenu(s, s.id === pageRoot?.id)}
              </div>
            );
          }
          if (r.kind === "pager") {
            const s = r.section;
            const page = pageOf(s);
            const pages = Math.ceil(s.member_total / PAGE_SIZE);
            return (
              <div key={`p${s.id}`} data-row-index={i} className={cn("flex items-center gap-2 border-b px-2 py-1 text-xs text-muted-foreground", focused && "bg-accent")} style={{ paddingLeft: `${40 + s.depth * 18}px` }}>
                <span>Documents {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, s.member_total)} of {s.member_total}</span>
                <Button size="sm" variant="ghost" className="h-6 px-2" disabled={page <= 1} onClick={() => void loadSectionPage(s, page - 1)}>Previous</Button>
                <Button size="sm" variant="ghost" className="h-6 px-2" disabled={page >= pages} onClick={() => void loadSectionPage(s, page + 1)}>Next</Button>
              </div>
            );
          }
          if (r.kind === "planned") {
            const { slot, section } = r;
            return (
              <div
                key={`pl${slot.id}`}
                data-row-index={i}
                onClick={() => setFocus(i)}
                className={cn("flex items-center gap-2 border-b px-2 py-1.5 text-sm text-muted-foreground italic", focused && "bg-accent")}
                style={{ paddingLeft: `${34 + section.depth * 18}px` }}
                data-testid={`binder-planned-${slot.id}`}
              >
                <ClipboardList className="h-3.5 w-3.5 shrink-0" />
                <span className="text-[10px] not-italic uppercase tracking-wide rounded border px-1">Planned</span>
                <span className="truncate flex-1">{slot.title}{slot.document_type_label ? ` · ${slot.document_type_label}` : ""}</span>
                {!isViewOnly && !readOnly && (
                  <Button size="sm" variant="outline" className="h-7 not-italic" onClick={() => navigate(`/app/documents/new?binder_id=${section.id}&planned_slot_id=${slot.id}`)} data-testid={`planned-create-${slot.id}`}>
                    <FilePlus className="h-3.5 w-3.5 mr-1" /> Create document
                  </Button>
                )}
                {!manageOff && (
                  <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Remove planned ${slot.title}`} onClick={() => void run(() => apiDelete(`/api/document-binders/planned/${slot.id}`), "Planned document removed")}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            );
          }
          const { member: m, section } = r;
          const key = `d${section.id}-${m.document_id}`;
          return (
            <div
              key={key}
              role="treeitem"
              aria-level={section.depth + 2}
              data-row-index={i}
              draggable={!manageOff}
              onDragStart={(e) => {
                e.dataTransfer.setData(DND_DOC, JSON.stringify({ documentId: m.document_id, fromBinderId: section.id } satisfies DragDoc));
                e.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={(e) => { if (hasDragType(e, DND_DOC)) { e.preventDefault(); setDropTarget(key); } }}
              onDragLeave={() => setDropTarget((t) => (t === key ? null : t))}
              onDrop={(e) => onDropOnDoc(e, m, section)}
              onClick={() => setFocus(i)}
              onDoubleClick={() => navigate(documentPath(m.document_id))}
              className={cn(
                "group flex items-center gap-2 border-b px-2 py-1.5 text-sm hover:bg-muted/40",
                focused && "bg-accent",
                dropTarget === key && "border-t-2 border-t-primary",
                m.is_disabled === 1 && "opacity-60",
              )}
              style={{ paddingLeft: `${34 + section.depth * 18}px` }}
              data-testid={`binder-doc-${section.id}-${m.document_id}`}
            >
              <GripVertical className="h-3.5 w-3.5 text-muted-foreground cursor-grab shrink-0" aria-hidden />
              <Checkbox checked={selectedIds.includes(m.document_id)} onCheckedChange={() => toggleSel(m.document_id)} aria-label={`Select ${m.document_number}`} onClick={(e) => e.stopPropagation()} />
              <span className="font-mono text-xs w-36 shrink-0 truncate">{m.document_number}</span>
              {/* M9: archived documents stay in the binder they were filed in, marked. */}
              {m.is_disabled === 1 && <ArchivedBadge />}
              <Link to={documentPath(m.document_id)} className="truncate flex-1 hover:underline" onClick={(e) => e.stopPropagation()}>{m.title}</Link>
              <span className="text-xs text-muted-foreground hidden md:inline truncate max-w-[140px]">{m.document_type_label ?? ""}</span>
              {m.origin === "auto" && (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] border bg-sky-50 text-sky-700 border-sky-200" title="Filed by auto-filing" data-testid={`origin-auto-${m.document_id}`}>
                  <Wand2 className="h-2.5 w-2.5" /> Auto
                </span>
              )}
              {bindingChip(m)}
              {stateBadge(m)}
              {docMenu(m, section)}
            </div>
          );
        })}
        {rows.length === 0 && !outlineQ.isLoading && (
          <p className="p-4 text-sm text-muted-foreground">{q ? "Nothing in this binder matches your search." : "This binder is empty."}</p>
        )}
      </div>
    );
  }

  function renderCompact() {
    // Compact lists every document of the binder (outline expand state does
    // not apply); "direct only" limits it to the page binder's own members.
    const docRows = sections
      .filter((s) => show !== "direct" || s.id === pageRoot?.id)
      .flatMap((s) => membersOf(s).map((m) => ({ member: m, section: s })))
      .filter(({ member: m }) => (
        show === "bound" ? m.bound_version_id !== null
          : show === "unbound" ? m.bound_version_id === null
            : show === "auto" ? m.origin === "auto"
              : show === "manual" ? m.origin === "manual"
                : true));
    return (
      <div className="rounded-md border bg-card overflow-x-auto" data-testid="binder-compact">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="w-8 p-2" />
              <th className="text-left p-2">Section</th>
              <th className="text-left p-2">Document</th>
              <th className="text-left p-2">Title</th>
              <th className="text-left p-2">Status</th>
              <th className="text-left p-2">Version</th>
              <th className="text-left p-2">Brand</th>
              <th className="w-8" />
            </tr>
          </thead>
          <tbody>
            {docRows.map(({ member: m, section }) => (
              <tr key={`${section.id}-${m.document_id}`} className="border-t hover:bg-muted/30">
                <td className="p-2"><Checkbox checked={selectedIds.includes(m.document_id)} onCheckedChange={() => toggleSel(m.document_id)} aria-label={`Select ${m.document_number}`} /></td>
                <td className="p-2 text-xs text-muted-foreground truncate max-w-[200px]">{sectionLabel(section, showNumbers)}</td>
                <td className="p-2 font-mono text-xs">{m.document_number}{m.is_disabled === 1 && <ArchivedBadge className="ml-1.5" />}</td>
                <td className="p-2"><Link to={documentPath(m.document_id)} className="hover:underline">{m.title}</Link></td>
                <td className="p-2">{stateBadge(m)}</td>
                <td className="p-2">{bindingChip(m)}</td>
                <td className="p-2 text-xs">{m.brand_name ?? "—"}</td>
                <td className="p-2">{docMenu(m, section)}</td>
              </tr>
            ))}
            {docRows.length === 0 && (
              <tr><td colSpan={8} className="p-4 text-sm text-muted-foreground">{q ? "No documents match your search." : "No documents in this view."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <FileDropZone
      className="p-6 space-y-4 min-h-full"
      disabled={isViewOnly || readOnly}
      hint={detail ? `Each file becomes its own document, filed into ${detail.binder.name}.` : undefined}
      onFiles={(files) => {
        stashDroppedFiles(files);
        navigate(`/app/documents/upload-multiple?binder_id=${binderId}`);
      }}
    >
      {/* Breadcrumbs */}
      <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
        <Link to="/app/binders" className="hover:underline">Binders</Link>
        {(detail?.breadcrumbs ?? []).map((c, i, arr) => (
          <span key={c.id} className="inline-flex items-center gap-1">
            <ChevronRight className="h-3.5 w-3.5" />
            {i === arr.length - 1
              ? <span className="text-foreground font-medium">{sectionLabel(c, showNumbers)}</span>
              : <Link to={`/app/binders/${c.id}`} className="hover:underline">{sectionLabel(c, showNumbers)}</Link>}
          </span>
        ))}
      </nav>

      {/* Header */}
      <div className="flex flex-wrap items-start gap-3">
        <div className="h-14 w-14 rounded-md border bg-muted/40 flex items-center justify-center overflow-hidden shrink-0" data-testid="binder-thumbnail">
          {detail?.thumbnail?.asset_id && detail.thumbnail.mime_type?.startsWith("image/")
            ? <img src={`/api/assets/${detail.thumbnail.asset_id}/file`} alt="" className="h-full w-full object-cover" />
            : <Library className="h-7 w-7 text-muted-foreground" />}
        </div>
        <div className="flex-1 min-w-[260px]">
          <h1 className="text-2xl font-semibold truncate" data-testid="binder-title">{binder ? sectionLabel(binder, showNumbers) : "…"}</h1>
          <div className="flex flex-wrap gap-1.5 mt-1 text-xs">
            {detail?.context_labels.brand && <span className="px-1.5 py-0.5 rounded border bg-muted/50">Brand: {detail.context_labels.brand}</span>}
            {detail?.context_labels.molecule && <span className="px-1.5 py-0.5 rounded border bg-muted/50">Molecule: {detail.context_labels.molecule}</span>}
            {detail?.context_labels.therapy_area && <span className="px-1.5 py-0.5 rounded border bg-muted/50">Therapy area: {detail.context_labels.therapy_area}</span>}
            {detail?.effective_defaults.target_country && <span className="px-1.5 py-0.5 rounded border bg-muted/50">Country: {detail.effective_defaults.target_country}</span>}
            {lifecycle && <LifecycleBadge status={lifecycle} className="text-xs" />}
            {binder && (
              <span className="inline-flex items-center gap-1" data-testid="binder-visibility">
                <VisibilityBadge scope={binder.visibility_scope} className="text-xs" />
                {canManage && (
                  <button type="button" className="text-muted-foreground underline hover:text-foreground" onClick={() => setPending({ kind: "visibility" })} data-testid="button-binder-visibility">
                    Change
                  </button>
                )}
              </span>
            )}
            {pageRoot && <span className="text-muted-foreground">{pageRoot.recursive_count} document{pageRoot.recursive_count === 1 ? "" : "s"} ({pageRoot.direct_count} directly here)</span>}
          </div>
          <div className="mt-1.5 text-xs" data-testid="binder-lock-state">
            {locked ? (
              <span className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-amber-900">
                <Lock className="h-3 w-3" />
                {detail?.lock.governing_binder_id === binderId
                  ? <>Locked — version {Math.max(1, (detail?.lock.lock_version ?? 1))} by {detail?.lock.locked_by_name ?? "—"}{detail?.lock.locked_at ? ` on ${new Date(detail.lock.locked_at).toLocaleString()}` : ""}</>
                  : <>Locked by the binder above (<Link className="underline" to={`/app/binders/${detail?.lock.governing_binder_id}`}>open it</Link>)</>}
              </span>
            ) : (
              <span className="text-muted-foreground">Unlocked — working version {detail?.lock.lock_version ?? 1}</span>
            )}
            {archived && (
              <span className="ml-3 inline-flex items-center gap-1 rounded border border-zinc-300 bg-zinc-100 px-1.5 py-0.5 text-zinc-700" data-testid="binder-archived-banner">
                <Archive className="h-3 w-3" />
                Archived{detail?.lifecycle.archived_by_name ? ` by ${detail.lifecycle.archived_by_name}` : ""}
                {detail?.lifecycle.archived_at ? ` on ${new Date(detail.lifecycle.archived_at).toLocaleString()}` : ""}
                {detail?.lifecycle.archive_reason ? ` — “${detail.lifecycle.archive_reason}”` : ""}. Read-only until restored.
              </span>
            )}
            <span className="ml-3 text-muted-foreground" data-testid="binder-last-filed">
              {detail?.auto_filing.last_at
                ? `Last auto-filed by ${detail.auto_filing.last_by_name ?? "—"} on ${new Date(detail.auto_filing.last_at).toLocaleString()}`
                : "Not auto-filed yet"}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 w-full">
          <Button size="sm" variant="outline" onClick={() => navigate(`/app/binders/${binderId}/view${show === "direct" ? "?include_descendants=false" : ""}`)} data-testid="button-binder-view-all">
            <Eye className="h-4 w-4 mr-1" /> View all documents
          </Button>
          {!isViewOnly && (
            <>
              <Button size="sm" variant="outline" disabled={readOnly} onClick={() => setPending({ kind: "add", sectionId: binderId })} data-testid="button-binder-add-existing">
                <Plus className="h-4 w-4 mr-1" /> Add existing
              </Button>
              <Button size="sm" variant="outline" disabled={readOnly} onClick={() => navigate(`/app/documents/new?binder_id=${binderId}`)} data-testid="button-binder-create-doc">
                <FilePlus className="h-4 w-4 mr-1" /> Create document here
              </Button>
            </>
          )}
          <Button size="sm" variant="outline" disabled={manageOff} onClick={() => setPending({ kind: "create", parentId: binderId, title: "New section" })}>
            <FolderPlus className="h-4 w-4 mr-1" /> New section
          </Button>
          <Button size="sm" variant="outline" disabled={manageOff || autoFiling} onClick={() => void autoFile()} data-testid="button-binder-autofile">
            {autoFiling ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Wand2 className="h-4 w-4 mr-1" />}
            {detail?.auto_filing.last_at ? "Refresh auto-filing" : "Auto-file documents"}
          </Button>
          <Button size="sm" variant="outline" disabled={manageOff} onClick={() => setPending({ kind: "binding", sectionId: binderId, sectionName: binder?.name ?? "" })} data-testid="button-binder-binding">
            <Link2 className="h-4 w-4 mr-1" /> Version binding
          </Button>
          <Button size="sm" variant="outline" disabled={manageOff} onClick={() => setPending({ kind: "settings" })} data-testid="button-binder-settings">
            <Settings2 className="h-4 w-4 mr-1" /> Settings
          </Button>
          {complianceEnabled && canManage && !compliancePackage && binder?.parent_binder_id === null && !packageQ.isLoading && (
            <Button size="sm" variant="outline" onClick={() => void run(async () => {
              await apiPost("/api/compliance-packages", { binder_id: binderId, brand_id: binder?.brand_id ?? null });
              await packageQ.refetch();
              setTab("package");
            }, "This binder is now a compliance package")} data-testid="button-make-package">
              <ShieldCheck className="h-4 w-4 mr-1" /> Make compliance package
            </Button>
          )}
          {detail?.lock.governing_binder_id === binderId ? canUnlock && (
            <Button size="sm" variant="outline" onClick={() => setPending({ kind: "unlock" })} data-testid="button-binder-unlock">
              <Unlock className="h-4 w-4 mr-1" /> Create draft
            </Button>
          ) : canManage && !locked && lifecycle === "active" && (
            <Button size="sm" variant="outline" onClick={() => setPending({ kind: "lock" })} data-testid="button-binder-lock">
              <Lock className="h-4 w-4 mr-1" /> Lock
            </Button>
          )}
          {/* Lifecycle actions (migration 113) — on the top-level binder only. */}
          {canManage && binder?.parent_binder_id === null && lifecycle === "draft" && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => apiPatch(`/api/document-binders/${binderId}/activate`, {}), "Binder activated")} data-testid="button-binder-activate">
              <CircleCheck className="h-4 w-4 mr-1" /> Activate
            </Button>
          )}
          {canManage && binder?.parent_binder_id === null && (lifecycle === "active" || lifecycle === "draft") && !locked && (
            <Button size="sm" variant="outline" onClick={() => setPending({ kind: "archive" })} data-testid="button-binder-archive">
              <Archive className="h-4 w-4 mr-1" /> Archive
            </Button>
          )}
          {canManage && binder?.parent_binder_id === null && archived && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => apiPatch(`/api/document-binders/${binderId}/restore`, {}), "Binder restored")} data-testid="button-binder-restore">
              <ArchiveRestore className="h-4 w-4 mr-1" /> Restore
            </Button>
          )}
        </div>
      </div>

      {compliancePackage && (
        <div className="inline-flex rounded-md border bg-card p-0.5" role="tablist" aria-label="Binder view">
          <button type="button" role="tab" aria-selected={tab === "contents"} onClick={() => setTab("contents")} className={cn("px-3 py-1 text-sm rounded", tab === "contents" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}>Contents</button>
          <button type="button" role="tab" aria-selected={tab === "package"} onClick={() => setTab("package")} className={cn("px-3 py-1 text-sm rounded", tab === "package" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")} data-testid="tab-compliance-package">Compliance Package</button>
        </div>
      )}
      {compliancePackage && tab === "package" ? (
        <CompliancePackagePanel pkg={compliancePackage} canEdit={canManage} onChanged={() => { void packageQ.refetch(); refresh(); }} />
      ) : (<>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-md border bg-card p-0.5" role="group" aria-label="Layout">
          <button type="button" aria-pressed={layout === "outline"} onClick={() => setLayout("outline")} className={cn("inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded", layout === "outline" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")} data-testid="button-layout-outline">
            <ListTree className="h-3.5 w-3.5" /> Outline
          </button>
          <button type="button" aria-pressed={layout === "compact"} onClick={() => setLayout("compact")} className={cn("inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded", layout === "compact" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")} data-testid="button-layout-compact">
            <LayoutList className="h-3.5 w-3.5" /> Compact
          </button>
        </div>
        <Button size="sm" variant="ghost" onClick={() => setExpanded(new Set(sections.map((s) => s.id)))}><ChevronsUpDown className="h-4 w-4 mr-1" /> Expand all</Button>
        <Button size="sm" variant="ghost" onClick={() => setExpanded(new Set(pageRoot ? [pageRoot.id] : []))}><ChevronsDownUp className="h-4 w-4 mr-1" /> Collapse all</Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" data-testid="button-binder-show"><Filter className="h-4 w-4 mr-1" /> Show: {({ all: "All documents", direct: "Direct only", bound: "Bound", unbound: "Unbound", auto: "Auto-filed", manual: "Manually filed" } as const)[show]}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuRadioGroup value={show} onValueChange={(v) => setShow(v as ShowFilter)}>
              <DropdownMenuRadioItem value="all">All documents (with subsections)</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="direct">Only documents directly in this binder</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="bound">Bound documents</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="unbound">Unbound documents</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="auto">Auto-filed documents</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="manual">Manually filed documents</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="relative w-64">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input className="pl-8 h-9" placeholder="Search sections and documents…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search the outline" data-testid="input-binder-search" />
        </div>
        {outlineQ.isFetching && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
        <div className="flex-1" />
        <Button size="sm" variant="ghost" onClick={() => void selectAll()} data-testid="button-binder-select-all">Select all in binder</Button>
        {layout === "outline" && <span className="text-[11px] text-muted-foreground hidden lg:inline">↑↓ move · → expand · ← collapse · Enter opens</span>}
      </div>

      <DocumentBulkToolbar
        selectedIds={selectedIds}
        isTenantAdmin={isTenantAdmin}
        isViewOnly={isViewOnly}
        onClearSelection={() => { setSelectedIds([]); setSectionSelected(new Set()); }}
        onChanged={refresh}
        showUpload={false}
        binderId={binderId}
        binderName={binder?.name ?? null}
        selectionNote={selectedIds.some((id) => !allVisibleDocIds.includes(id))
          ? <span className="text-sm font-medium">{selectedIds.length} selected, including documents not shown on screen</span>
          : undefined}
      />

      {outlineQ.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : layout === "outline" ? renderOutline() : renderCompact()}

      <BinderVersionHistory binderId={binderId} />
      </>)}

      {/* ---------------- dialogs ---------------- */}
      <SectionNameDialog
        open={pending?.kind === "create"}
        title={pending?.kind === "create" ? pending.title : ""}
        description="Sections are nested binders; a section's documents count towards every binder above it."
        submitLabel="Create"
        busy={busy}
        onCancel={() => setPending(null)}
        onSubmit={(v) => {
          if (pending?.kind !== "create") return;
          const parentId = pending.parentId;
          void run(() => apiPost("/api/document-binders", { name: v.name, section_number: v.section_number || null, parent_binder_id: parentId }), "Section created")
            .then((ok) => {
              if (ok) {
                setPending(null);
                if (parentId !== null) {
                  setExpanded((prev) => new Set(prev ?? []).add(parentId));
                }
              }
            });
        }}
      />
      <SectionNameDialog
        open={pending?.kind === "rename"}
        title="Rename section"
        initialName={pending?.kind === "rename" ? pending.section.name : ""}
        askNumber={false}
        submitLabel="Rename"
        busy={busy}
        onCancel={() => setPending(null)}
        onSubmit={(v) => {
          if (pending?.kind !== "rename") return;
          void run(() => apiPatch(`/api/document-binders/${pending.section.id}`, { name: v.name }), "Renamed").then((ok) => { if (ok) setPending(null); });
        }}
      />
      <SectionNameDialog
        open={pending?.kind === "number"}
        title="Set section number"
        description="Free text such as 1, 1.2 or A.3. Leave blank to remove the number."
        initialName={pending?.kind === "number" ? pending.section.name : ""}
        initialNumber={pending?.kind === "number" ? pending.section.section_number ?? "" : ""}
        submitLabel="Save"
        busy={busy}
        onCancel={() => setPending(null)}
        onSubmit={(v) => {
          if (pending?.kind !== "number") return;
          void run(() => apiPatch(`/api/document-binders/${pending.section.id}`, { section_number: v.section_number || null, ...(v.name !== pending.section.name ? { name: v.name } : {}) }), "Section updated")
            .then((ok) => { if (ok) setPending(null); });
        }}
      />
      <MoveDialog
        open={pending?.kind === "moveSection"}
        title={pending?.kind === "moveSection" ? `Move "${pending.section.name}"` : ""}
        description="Its subsections and documents move with it. A section cannot be moved inside itself."
        options={pending?.kind === "moveSection"
          ? treeOptions.filter((o) => !subtreeOf(pending.section.id).has(o.id) && depthIn(o.id) < 9)
          : []}
        initial={pending?.kind === "moveSection" ? (pending.section.parent_binder_id ?? "root") : "root"}
        allowRoot
        showNumbers={showNumbers}
        busy={busy}
        onCancel={() => setPending(null)}
        onSubmit={(target) => {
          if (pending?.kind !== "moveSection") return;
          void moveSection(pending.section.id, target).then((ok) => { if (ok) setPending(null); });
        }}
      />
      <MoveDialog
        open={pending?.kind === "moveDoc"}
        title={pending?.kind === "moveDoc" ? `Move ${pending.member.document_number}` : ""}
        description="Moves the document out of this section and into the one you choose, in one step. It stays filed anywhere else it already is."
        options={treeOptions.filter((o) => pending?.kind === "moveDoc" && o.id !== pending.fromId)}
        initial={pending?.kind === "moveDoc" ? (treeOptions.find((o) => o.id !== pending.fromId)?.id ?? "root") : "root"}
        allowRoot={false}
        showNumbers={showNumbers}
        busy={busy}
        onCancel={() => setPending(null)}
        onSubmit={(target) => {
          if (pending?.kind !== "moveDoc" || target === null) return;
          void moveDoc(pending.fromId, pending.member.document_id, target).then((ok) => { if (ok) setPending(null); });
        }}
      />
      {pending?.kind === "delete" && (
        <SectionNameDialog
          open
          title={`Delete "${pending.section.name}"?`}
          description="Only an empty section can be deleted; the server refuses otherwise. Deleting a section never deletes a document. Type the name to confirm."
          askNumber={false}
          submitLabel="Delete"
          busy={busy}
          onCancel={() => setPending(null)}
          onSubmit={(v) => {
            if (v.name !== pending.section.name) { toast({ title: "The name does not match", variant: "destructive" }); return; }
            const wasPage = pending.section.id === binderId;
            const parent = pending.section.parent_binder_id;
            void run(() => apiDelete(`/api/document-binders/${pending.section.id}`), "Section deleted").then((ok) => {
              if (!ok) return;
              setPending(null);
              if (wasPage) navigate(parent ? `/app/binders/${parent}` : "/app/binders");
            });
          }}
        />
      )}
      {binder && (
        <BinderSettingsDialog
          open={pending?.kind === "settings"}
          binder={binder}
          isRoot={binder.parent_binder_id === null}
          members={sections.flatMap((s) => s.members)}
          busy={busy}
          onCancel={() => setPending(null)}
          onSubmit={(patch) => { void run(() => apiPatch(`/api/document-binders/${binderId}`, patch), "Binder settings saved").then((ok) => { if (ok) setPending(null); }); }}
        />
      )}
      {binder && (
        <VisibilityDialog
          open={pending?.kind === "visibility"}
          binder={binder}
          locked={readOnly}
          busy={busy}
          onCancel={() => setPending(null)}
          onSubmit={(patch) => { void run(() => apiPatch(`/api/document-binders/${binderId}`, patch), "Visibility saved").then((ok) => { if (ok) setPending(null); }); }}
        />
      )}
      {binder && (
        <ArchiveDialog
          open={pending?.kind === "archive"}
          binderName={binder.name}
          busy={busy}
          onCancel={() => setPending(null)}
          onSubmit={(reason) => { void run(() => apiPatch(`/api/document-binders/${binderId}/archive`, { reason }), "Binder archived").then((ok) => { if (ok) setPending(null); }); }}
        />
      )}
      {pending?.kind === "binding" && (
        <BindingDialog
          open
          onOpenChange={(o) => { if (!o) setPending(null); }}
          binderId={pending.sectionId}
          sectionName={pending.sectionName}
          documentId={pending.documentId ?? null}
          documentNumber={pending.documentNumber ?? null}
          onDone={refresh}
        />
      )}
      {pending?.kind === "rule" && (
        <FilingRuleDialog
          open
          onOpenChange={(o) => { if (!o) setPending(null); }}
          binderId={pending.sectionId}
          sectionName={pending.sectionName}
          onSaved={refresh}
        />
      )}
      {pending?.kind === "planned" && (
        <PlannedDocumentDialog
          open
          onOpenChange={(o) => { if (!o) setPending(null); }}
          binderId={pending.sectionId}
          sectionName={pending.sectionName}
          onSaved={refresh}
        />
      )}
      <LockDialog
        open={pending?.kind === "lock" || pending?.kind === "unlock"}
        onOpenChange={(o) => { if (!o) setPending(null); }}
        binderId={binderId}
        action={pending?.kind === "unlock" ? "unlock" : "lock"}
        onDone={refresh}
      />
      <AddExistingDocumentsDialog
        open={pending?.kind === "add"}
        onOpenChange={(o) => { if (!o) setPending(null); }}
        sections={outlineSectionsForDialogs}
        initialSectionId={pending?.kind === "add" ? pending.sectionId : binderId}
        showNumbers={showNumbers}
      />
    </FileDropZone>
  );
}
