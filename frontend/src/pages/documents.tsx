import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { Plus, Search, FileText, ArrowUp, ArrowDown, ArrowUpDown, LayoutGrid, List as ListIcon, MoreHorizontal, Network, X, SlidersHorizontal, Ban, RotateCcw, Globe, Link2, Sparkles } from "lucide-react";
import { DocThumbnail } from "@/components/documents/doc-thumbnail";
import { ClassificationBadge } from "@/components/documents/ClassificationBadge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger,
} from "@/components/ui/sheet";
import { slaBadgeFromServer, SLA_TONE_CLASSES } from "@/lib/sla";
import { cn } from "@/lib/utils";
import { EMPTY_CELL, emptyCell } from "@/lib/emptyCell";
import { apiFetch, apiPatch, apiPost } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import {
  DocumentFilterPanel, useDocumentFilterData,
  SEARCH_FACET_SECTIONS, type SearchFacetKey,
} from "@/components/documents/document-filters";
import { PublishingCell } from "@/components/documents/PublishingCell";
import { PublishDialog } from "@/components/publishing/PublishDialog";
import { RiskChip } from "@/components/documents/RiskBadge";
import { DocumentBulkToolbar } from "@/components/documents/DocumentBulkToolbar";
import { DocumentBinderTree } from "@/components/documents/DocumentBinderTree";
import { SavedSearches } from "@/components/documents/SavedSearches";
import { DisableDocumentConfirm } from "@/components/documents/DisableDocumentConfirm";
import { ArchivedBadge } from "@/components/documents/ArchivedBadge";
import {
  columnDef, useActiveView, ColumnChooser, ViewsMenu,
  useColumnResize, ResizeHandle, MIN_COL_WIDTH, useCommonFieldRegistry,
} from "@/components/documents/list-views";
import { PaginationBar } from "@/components/PaginationBar";
import { AddToCartAction } from "@/components/cart/AddToCartAction";
import { CartToggleButton } from "@/components/cart/CartToggleButton";
import { FileDropZone } from "@/components/documents/FileDropZone";
import { stashDroppedFiles } from "@/lib/pendingUploads";

// Step 20: visual tone per metadata facet.
const META_CHIP_TONE: Record<string, string> = {
  "indication-disease": "bg-sky-50 text-sky-700 border-sky-200",
  "audience":           "bg-amber-50 text-amber-700 border-amber-200",
  "language":           "bg-emerald-50 text-emerald-700 border-emerald-200",
};

/**
 * ts_headline returns the document's own text with <mark> tags inserted around
 * the matched terms. Document titles are user-supplied, so the fragment is
 * escaped first and only the two <mark> tags are put back — never trust the
 * whole string as HTML just because Postgres produced part of it.
 */
function sanitizeSnippet(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/&lt;mark&gt;/g, "<mark>")
    .replace(/&lt;\/mark&gt;/g, "</mark>");
}

function fmtDate(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export default function Documents() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { t } = useTranslation();
  const { user, userType } = useAuth();
  // CMS-87: only a tenant admin may see the disable/enable action or a
  // disabled document's badge -- non-admins never even receive a disabled
  // document from the API, so this gate is purely about showing the control.
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  // CMS-132: view-only roles (Stakeholder) can browse but never author.
  const isViewOnly = (user?.roles ?? []).includes("stakeholder");

  const disableStatusMutation = useMutation({
    mutationFn: ({ id, is_disabled }: { id: number; is_disabled: boolean }) =>
      apiPatch(`/api/documents/${id}/disable-status`, { is_disabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["documents"] }),
  });
  const [disableTarget, setDisableTarget] = useState<{ id: number; document_number: string } | null>(null);
  // Quick publish (migration 091) — opens the SAME dialog the document page
  // uses, so the ten-check gate and the warning acknowledgements are identical
  // wherever publishing starts from.
  const [quickPublish, setQuickPublish] = useState<{ id: number; document_number: string } | null>(null);

  // Binder (folder) navigation — Roadmap #15. `null` = the whole library.
  // Deliberately NOT part of the persisted FilterState: it is where you are in
  // the tree, not what you are filtering for, and it is sent to the server as a
  // query param so paging, counts and facets all reflect the binder.
  const [selectedBinderId, setSelectedBinderId] = useState<number | null>(null);
  // A binder selection includes every section beneath it by default; the
  // checkbox narrows it to documents filed directly in the binder.
  const [includeSubBinders, setIncludeSubBinders] = useState(true);
  // Same cache entry the binder tree reads — used to name the binder in the
  // export dialog when mirroring its folders.
  const bindersQ = useQuery({
    queryKey: ["document-binders"],
    queryFn: () => apiFetch<{ binders: Array<{ id: number; name: string }> }>("/api/document-binders"),
    enabled: selectedBinderId != null,
  });
  const selectedBinderName = (bindersQ.data?.binders ?? []).find((b) => b.id === selectedBinderId)?.name ?? null;

  // Shared filter state + data (queries, option lists, facet counts, chips).
  // The same hook drives the sidebar filter panel — React Query dedupes the
  // underlying requests, and filter state lives in DocumentFiltersProvider
  // (localStorage-persisted, survives navigation and refresh).
  // Tenant-admin common field list -> effective column registry.
  const { registry } = useCommonFieldRegistry();
  // User-defined view: visible columns, order, widths, sort — persisted per user.
  const {
    views, activeViewId, config, setConfig, dirty, selectView, resetToBaseline,
  } = useActiveView(registry);
  const sortKey = config.sort?.key ?? "created_at";
  const sortDir = config.sort?.dir ?? "desc";
  const {
    filters, setFilter, clearAll, docsQ, docs, activeChips, allStages,
    page, pageSize, setPage, setPageSize, serverTotal,
    searchMode, searchTerm, searchFacets, facetFilters, toggleSearchFacet, clearSearchFacets,
    currentSearchFilters, applySavedSearch, selectionBody,
  } = useDocumentFilterData(selectedBinderId, includeSubBinders, { sort: { key: sortKey, dir: sortDir } });

  // Bulk selection. Ids, not rows, so a selection survives a refetch AND
  // paging (Veeva-style cross-page selection); cleared only when the result
  // set itself changes — a different binder, search or filter set.
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  // "Select all N matching": the server's answer for the active filters.
  // `wholeLibrary` (M5): resolved with no filter, search or binder — every
  // document the user can see — so destructive actions always ask for the
  // typed confirmation.
  const [matchInfo, setMatchInfo] = useState<{ total: number; capped: boolean; limit: number; wholeLibrary: boolean } | null>(null);
  const [resolving, setResolving] = useState(false);
  const resultSetKey = JSON.stringify([searchMode ? searchTerm : "", filters, facetFilters, selectedBinderId, includeSubBinders]);
  useEffect(() => { setSelectedIds([]); setMatchInfo(null); }, [resultSetKey]);
  // Switching binders changes the result set, so the page number from the
  // previous binder is meaningless (and can land past the end of the new one).
  useEffect(() => { setPage(1); }, [selectedBinderId, includeSubBinders]); // eslint-disable-line react-hooks/exhaustive-deps

  const [searchParams, setSearchParams] = useSearchParams();

  // ?q= <-> the search box (tracker L2). A link such as /app/documents?q=foo
  // opens the page searching for "foo" (B3's server-side search), and the URL
  // follows the search the user types (debounced), so it can be shared or
  // bookmarked. `appliedQ` is the q value last applied from or written to the
  // URL, so the two directions never fight. The URL -> box effect is declared
  // second on purpose: on mount it must consume ?q= before this one compares.
  const urlQ = searchParams.get("q");
  const appliedQ = useRef<string | null>(null);
  useEffect(() => {
    if (searchTerm !== filters.search.trim()) return; // debounce still pending
    if (urlQ !== null && urlQ !== appliedQ.current) return; // ?q= not consumed yet
    if (searchTerm === (urlQ ?? "").trim()) return;
    appliedQ.current = searchTerm === "" ? null : searchTerm;
    const next = new URLSearchParams(searchParams);
    if (searchTerm === "") next.delete("q"); else next.set("q", searchTerm);
    setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTerm, filters.search, urlQ]);
  useEffect(() => {
    if (urlQ !== null && urlQ !== appliedQ.current) {
      appliedQ.current = urlQ;
      setFilter("search", urlQ);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlQ]);

  // Sync ?stage= query param -> stage filter (one-way; on mount + when URL
  // changes). Lets /app/insights bottleneck rows deep-link to a pre-filtered
  // list.
  useEffect(() => {
    const fromUrl = searchParams.get("stage");
    if (fromUrl) setFilter("stage", fromUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);
  // Strip the param once consumed so back/forward navigation isn't sticky.
  useEffect(() => {
    if (searchParams.has("stage")) {
      const next = new URLSearchParams(searchParams);
      next.delete("stage");
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);
  const onResizeMouseDown = useColumnResize(config, setConfig, registry);

  // View mode: list (existing table) or tiles (card grid). Persisted per-browser.
  type ViewMode = "list" | "tiles";
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    if (typeof window === "undefined") return "list";
    const saved = window.localStorage.getItem("documents.viewMode");
    return saved === "tiles" ? "tiles" : "list";
  });
  useEffect(() => {
    try { window.localStorage.setItem("documents.viewMode", viewMode); } catch { /* ignore */ }
  }, [viewMode]);

  // Mobile filter drawer open/closed.
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);

  // CMS-68 — paging state lives in DocumentFiltersProvider, because the data
  // hook needs it to build the request in browse mode.

  function toggleSort(k: string) {
    if (k === sortKey) {
      setConfig({ ...config, sort: { key: k, dir: sortDir === "asc" ? "desc" : "asc" } });
    } else {
      // Most recently-created should default to newest-first; everything else asc.
      setConfig({ ...config, sort: { key: k, dir: k === "created_at" ? "desc" : "asc" } });
    }
  }

  // The server filtered, sorted and paged these rows (beta blocker B3): every
  // sidebar filter, the search and the column sort apply across the whole
  // result set, and only the visible page is ever transferred.
  const filtered = docs;
  const totalItems = serverTotal;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const paged = docs;

  // Changing the sort order returns to page 1 (filter changes do this inside the
  // provider).
  useEffect(() => { setPage(1); }, [sortKey, sortDir]); // eslint-disable-line react-hooks/exhaustive-deps

  // Clamp if the result set shrinks under us (e.g. a document is deleted).
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeFacetCount = Object.values(facetFilters)
    .filter((v) => Array.isArray(v) && v.length > 0).length;

  const allOnPageSelected = paged.length > 0 && paged.every((d) => selectedIds.includes(d.id));
  function toggleSelectAllOnPage() {
    const pageIds = paged.map((d) => d.id);
    setSelectedIds((prev) =>
      allOnPageSelected
        ? prev.filter((id) => !pageIds.includes(id))
        : Array.from(new Set([...prev, ...pageIds])),
    );
  }

  function toggleSelected(id: number) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  /**
   * Select every document matching the active list state (Veeva: up to 1,000).
   * Resolved on the server from the SAME filter set the list request carries
   * (search, search facets, sidebar filters, binder, sort), so the ids are
   * exactly what the user is looking at, visibility-filtered, in list order.
   */
  async function selectAllMatching() {
    setResolving(true);
    try {
      const res = await apiPost<{ ids: number[]; total: number; capped: boolean; limit: number }>(
        "/api/documents/bulk/resolve-selection", selectionBody,
      );
      // Only mode and the column sort in the body means nothing narrows the list
      // (M9: nor does widening it to include archived documents).
      const wholeLibrary = Object.entries(selectionBody).every(([k, v]) =>
        k === "mode" || k === "sort" || k === "dir" || (k === "archived" && Array.isArray(v) && v[0] === "include"));
      setSelectedIds(res.ids);
      setMatchInfo({ total: res.total, capped: res.capped, limit: res.limit, wholeLibrary });
    } finally {
      setResolving(false);
    }
  }

  function HeaderCell({ colKey }: { colKey: string }) {
    const def = columnDef(colKey, registry);
    if (!def) return null;
    const width = config.widths[colKey] ?? def.defaultWidth;
    const sortField = def.sortKey ?? colKey;
    const active = sortKey === sortField;
    const Icon = !active ? ArrowUpDown : sortDir === "asc" ? ArrowUp : ArrowDown;
    return (
      <TableHead
        className="relative"
        style={{ width, minWidth: MIN_COL_WIDTH, maxWidth: width }}
        data-testid={`header-${colKey}`}
      >
        {def.sortable ? (
          <button
            type="button"
            onClick={() => toggleSort(sortField)}
            className={cn(
              "inline-flex items-center gap-1 -ml-1 px-1 py-0.5 rounded hover:bg-muted/60 transition-colors select-none max-w-full",
              active && "text-foreground font-medium",
            )}
            aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
          >
            <span className="truncate">{def.label}</span>
            <Icon className={cn("h-3 w-3 shrink-0", active ? "opacity-100" : "opacity-40")} />
          </button>
        ) : (
          <span className="truncate block">{def.label}</span>
        )}
        <ResizeHandle onMouseDown={(e) => onResizeMouseDown(colKey, e)} />
      </TableHead>
    );
  }


  type DocRow = (typeof docs)[number];

  function renderCell(d: DocRow, key: string) {
    const def = columnDef(key, registry);
    if (!def) return null;
    const width = config.widths[key] ?? def.defaultWidth;
    const style = { width, minWidth: MIN_COL_WIDTH, maxWidth: width };
    switch (key) {
      case "document_number":
        return (
          <TableCell key={key} style={style} className="font-mono text-xs">
            <span className="inline-flex items-center gap-1.5">
              {d.document_number}
              {d.is_disabled === 1 && <ArchivedBadge />}
              {d.translation_count > 0 && (
                <span className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-muted text-[10px] font-sans" title={`${d.translation_count} translation${d.translation_count !== 1 ? "s" : ""}`}>
                  <Globe className="h-2.5 w-2.5" /> {d.translation_count}
                </span>
              )}
              {d.translated_from && (
                <span className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-muted text-[10px] font-sans" title={`Translation of ${d.translated_from.document_number}`}>
                  <Link2 className="h-2.5 w-2.5" /> tr: {d.translated_from.document_number}
                </span>
              )}
              {d.ai_generated && (
                <span
                  className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded border border-violet-200 bg-violet-50 text-violet-700 text-[10px] font-sans"
                  title={`AI-generated${d.ai_generation_surface ? ` (${d.ai_generation_surface.replace(/_/g, " ")})` : ""}`}
                >
                  <Sparkles className="h-2.5 w-2.5" /> AI
                </span>
              )}
            </span>
          </TableCell>
        );
      case "title":
        return (
          <TableCell key={key} style={style}>
            {/* M9: the badge rides with the document number; when that column is
                hidden it moves here so an archived row is never unmarked. */}
            {d.is_disabled === 1 && !config.columns.includes("document_number") && <ArchivedBadge className="mb-0.5" />}
            <span className="text-sm font-medium truncate block" title={d.title}>{emptyCell(d.title)}</span>
            {d.snippet && (
              // ts_headline output. sanitizeSnippet escapes the whole fragment
              // and then restores only the <mark> pair configured in
              // services/documentSearch.ts — the surrounding text is the
              // document's own user-supplied title and is never trusted as HTML.
              <span
                className="block text-[11px] leading-4 text-muted-foreground mt-0.5 [&_mark]:bg-amber-200 [&_mark]:text-foreground [&_mark]:rounded-sm [&_mark]:px-0.5"
                dangerouslySetInnerHTML={{ __html: sanitizeSnippet(d.snippet) }}
              />
            )}
          </TableCell>
        );
      case "classification":
        return (
          <TableCell key={key} style={style}>
            <ClassificationBadge classification={d.classification} compact />
          </TableCell>
        );
      case "content_type":
        return (
          <TableCell key={key} style={style}>
            <span className={d.content_type === "non_promotional"
              ? "inline-flex items-center px-1.5 py-0.5 rounded text-xs border bg-slate-50 text-slate-700 border-slate-200 whitespace-nowrap"
              : "inline-flex items-center px-1.5 py-0.5 rounded text-xs border bg-cyan-50 text-cyan-700 border-cyan-200 whitespace-nowrap"}>
              {d.content_type === "non_promotional" ? "Non-Promotional" : "Promotional"}
            </span>
          </TableCell>
        );
      case "document_type_label":
        return (
          <TableCell key={key} style={style}>
            {d.document_type_label ? (
              <span
                title={d.document_type_code ?? undefined}
                className="inline-flex items-center px-1.5 py-0.5 rounded text-xs border bg-indigo-50 text-indigo-700 border-indigo-200 whitespace-nowrap max-w-full truncate"
              >{d.document_type_label}</span>
            ) : <span className="text-muted-foreground">{EMPTY_CELL}</span>}
          </TableCell>
        );
      case "brand_name":
        return <TableCell key={key} style={style}>{emptyCell(d.brand_name)}</TableCell>;
      case "molecule_name":
        return <TableCell key={key} style={style}>{emptyCell(d.molecule_name)}</TableCell>;
      case "therapy_area_name":
        return <TableCell key={key} style={style}>{emptyCell(d.therapy_area_name)}</TableCell>;
      case "sku_code":
        return (
          <TableCell key={key} style={style}>
            {d.sku_code
              ? <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200" title={d.sku_label ?? undefined}>{d.sku_code}</span>
              : <span className="text-muted-foreground">{EMPTY_CELL}</span>}
          </TableCell>
        );
      case "product_name":
        return (
          <TableCell key={key} style={style}>
            {d.product_name
              ? <span title={d.product_code ?? undefined}>{d.product_name}{d.product_sku_variant ? <span className="text-muted-foreground"> · {d.product_sku_variant}</span> : null}</span>
              : <span className="text-muted-foreground">{EMPTY_CELL}</span>}
          </TableCell>
        );
      case "target_country":
        return <TableCell key={key} style={style}>{emptyCell(d.target_country)}</TableCell>;
      case "division_name":
        return (
          <TableCell key={key} style={style}>
            {d.division_name
              ? <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs border bg-violet-50 text-violet-700 border-violet-200 whitespace-nowrap max-w-full truncate" title={d.division_name}>{d.division_name}</span>
              : <span className="text-muted-foreground">{EMPTY_CELL}</span>}
          </TableCell>
        );
      case "methods_of_delivery":
        return (
          <TableCell key={key} style={style}>
            {(d.methods_of_delivery ?? []).length === 0 ? (
              <span className="text-muted-foreground">{EMPTY_CELL}</span>
            ) : (
              <div className="flex flex-wrap gap-1">
                {(d.methods_of_delivery ?? []).slice(0, 2).map((m) => (
                  <span key={m.id} className="inline-flex items-center px-1.5 py-0.5 rounded text-xs border bg-teal-50 text-teal-700 border-teal-200 whitespace-nowrap max-w-[120px] truncate" title={m.name}>{m.name}</span>
                ))}
                {(d.methods_of_delivery ?? []).length > 2 && (
                  <span className="text-xs text-muted-foreground whitespace-nowrap" title={(d.methods_of_delivery ?? []).map((m) => m.name).join(", ")}>+{(d.methods_of_delivery ?? []).length - 2} more</span>
                )}
              </div>
            )}
          </TableCell>
        );
      case "metadata":
        return (
          <TableCell key={key} style={style}>
            {(d.metadata_chips ?? []).every((c) => c.values.length === 0) ? (
              <span className="text-muted-foreground">{EMPTY_CELL}</span>
            ) : (
              <div className="space-y-0.5">
                {(d.metadata_chips ?? []).map((c) =>
                  c.values.length === 0 ? null : (
                    <div key={c.slug} className="flex flex-wrap gap-1">
                      {c.values.map((v) => (
                        <span
                          key={v.value}
                          title={`${c.name}: ${v.label}`}
                          className={cn(
                            "text-[10px] leading-4 px-1.5 py-0.5 rounded border whitespace-nowrap max-w-[200px] truncate",
                            META_CHIP_TONE[c.slug] ?? "bg-muted text-foreground border-border",
                          )}
                        >{v.label}</span>
                      ))}
                    </div>
                  ),
                )}
              </div>
            )}
          </TableCell>
        );
      case "current_stage_name":
        return (
          <TableCell key={key} style={style}>
            {d.current_stage_name ? (
              <div className="flex flex-col gap-1 items-start">
                {d.document_state_name && (
                  <span
                    className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border uppercase tracking-wide"
                    style={{
                      backgroundColor: (d.document_state_color ?? "#64748B") + "20",
                      borderColor: d.document_state_color ?? "#64748B",
                      color: d.document_state_color ?? "#64748B",
                    }}
                  >{d.document_state_name}</span>
                )}
                <span
                  className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border"
                  style={{
                    backgroundColor: (d.current_stage_color ?? "#64748B") + "20",
                    borderColor: d.current_stage_color ?? "#64748B",
                    color: d.current_stage_color ?? "#64748B",
                  }}
                >{d.current_stage_name}</span>
              </div>
            ) : EMPTY_CELL}
          </TableCell>
        );
      case "sla": {
        const sla = slaBadgeFromServer(d.sla_days_remaining, d.sla_breached);
        return (
          <TableCell key={key} style={style}>
            <span className={cn("inline-flex items-center px-2 py-0.5 rounded text-xs border", SLA_TONE_CLASSES[sla.tone])}>
              {sla.label}
            </span>
          </TableCell>
        );
      }
      case "compliance_risk":
        return (
          <TableCell key={key} style={style}>
            <RiskChip score={(d as { compliance_risk_score?: number | null }).compliance_risk_score} />
          </TableCell>
        );
      case "created_by_name":
        return <TableCell key={key} style={style} className="text-sm">{emptyCell(d.created_by_name)}</TableCell>;
      case "created_at":
        return <TableCell key={key} style={style} className="text-sm text-muted-foreground">{fmtDate(d.created_at)}</TableCell>;
      case "expires_in":
        return (
          <TableCell key={key} style={style}>
            {(() => {
              if (!d.expires_at) return <span className="text-muted-foreground">{EMPTY_CELL}</span>;
              const now = new Date();
              const exp = new Date(d.expires_at);
              const isExpired = exp < now;
              const days = d.working_days_remaining;
              // Spec: expired dark-red, <30d red, 30–60d amber, >60d green
              if (isExpired) {
                return (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold border bg-red-100 text-red-900 border-red-400 whitespace-nowrap">
                    Expired
                  </span>
                );
              }
              if (days !== null && days < 30) {
                return (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border bg-red-50 text-red-700 border-red-200 whitespace-nowrap">
                    {days}d
                  </span>
                );
              }
              if (days !== null && days < 60) {
                return (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border bg-amber-50 text-amber-700 border-amber-200 whitespace-nowrap">
                    {days}d
                  </span>
                );
              }
              return (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border bg-emerald-50 text-emerald-700 border-emerald-200 whitespace-nowrap">
                  {days !== null ? `${days}d` : exp.toLocaleDateString()}
                </span>
              );
            })()}
          </TableCell>
        );
      case "publishing":
        return (
          <TableCell key={key} style={style}>
            <PublishingCell doc={d} onQuickPublish={() => setQuickPublish(d)} />
          </TableCell>
        );
      default: {
        // Custom document fields from the common field list ("field:<slug>").
        if (key.startsWith("field:")) {
          const slug = key.slice(6);
          const chip = (d.metadata_chips ?? []).find((c) => c.slug === slug);
          return (
            <TableCell key={key} style={style}>
              {!chip || chip.values.length === 0 ? (
                <span className="text-muted-foreground">{EMPTY_CELL}</span>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {chip.values.map((v) => (
                    <span
                      key={v.value}
                      title={`${chip.name}: ${v.label}`}
                      className={cn(
                        "text-[10px] leading-4 px-1.5 py-0.5 rounded border whitespace-nowrap max-w-[200px] truncate",
                        META_CHIP_TONE[chip.slug] ?? "bg-muted text-foreground border-border",
                      )}
                    >{v.label}</span>
                  ))}
                </div>
              )}
            </TableCell>
          );
        }
        return <TableCell key={key} style={style} />;
      }
    }
  }

  return (
    <FileDropZone
      className="p-8 min-h-full"
      disabled={isViewOnly}
      onFiles={(files) => {
        stashDroppedFiles(files);
        navigate("/app/documents/upload-multiple");
      }}
    >
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <FileText className="h-6 w-6 text-primary" /> {t("documents.title")}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            {t("documents.subtitle")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {viewMode === "list" && (
            <>
              <ViewsMenu
                views={views}
                activeViewId={activeViewId}
                dirty={dirty}
                config={config}
                onSelect={selectView}
                onResetDefault={resetToBaseline}
              />
              <ColumnChooser config={config} onChange={setConfig} registry={registry} />
            </>
          )}
          <div className="inline-flex rounded-md border bg-card p-0.5" role="group" aria-label={t("documents.viewMode")}>
            <button
              type="button"
              onClick={() => setViewMode("list")}
              aria-pressed={viewMode === "list"}
              title={t("documents.viewListTitle")}
              className={cn(
                "inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded transition-colors",
                viewMode === "list"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted",
              )}
            >
              <ListIcon className="h-3.5 w-3.5" /> {t("documents.viewList")}
            </button>
            <button
              type="button"
              onClick={() => setViewMode("tiles")}
              aria-pressed={viewMode === "tiles"}
              title={t("documents.viewTilesTitle")}
              className={cn(
                "inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded transition-colors",
                viewMode === "tiles"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted",
              )}
            >
              <LayoutGrid className="h-3.5 w-3.5" /> {t("documents.viewTiles")}
            </button>
          </div>
          {!isViewOnly && (
            <Button onClick={() => navigate("/app/documents/new")} className="gap-1.5">
              <Plus className="h-4 w-4" /> {t("documents.newDocument")}
            </Button>
          )}
        </div>
      </div>

      {/* Filters live in the app's left nav sidebar (desktop) or the
          slide-out sheet below (narrow screens) — main column is full width. */}
      <div className="flex items-start gap-4">
        {/* Search rail.
            - Saved searches are always present: a saved search has to be
              reachable BEFORE you are searching, or it can never be applied.
            - The facet sections are only meaningful while a search is running —
              their counts come from the server and cover the whole match set,
              not just the page on screen.
            Both live here rather than in DocumentFilterPanel because the facet
            selection is local state of THIS useDocumentFilterData() instance;
            the panel calls the hook separately and would apply a saved search
            to its own copy, where nothing would see it. */}
        <div className="w-52 shrink-0 space-y-4 hidden lg:block">
          {/* Binder tree — Roadmap #15. Above the facets because it is
              navigation (where in the library you are looking) rather than
              refinement (what you are looking for), and it stays useful whether
              or not a search is running. */}
          <DocumentBinderTree
            selectedBinderId={selectedBinderId}
            onSelect={setSelectedBinderId}
          />
          {selectedBinderId != null && (
            <div className="space-y-1.5 rounded-md border bg-muted/30 p-2 text-xs" data-testid="binder-scope-controls">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <Checkbox
                  checked={includeSubBinders}
                  onCheckedChange={(c) => setIncludeSubBinders(!!c)}
                  data-testid="checkbox-include-sub-binders"
                />
                Include sub-binders
              </label>
              <Link to={`/app/binders/${selectedBinderId}`} className="underline" data-testid="link-open-binder-page">
                Open binder page
              </Link>
            </div>
          )}
          {searchMode && (
          <>
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">{t("documents.refine")}</h2>
              {activeFacetCount > 0 && (
                <Button size="sm" variant="ghost" onClick={clearSearchFacets}>{t("common.clear")}</Button>
              )}
            </div>
            {SEARCH_FACET_SECTIONS.map((section) => {
              const buckets = searchFacets[section.key] ?? [];
              if (buckets.length === 0) return null;
              const selected = facetFilters[section.key] ?? [];
              return (
                <div key={section.key} className="space-y-1">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {section.label}
                  </h3>
                  {buckets.map((b) => (
                    <label key={b.value} className="flex items-center gap-2 text-sm cursor-pointer py-0.5">
                      <Checkbox
                        checked={selected.includes(b.value)}
                        onCheckedChange={() => toggleSearchFacet(section.key as SearchFacetKey, b.value)}
                      />
                      <span className="flex-1 truncate">{b.label ?? b.value}</span>
                      <span className="text-xs text-muted-foreground">{b.count}</span>
                    </label>
                  ))}
                </div>
              );
            })}
          </>
          )}
          <SavedSearches
            currentFilters={currentSearchFilters}
            onApply={applySavedSearch}
          />
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-3">
            <div className="relative flex-1 max-w-md">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder={t("documents.searchPlaceholder")}
                className="pl-8"
                value={filters.search}
                onChange={(e) => setFilter("search", e.target.value)}
              />
            </div>
            {/* Mobile / narrow: filters open in a sheet */}
            <Sheet open={filterSheetOpen} onOpenChange={setFilterSheetOpen}>
              <SheetTrigger asChild>
                <Button variant="outline" className="lg:hidden gap-1.5">
                  <SlidersHorizontal className="h-4 w-4" /> {t("common.filters")}
                  {activeChips.length > 0 && (
                    <span className="ml-0.5 inline-flex items-center justify-center h-5 min-w-5 px-1 rounded-full bg-primary text-primary-foreground text-[10px] font-semibold">
                      {activeChips.length}
                    </span>
                  )}
                </Button>
              </SheetTrigger>
              <SheetContent side="left" className="w-[320px] overflow-y-auto">
                <SheetHeader className="mb-2">
                  <SheetTitle>{t("common.filters")}</SheetTitle>
                </SheetHeader>
                <DocumentFilterPanel />
              </SheetContent>
            </Sheet>
          </div>

          {/* Applied-filter chips */}
          {activeChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 mb-3">
              {activeChips.map((chip) => (
                <span
                  key={chip.key}
                  className="inline-flex items-center gap-1 pl-2.5 pr-1 py-0.5 rounded-full border bg-indigo-50 border-indigo-200 text-indigo-800 text-xs"
                >
                  {chip.label}
                  <button
                    type="button"
                    onClick={chip.clear}
                    aria-label={t("documents.removeFilter", { label: chip.label })}
                    className="inline-flex items-center justify-center h-4 w-4 rounded-full hover:bg-indigo-200 transition-colors"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={clearAll}
                className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground ml-1"
              >
                {t("common.clearAll")}
              </button>
            </div>
          )}

          {/* Result summary while searching — the server's count across the
              whole match set, not the page. */}
          {searchMode && (
            <p className="text-sm text-muted-foreground mb-3">
              {docsQ.isLoading
                ? t("documents.searching")
                : t("documents.resultCount", { count: totalItems, query: filters.search.trim() })}
            </p>
          )}

          {/* Bulk actions. Selection lives in the list view (the tile view has
              no per-row control surface), mirroring the Asset Library toolbar.
              The selection actions and the cross-page selection summary (Veeva
              "select all matching") render in a bar pinned to the bottom of the
              page, so selecting a row never moves the table (M4). */}
          {viewMode === "list" && (
            <DocumentBulkToolbar
              selectedIds={selectedIds}
              stages={allStages}
              isTenantAdmin={isTenantAdmin}
              isViewOnly={isViewOnly}
              onClearSelection={() => { setSelectedIds([]); setMatchInfo(null); }}
              onChanged={() => { void qc.invalidateQueries({ queryKey: ["documents"] }); }}
              extraActions={<AddToCartAction selectedIds={selectedIds} />}
              binderId={selectedBinderId}
              binderName={selectedBinderName}
              wholeLibrary={!!matchInfo?.wholeLibrary}
              selectionNote={
                <span className="text-sm flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="documents-selection-banner">
                  {matchInfo ? (
                    <span>
                      <b>{selectedIds.length.toLocaleString()}</b> selected across pages.{" "}
                      {matchInfo.capped
                        ? <>{matchInfo.total.toLocaleString()} match; the first {matchInfo.limit.toLocaleString()} are selected (the bulk-action limit).</>
                        : <>All {matchInfo.total.toLocaleString()} matching documents are selected.</>}
                      {matchInfo.wholeLibrary && (
                        <> <b data-testid="documents-selection-whole-library">No filter is applied: this is every document in the library.</b></>
                      )}
                    </span>
                  ) : allOnPageSelected && totalItems > paged.length ? (
                    <span>
                      All {paged.length} documents on this page are selected
                      {selectedIds.length > paged.length ? ` (${selectedIds.length} in total across pages)` : ""}.
                    </span>
                  ) : (
                    <span>
                      <b>{selectedIds.length}</b> selected{selectedIds.some((id) => !paged.some((d) => d.id === id)) ? " (including other pages)" : ""}.
                    </span>
                  )}
                  {!matchInfo && totalItems > selectedIds.length && (
                    <Button
                      size="sm"
                      variant="link"
                      className="h-auto p-0"
                      disabled={resolving}
                      onClick={() => void selectAllMatching()}
                      data-testid="button-select-all-matching"
                    >
                      {resolving ? "Selecting…" : `Select all ${totalItems.toLocaleString()} matching`}
                    </Button>
                  )}
                </span>
              }
            />
          )}

      {viewMode === "tiles" ? (
        <div>
          {docsQ.isLoading && (
            <div className="text-center text-muted-foreground py-12">{t("common.loading")}</div>
          )}
          {!docsQ.isLoading && filtered.length === 0 && (
            <div className="text-center text-muted-foreground py-12 border rounded-md bg-card">
              {docs.length === 0
                ? t("documents.emptyNoDocuments")
                : t("documents.emptyNoMatch")}
            </div>
          )}
          {filtered.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
              {paged.map((d) => {
                const sla = slaBadgeFromServer(d.sla_days_remaining, d.sla_breached);
                const stageColor = d.current_stage_color ?? "#64748B";
                return (
                  <div
                    key={d.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => navigate(`/app/documents/${d.id}`)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        navigate(`/app/documents/${d.id}`);
                      }
                    }}
                    className={cn(
                      "group cursor-pointer rounded-md border bg-card overflow-hidden hover:border-primary hover:shadow-sm transition-all flex flex-col",
                      d.sla_breached && "border-rose-200",
                      d.is_disabled === 1 && "opacity-60",
                    )}
                  >
                    <div
                      className="h-1 w-full"
                      style={{ backgroundColor: stageColor }}
                      aria-hidden
                    />
                    {d.is_disabled === 1 && (
                      <div className="px-3 pt-2">
                        <ArchivedBadge />
                      </div>
                    )}
                    <DocThumbnail
                      assetId={d.thumbnail_asset_id}
                      mimeType={d.thumbnail_mime_type}
                      title={d.title}
                      docId={d.id}
                    />
                    <div className="p-3 flex flex-col gap-2 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-mono text-[11px] text-muted-foreground flex items-center gap-1.5">
                        {d.document_number}
                        {d.translation_count > 0 && (
                          <span className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-muted text-[10px]" title={`${d.translation_count} translation${d.translation_count !== 1 ? "s" : ""}`}>
                            <Globe className="h-2.5 w-2.5" /> {d.translation_count}
                          </span>
                        )}
                        {d.translated_from && (
                          <span className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-muted text-[10px]" title={`Translation of ${d.translated_from.document_number}`}>
                            <Link2 className="h-2.5 w-2.5" /> tr: {d.translated_from.document_number}
                          </span>
                        )}
                      </div>
                      <span className={cn("inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border whitespace-nowrap", SLA_TONE_CLASSES[sla.tone])}>
                        {sla.label}
                      </span>
                    </div>
                    <div className="font-medium text-sm leading-snug line-clamp-2 group-hover:text-primary transition-colors">
                      {d.title}
                    </div>
                    <div className="text-xs text-muted-foreground line-clamp-1">
                      {emptyCell(d.document_type_label)}
                      {d.brand_name ? ` · ${d.brand_name}` : ""}
                      {d.molecule_name ? ` · ${d.molecule_name}` : ""}
                    </div>
                    <div className="text-xs text-muted-foreground line-clamp-1">
                      {emptyCell(d.therapy_area_name)}
                      {d.target_country ? ` · ${d.target_country}` : ""}
                    </div>
                    {d.metadata_chips && d.metadata_chips.some((c) => c.values.length > 0) && (
                      <div className="flex flex-wrap gap-1">
                        {d.metadata_chips.flatMap((c) =>
                          c.values.slice(0, 3).map((v) => (
                            <span
                              key={`${c.slug}-${v.value}`}
                              title={`${c.name}: ${v.label}`}
                              className={cn(
                                "text-[10px] leading-4 px-1.5 py-0.5 rounded border whitespace-nowrap max-w-[140px] truncate",
                                META_CHIP_TONE[c.slug] ?? "bg-muted text-foreground border-border",
                              )}
                            >{v.label}</span>
                          )),
                        )}
                      </div>
                    )}
                    <div className="mt-auto flex items-center justify-between gap-2 pt-2 border-t">
                      {d.current_stage_name ? (
                        <span
                          className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium border whitespace-nowrap max-w-[55%] truncate"
                          style={{
                            backgroundColor: stageColor + "20",
                            borderColor: stageColor,
                            color: stageColor,
                          }}
                          title={d.current_stage_name}
                        >{d.current_stage_name}</span>
                      ) : <span className="text-[10px] text-muted-foreground">{EMPTY_CELL}</span>}
                      {d.document_state_name && (
                        <span
                          className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-semibold border uppercase tracking-wide whitespace-nowrap"
                          style={{
                            backgroundColor: (d.document_state_color ?? "#64748B") + "20",
                            borderColor: d.document_state_color ?? "#64748B",
                            color: d.document_state_color ?? "#64748B",
                          }}
                          title={`Document state: ${d.document_state_name}`}
                        >{d.document_state_name}</span>
                      )}
                      <span className="text-[10px] text-muted-foreground whitespace-nowrap">
                        {fmtDate(d.created_at)}
                      </span>
                      <CartToggleButton documentId={d.id} />
                    </div>
                    {/* Publishing (migration 091). The card view gets the same
                        indicator as the table so the two cannot disagree — but
                        only when there is something to say, since a card is
                        denser than a row and an em-dash here is pure noise. */}
                    {d.publishing && d.publishing.kind !== "not_approved" && (
                      <div className="pt-1.5" onClick={(e) => e.preventDefault()}>
                        <PublishingCell doc={d} onQuickPublish={() => setQuickPublish(d)} />
                      </div>
                    )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
      <div className="rounded-md border bg-card overflow-x-auto">
        <Table style={{ tableLayout: "fixed", width: "max-content", minWidth: "100%" }}>
          <TableHeader>
            <TableRow>
              <TableHead className="w-[36px]">
                <Checkbox
                  checked={allOnPageSelected}
                  aria-label={allOnPageSelected ? "Deselect all on this page" : "Select all on this page"}
                  onCheckedChange={toggleSelectAllOnPage}
                />
              </TableHead>
              {config.columns.map((k) => <HeaderCell key={k} colKey={k} />)}
              <TableHead className="w-[76px]" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {docsQ.isLoading && (
              <TableRow><TableCell colSpan={config.columns.length + 2} className="text-center text-muted-foreground py-8">{t("common.loading")}</TableCell></TableRow>
            )}
            {!docsQ.isLoading && filtered.length === 0 && (
              <TableRow><TableCell colSpan={config.columns.length + 2} className="text-center text-muted-foreground py-12">
                {searchMode
                  ? t("documents.emptyNoSearchMatch")
                  : docs.length === 0
                    ? t("documents.emptyNoDocuments")
                    : t("documents.emptyNoMatch")}
              </TableCell></TableRow>
            )}
            {paged.map((d) => {
              return (
                <TableRow
                  key={d.id}
                  className={cn(
                    "cursor-pointer",
                    d.sla_breached && "bg-rose-50/50 hover:bg-rose-50",
                    d.is_disabled === 1 && "opacity-60",
                    selectedIds.includes(d.id) && "bg-primary/5",
                  )}
                  onClick={() => navigate(`/app/documents/${d.id}`)}
                >
                  <TableCell onClick={(e) => { e.stopPropagation(); toggleSelected(d.id); }}>
                    <Checkbox
                      checked={selectedIds.includes(d.id)}
                      aria-label={`Select ${d.document_number}`}
                    />
                  </TableCell>
                  {config.columns.map((k) => renderCell(d, k))}
                  <TableCell onClick={(e) => e.stopPropagation()} className="flex items-center gap-1.5 justify-end">
                    <CartToggleButton documentId={d.id} />
                    {/* M9: fallback marker when neither the number nor the title
                        column is shown (the badge normally sits in those). */}
                    {d.is_disabled === 1 && !config.columns.includes("document_number") && !config.columns.includes("title") && (
                      <ArchivedBadge />
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted transition-colors"
                          aria-label="Row actions"
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {false && (
                          <DropdownMenuItem
                            onClick={() => navigate(`/app/documents/${d.id}?tab=where-used`)}
                            className="gap-2"
                          >
                            <Network className="h-3.5 w-3.5" />
                            Where Used
                          </DropdownMenuItem>
                        )}
                        {isTenantAdmin && (
                          <DropdownMenuItem
                            onClick={() => {
                              if (d.is_disabled === 1) {
                                disableStatusMutation.mutate({ id: d.id, is_disabled: false });
                                return;
                              }
                              setDisableTarget({ id: d.id, document_number: d.document_number });
                            }}
                            className="gap-2"
                          >
                            {d.is_disabled === 1
                              ? <><RotateCcw className="h-3.5 w-3.5" /> Enable</>
                              : <><Ban className="h-3.5 w-3.5" /> Disable</>}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      )}

      {/* CMS-68 — one bar serves both the table and the tile view. */}
      <div className="rounded-md border border-border bg-card mt-3">
        <PaginationBar
          page={page}
          totalPages={totalPages}
          pageSize={pageSize}
          totalItems={totalItems}
          onPage={setPage}
          onPageSize={setPageSize}
          noun="document"
          testIdPrefix="documents"
        />
      </div>

          {/* Helper text for first-run empty state */}
          {!docsQ.isLoading && docs.length === 0 && (
            <p className="text-xs text-muted-foreground mt-4 text-center">
              Tip: add reference data first (
              <Link className="underline" to="/app/admin/reference/brands">Brands</Link>,{" "}
              <Link className="underline" to="/app/admin/reference/therapy-areas">Therapy Areas</Link>,{" "}
              <Link className="underline" to="/app/admin/reference/countries">Countries</Link>
              ) so the create form's pickers have options.
            </p>
          )}
        </div>
      </div>

      <DisableDocumentConfirm
        open={disableTarget !== null}
        onOpenChange={(o) => { if (!o) setDisableTarget(null); }}
        documentNumber={disableTarget?.document_number ?? ""}
        onConfirm={() => {
          if (disableTarget) disableStatusMutation.mutate({ id: disableTarget.id, is_disabled: true });
          setDisableTarget(null);
        }}
      />

      {/* Quick publish (migration 091). Mounted only while a row is chosen so
          the dialog's own queries are not running for every list view. */}
      {quickPublish && (
        <PublishDialog
          open
          onOpenChange={(o) => {
            if (!o) {
              setQuickPublish(null);
              // The badge is computed from publication_records, so the list has
              // to re-read after something is published from it.
              void qc.invalidateQueries({ queryKey: ["documents"] });
            }
          }}
          documentId={quickPublish.id}
          documentNumber={quickPublish.document_number}
        />
      )}
    </FileDropZone>
  );
}
