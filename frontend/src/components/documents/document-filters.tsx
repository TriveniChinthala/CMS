import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronsUpDown } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useProductsEnabled } from "@/hooks/use-products-enabled";
import { Button } from "@/components/ui/button";
import {
  Collapsible, CollapsibleContent, CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from "@/components/ui/command";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Shared document-list types (moved out of pages/documents.tsx so the filter
// panel can live in the app sidebar while the list stays on the page).
// ---------------------------------------------------------------------------

export interface MetaChipValue { value: string; label: string }
export interface MetaChip {
  slug: string;
  name: string;
  field_type: string;
  values: MetaChipValue[];
}
export interface DocRow {
  id: number;
  document_number: string;
  title: string;
  object_type_id: number;
  object_type_name: string | null;
  object_type_slug: string | null;
  brand_name: string | null;
  molecule_name: string | null;
  therapy_area_name: string | null;
  target_country: string | null;
  sku_code: string | null;
  sku_label: string | null;
  /** Migration 155: the product row the document holds (null for most older documents). */
  product_id?: number | null;
  product_name?: string | null;
  product_code?: string | null;
  product_sku_variant?: string | null;
  // Migration 051 — task priority.
  priority?: string;
  current_stage_id: number;
  current_stage_name: string | null;
  current_stage_color: string | null;
  current_stage_sla_days: number | null;
  current_stage_entered_at: string | null;
  document_state_id: number | null;
  document_state_name: string | null;
  document_state_color: string | null;
  created_by: number;
  created_by_name: string | null;
  created_at: string;
  start_date: string | null;
  metadata_chips?: MetaChip[];
  document_type_code: string | null;
  document_type_label: string | null;
  document_type_category: string | null;
  content_type: "promotional" | "non_promotional";
  division_id: number | null;
  division_name: string | null;
  methods_of_delivery?: Array<{ id: number; name: string; slug: string }>;
  countries?: Array<{ code: string; name: string }>;
  therapy_areas?: Array<{ id: number; name: string }>;
  languages?: Array<{ slug: string; name: string }>;
  expires_at: string | null;
  approved_at: string | null;
  working_days_remaining: number | null;
  sla_days_remaining: number | null;
  sla_breached: boolean | null;
  thumbnail_asset_id: number | null;
  thumbnail_mime_type: string | null;
  // CMS-87: tenant-admin visibility toggle. Non-admins never receive a
  // disabled document from the API at all, so this is only ever 1 for a
  // tenant-admin viewer.
  is_disabled: number;
  // Translation Management: language count for a source document, or the
  // source it was translated from — never both non-empty on the same row.
  translation_count: number;
  translated_from: { document_id: number; document_number: string } | null;
  // AI provenance (migration 101). `ai_generated` says the document was DRAFTED
  // by an AI surface; it is not a quality signal and carries no workflow
  // meaning on its own — it exists so a reviewer knows what they are reading.
  ai_generated?: boolean;
  ai_generation_surface?: string | null;
  // Data classification (migration 105). Defaults to 'internal' for every row,
  // so this is never undefined in practice — it is optional only so the type
  // still describes a response from a server that predates the column.
  classification?: string;
  // Publishing state (migration 091). One rollup per row, computed server-side
  // by publishingIndicator() so the list and the document's own Publications
  // tab can never disagree about what is in market.
  publishing?: {
    kind: "recalled" | "expiring" | "published" | "scheduled" | "not_published" | "not_approved";
    channels: number;
    scheduled_count: number;
    recalled_count: number;
    next_scheduled_at: string | null;
    expires_at: string | null;
    days_until_expiry: number | null;
  };
  // Full-text search only (GET /api/documents?q=…). ts_headline fragment with
  // <mark>…</mark> around the matched terms, and its ts_rank score.
  snippet?: string | null;
  rank?: number;
}

// ---------------------------------------------------------------------------
// Server-side full-text search (pg-migrations/047 + services/documentSearch.ts)
// ---------------------------------------------------------------------------

export type SearchFacetKey = "status" | "content_type" | "brand" | "country" | "therapy";

export interface FacetBucket { value: string; label?: string; count: number }

export type SearchFacets = Record<SearchFacetKey, FacetBucket[]>;

export interface DocumentSearchResponse {
  documents: DocRow[];
  facets: SearchFacets;
  total: number;
  page: number;
  per_page: number;
  query: string;
}

export const EMPTY_FACETS: SearchFacets = {
  status: [], content_type: [], brand: [], country: [], therapy: [],
};

/** Facet dimension -> the query parameter the search endpoint expects. */
const FACET_PARAM: Record<SearchFacetKey, string> = {
  status: "status",
  content_type: "content_type",
  brand: "brand_id",
  country: "country",
  therapy: "therapy_id",
};

export const SEARCH_FACET_SECTIONS: Array<{ key: SearchFacetKey; label: string }> = [
  { key: "status", label: "Status" },
  { key: "content_type", label: "Content Type" },
  { key: "brand", label: "Brand" },
  { key: "country", label: "Country" },
  { key: "therapy", label: "Therapy Area" },
];

// ---------------------------------------------------------------------------
// Saved searches (backend: /api/search/saved, pg-migrations/064).
//
// What gets saved is exactly the server's DocumentSearchFilters shape — the
// query text plus the five facet dimensions — because that is precisely what
// the search request is made of. Nothing else in FilterState belongs here: the
// sidebar filters are persisted on their own (localStorage) and keep applying
// on top of whatever search is active.
//
// Applying one re-populates those controls and lets the existing search query
// re-fire. There is deliberately no separate "run saved search" request.
// ---------------------------------------------------------------------------

/** Mirror of backend services/documentSearch.ts DocumentSearchFilters. */
export interface SavedSearchFilters {
  q: string;
  statuses: string[];
  contentTypes: string[];
  brandIds: number[];
  therapyIds: number[];
  countries: string[];
}

export interface SavedDocumentSearch {
  id: number;
  name: string;
  filters: SavedSearchFilters;
  created_at: string;
}

export const EMPTY_SAVED_FILTERS: SavedSearchFilters = {
  q: "", statuses: [], contentTypes: [], brandIds: [], therapyIds: [], countries: [],
};

type FacetSelection = Partial<Record<SearchFacetKey, string[]>>;

/** Facet selections + query text -> the persisted filter set. */
export function toSavedFilters(q: string, facets: FacetSelection): SavedSearchFilters {
  const nums = (v: string[] | undefined): number[] =>
    (v ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return {
    q: q.trim(),
    statuses: facets.status ?? [],
    contentTypes: facets.content_type ?? [],
    brandIds: nums(facets.brand),
    therapyIds: nums(facets.therapy),
    countries: facets.country ?? [],
  };
}

/** The persisted filter set -> facet selections the UI controls understand. */
export function fromSavedFilters(f: SavedSearchFilters): FacetSelection {
  const keep = (v: string[]): string[] | undefined => (v.length > 0 ? v : undefined);
  return {
    status: keep(f.statuses ?? []),
    content_type: keep(f.contentTypes ?? []),
    brand: keep((f.brandIds ?? []).map(String)),
    therapy: keep((f.therapyIds ?? []).map(String)),
    country: keep(f.countries ?? []),
  };
}

export interface StageMini { id: number; name: string; lifecycle_id: number }
export interface UserMini { id: number; name: string | null; email: string }

// ---------------------------------------------------------------------------
// Filter state - one object drives the filtered list AND the facet counts.
// Persisted to localStorage so it survives navigation and page refresh.
// ---------------------------------------------------------------------------

export interface FilterState {
  search: string; stage: string; owner: string; sku: string; docType: string;
  contentType: string; division: string; method: string; expiry: string;
  ind: string; aud: string; lang: string; country: string; sla: string;
  /** Product name (every variant row of it). Only offered when some document holds a product. */
  product: string;
  /**
   * M9 — archived (is_disabled) documents: "all" = the server default (hidden,
   * except inside a binder), or "exclude" / "include" / "only". Only a tenant
   * admin is ever sent an archived document, so only they see the control.
   */
  archived: string;
}

export const DEFAULT_FILTERS: FilterState = {
  search: "", stage: "all", owner: "all", sku: "all", docType: "all",
  contentType: "all", division: "all", method: "all", expiry: "all",
  ind: "all", aud: "all", lang: "all", country: "all", sla: "all",
  product: "all",
  archived: "all",
};

const STORAGE_KEY = "documents.filters";

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function loadFilters(): FilterState {
  if (typeof window === "undefined") return DEFAULT_FILTERS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FILTERS;
    const parsed = JSON.parse(raw) as Partial<FilterState>;
    // Only accept known keys; fall back per-key so schema changes degrade safely.
    const out = { ...DEFAULT_FILTERS };
    for (const k of Object.keys(DEFAULT_FILTERS) as Array<keyof FilterState>) {
      if (typeof parsed[k] === "string") out[k] = parsed[k] as string;
    }
    return out;
  } catch {
    return DEFAULT_FILTERS;
  }
}

export const PAGE_SIZE_OPTIONS = [25, 50, 100, 200];
const PAGE_SIZE_KEY = "documents.pageSize";

function loadPageSize(): number {
  if (typeof window === "undefined") return 25;
  const saved = Number(window.localStorage.getItem(PAGE_SIZE_KEY));
  return PAGE_SIZE_OPTIONS.includes(saved) ? saved : 25;
}

interface DocumentFiltersContextValue {
  filters: FilterState;
  setFilter: (key: keyof FilterState, value: string) => void;
  clearAll: () => void;
  // CMS-68 — paging lives here rather than in the page component because the
  // data hook needs it to build the request.
  page: number;
  pageSize: number;
  setPage: (p: number) => void;
  setPageSize: (n: number) => void;
}

const DocumentFiltersContext = createContext<DocumentFiltersContextValue | null>(null);

export function DocumentFiltersProvider({ children }: { children: React.ReactNode }) {
  const [filters, setFilters] = useState<FilterState>(loadFilters);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(loadPageSize);

  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(filters)); } catch { /* ignore */ }
  }, [filters]);

  useEffect(() => {
    try { window.localStorage.setItem(PAGE_SIZE_KEY, String(pageSize)); } catch { /* ignore */ }
  }, [pageSize]);

  const value = useMemo<DocumentFiltersContextValue>(() => ({
    filters,
    // Any filter change returns to page 1 — otherwise a narrower filter can
    // leave the user stranded past the last page.
    setFilter: (key, v) => setFilters((prev) => {
      if (prev[key] === v) return prev;
      setPage(1);
      return { ...prev, [key]: v };
    }),
    clearAll: () => { setPage(1); setFilters(DEFAULT_FILTERS); },
    page,
    pageSize,
    setPage,
    setPageSize: (n: number) => { setPage(1); setPageSize(n); },
  }), [filters, page, pageSize]);

  return (
    <DocumentFiltersContext.Provider value={value}>
      {children}
    </DocumentFiltersContext.Provider>
  );
}

export function useDocumentFilters(): DocumentFiltersContextValue {
  const ctx = useContext(DocumentFiltersContext);
  if (!ctx) throw new Error("useDocumentFilters must be used within DocumentFiltersProvider");
  return ctx;
}

/** Paging slice of the same context, for readability at call sites. */
export function useDocumentPaging() {
  const { page, pageSize, setPage, setPageSize } = useDocumentFilters();
  return { page, pageSize, setPage, setPageSize };
}

// ---------------------------------------------------------------------------
// Server-side filtering (beta blocker B3)
//
// Every filter in FilterState is applied by the SERVER (GET /api/documents,
// services/documentSearch.ts), together with the typed search, the search
// facets, the binder scope, the column sort and paging. The browser never
// holds more than one page of documents. Each FilterState key maps to one
// query parameter; the server reproduces the predicate the browser used to
// run (matchesFilters) for that parameter.
// ---------------------------------------------------------------------------

/** FilterState key (except `search`) -> GET /api/documents query parameter. */
const FILTER_PARAM: Record<SidebarFacetKey, string> = {
  stage: "stage_id",
  owner: "created_by",
  sku: "sku_code",
  docType: "document_type_code",
  contentType: "doc_content_type",
  division: "division_id",
  method: "method_id",
  expiry: "expiry",
  ind: "indication",
  aud: "audience",
  lang: "language",
  country: "country_code",
  sla: "sla",
  product: "product",
};

/** Sidebar filter dimensions the server counts for the panel (GET /api/documents/filter-facets). */
// `archived` is a scope, not a counted dimension: it rides along as its own
// `archived` parameter (see filterParamMap).
export type SidebarFacetKey = Exclude<keyof FilterState, "search" | "archived">;
export type SidebarFacets = Record<SidebarFacetKey, FacetBucket[]>;

/**
 * The filter set as parameter -> values. ONE builder for the list request, the
 * panel's facet request and the "select all N matching" body, so the three can
 * never describe different result sets.
 */
function filterParamMap(
  filters: FilterState,
  searchTerm: string,
  facetFilters: Partial<Record<SearchFacetKey, string[]>>,
  binderId: number | null,
  includeDescendants: boolean,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (searchTerm) out.q = [searchTerm];
  for (const [key, param] of Object.entries(FILTER_PARAM) as Array<[SidebarFacetKey, string]>) {
    if (filters[key] !== "all") out[param] = [filters[key]];
  }
  // M9 — archived scope. Sent to the list, the panel's facet counts and
  // "select all matching" alike, so all three agree on whether archived
  // documents are in the result set.
  if (filters.archived !== "all") out.archived = [filters.archived];
  for (const [key, values] of Object.entries(facetFilters)) {
    if (values && values.length > 0) out[FACET_PARAM[key as SearchFacetKey]] = values;
  }
  if (binderId !== null) {
    out.binder_id = [String(binderId)];
    if (!includeDescendants) out.include_descendants = ["false"];
  }
  return out;
}

function toSearchParams(map: Record<string, string[]>): URLSearchParams {
  const p = new URLSearchParams();
  for (const [k, vs] of Object.entries(map)) for (const v of vs) p.append(k, v);
  return p;
}

// ---------------------------------------------------------------------------
// Shared data hook - queries + derived option lists + facet counts + chips.
// React Query dedupes these across the sidebar panel and the Documents page.
// ---------------------------------------------------------------------------

export const EXPIRY_LABELS: Record<string, string> = {
  active: "Active (>30d remaining)", expiring_soon: "Expiring soon (<30d)",
  expired: "Expired", none: "No expiry set",
};
export const SLA_LABELS: Record<string, string> = { breached: "SLA breached", ok: "Within SLA" };
export const ARCHIVED_LABELS: Record<string, string> = {
  exclude: "Hide archived", include: "Include archived", only: "Archived only",
};

/** True when the user has narrowed the list in any way. */
export function anyFilterActive(f: FilterState): boolean {
  return Object.entries(f).some(([k, v]) =>
    k === "search" ? String(v).trim() !== "" : v !== "all",
  );
}

export interface DocumentListSort { key: string; dir: "asc" | "desc" }

/**
 * `binderId` (Roadmap #15) is a NAVIGATION context, not a member of FilterState:
 * it is not persisted with the other filters, it does not appear in the filter
 * chips, and a saved search never carries it. It rides along as a `binder_id`
 * query param, so the server narrows to the binder's members before paging,
 * counting or faceting.
 *
 * `sort` is the list's column sort; the server applies it across the whole
 * result set (relevance order wins while a search is active, as before).
 * `withFacets` makes this instance fetch the filter panel's option counts.
 */
export function useDocumentFilterData(
  binderId: number | null = null,
  includeDescendants = true,
  opts: { sort?: DocumentListSort; withFacets?: boolean } = {},
) {
  const { filters, setFilter, clearAll } = useDocumentFilters();
  const { page, pageSize, setPage, setPageSize } = useDocumentPaging();
  const qc = useQueryClient();

  // The search box reaches the server, so it is debounced — a query per
  // keystroke would be a full-text scan per keystroke.
  const rawSearch = filters.search.trim();
  const [searchTerm, setSearchTerm] = useState(rawSearch);
  useEffect(() => {
    // Clearing the box must take effect immediately, or the list keeps showing
    // stale search results for a third of a second after the user empties it.
    if (rawSearch === "") { setSearchTerm(""); return; }
    const timer = setTimeout(() => setSearchTerm(rawSearch), 300);
    return () => clearTimeout(timer);
  }, [rawSearch]);

  const searchMode = searchTerm !== "";
  const filtering = anyFilterActive({ ...filters, search: "" });

  // Facet selections apply to a search only, so they live here rather than in
  // the persisted FilterState, and reset when the search box empties.
  const [facetFilters, setFacetFilters] = useState<Partial<Record<SearchFacetKey, string[]>>>({});
  useEffect(() => { if (!searchMode) setFacetFilters({}); }, [searchMode]);

  const paramMap = useMemo(
    () => filterParamMap(filters, searchTerm, facetFilters, binderId, includeDescendants),
    [filters, searchTerm, facetFilters, binderId, includeDescendants],
  );
  // Column sort is sent only while browsing / filtering: a search is ordered
  // by relevance (exact document number, then rank, then similarity).
  const sortKey = !searchMode && opts.sort ? opts.sort.key : null;
  const sortDir = opts.sort?.dir ?? "desc";

  const listQueryString = (p: number) => {
    const params = toSearchParams(paramMap);
    params.set("page", String(p));
    params.set("per_page", String(pageSize));
    if (sortKey) { params.set("sort", sortKey); params.set("dir", sortDir); }
    return params.toString();
  };

  interface PagedDocs {
    documents: DocRow[]; total: number; page: number; per_page: number;
    facets?: SearchFacets; query?: string;
  }
  const fetchPage = (p: number) => apiFetch<PagedDocs>(`/api/documents?${listQueryString(p)}`);

  // One paged, server-filtered request in every mode.
  const docsQ = useQuery({
    queryKey: ["documents", "list", listQueryString(page)],
    queryFn: () => fetchPage(page),
    placeholderData: (prev) => prev, // keep the table steady while paging
  });

  // "Two pages always ready": warm page N+1 so Next renders from cache.
  useEffect(() => {
    const total = docsQ.data?.total ?? 0;
    if (page * pageSize >= total) return;
    void qc.prefetchQuery({
      queryKey: ["documents", "list", listQueryString(page + 1)],
      queryFn: () => fetchPage(page + 1),
    });
  }, [page, pageSize, docsQ.data?.total, paramMap, sortKey, sortDir]); // eslint-disable-line react-hooks/exhaustive-deps

  // Filter-panel options + counts. Keyed on the search text and the sidebar
  // filters only — the same context the panel has always counted over (no
  // binder, no search facets) — so the panel and the page share one request.
  const facetQueryString = useMemo(
    () => toSearchParams(filterParamMap(filters, searchTerm, {}, null, true)).toString(),
    [filters, searchTerm],
  );
  const facetsQ = useQuery({
    queryKey: ["documents", "filter-facets", facetQueryString],
    queryFn: () => apiFetch<{ facets: SidebarFacets | null }>(`/api/documents/filter-facets?${facetQueryString}`),
    // The page instance only needs labels for the active-filter chips.
    enabled: !!opts.withFacets || filtering,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
  });
  const sidebarFacets = facetsQ.data?.facets ?? null;

  const serverTotal = docsQ.data?.total ?? 0;
  const searchFacets = (searchMode ? docsQ.data?.facets : undefined) ?? EMPTY_FACETS;

  function toggleSearchFacet(key: SearchFacetKey, value: string): void {
    setPage(1);
    setFacetFilters((prev) => {
      const current = prev[key] ?? [];
      const next = current.includes(value)
        ? current.filter((v) => v !== value)
        : [...current, value];
      return { ...prev, [key]: next.length > 0 ? next : undefined };
    });
  }

  function clearSearchFacets(): void {
    setPage(1);
    setFacetFilters({});
  }

  /** The current search state, in the shape POST /api/search/saved persists. */
  const currentSearchFilters = useMemo(
    () => toSavedFilters(searchTerm, facetFilters),
    [searchTerm, facetFilters],
  );

  /**
   * "Select all N matching": the body for POST /api/documents/bulk/resolve-selection.
   * Built from the same parameter map as the list request, plus its sort, so
   * the server resolves exactly the documents (and order) the user sees.
   */
  const selectionBody = useMemo(() => {
    const body: Record<string, unknown> = { mode: "filters", ...paramMap };
    if (sortKey) { body.sort = sortKey; body.dir = sortDir; }
    return body;
  }, [paramMap, sortKey, sortDir]);

  /**
   * Apply a saved search: put the query text back in the box and the facet
   * selections back on the checkboxes. Both feed the EXISTING search query, so
   * the results refresh through the one code path that already exists.
   */
  function applySavedSearch(f: SavedSearchFilters): void {
    setPage(1);
    setFacetFilters(fromSavedFilters(f));
    // Goes through setFilter so the box, the persisted FilterState and the
    // debounce all stay in step — the search re-fires from the same effect a
    // typed query does.
    setFilter("search", f.q ?? "");
  }
  const contentTypesQ = useQuery({
    queryKey: ["content-types", "active"],
    queryFn: () => apiFetch<Array<{ id: number; type_code: string; type_label: string; category: string }>>("/api/content-types?active=1"),
  });
  const stagesQ = useQuery({
    queryKey: ["stages"],
    queryFn: () => apiFetch<StageMini[]>("/api/stages"),
  });
  const usersQ = useQuery({
    queryKey: ["admin", "users"],
    // Admin-only endpoint; non-admins fall back to the owners the server counted.
    queryFn: () => apiFetch<UserMini[]>("/api/admin/users").catch(() => [] as UserMini[]),
  });

  const docs = useMemo(() => asArray<DocRow>(docsQ.data?.documents), [docsQ.data]);
  const allStages = useMemo<StageMini[]>(() => asArray<StageMini>(stagesQ.data), [stagesQ.data]);

  const bucketOptions = (key: SidebarFacetKey) =>
    (sidebarFacets?.[key] ?? []).map((b) => ({ value: b.value, label: b.label ?? b.value }));

  const userOptions = asArray<UserMini>(usersQ.data).length > 0
    ? asArray<UserMini>(usersQ.data).map((u) => ({ id: u.id, name: u.name ?? u.email }))
    : bucketOptions("owner").map((o) => ({ id: Number(o.value), name: o.label }));

  const metaOptions = useMemo(() => {
    const sorted = (xs: Array<{ value: string; label: string }>) =>
      [...xs].sort((a, b) => a.label.localeCompare(b.label));
    return {
      indication: sorted(bucketOptions("ind")),
      audience: sorted(bucketOptions("aud")),
      language: sorted(bucketOptions("lang")),
      country: sorted(bucketOptions("country")),
    };
  }, [sidebarFacets]); // eslint-disable-line react-hooks/exhaustive-deps

  const contentTypes = useMemo(() => asArray<{ id: number; type_code: string; type_label: string; category: string }>(contentTypesQ.data), [contentTypesQ.data]);

  const documentTypeGroups = useMemo(() => {
    const byCategory = new Map<string, Array<{ value: string; label: string }>>();
    for (const ct of contentTypes) {
      const arr = byCategory.get(ct.category) ?? [];
      arr.push({ value: ct.type_code, label: ct.type_label });
      byCategory.set(ct.category, arr);
    }
    return Array.from(byCategory, ([category, options]) => ({
      category,
      options: options.sort((a, b) => a.label.localeCompare(b.label)),
    })).sort((a, b) => a.category.localeCompare(b.category));
  }, [contentTypes]);

  const skuOptions = useMemo(
    () => bucketOptions("sku").sort((a, b) => a.value.localeCompare(b.value)),
    [sidebarFacets], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const productOptions = useMemo(
    () => bucketOptions("product").sort((a, b) => a.value.localeCompare(b.value)),
    [sidebarFacets], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const divisionOptions = useMemo(
    () => bucketOptions("division").sort((a, b) => a.label.localeCompare(b.label)),
    [sidebarFacets], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const methodOptions = useMemo(
    () => bucketOptions("method").sort((a, b) => a.label.localeCompare(b.label)),
    [sidebarFacets], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Facet counts: for each filter, the number of documents matching all OTHER
  // active filters, bucketed by this filter's own value — counted by the server.
  const facetCounts = useMemo(() => {
    const maps = Object.fromEntries(
      (Object.keys(FILTER_PARAM) as SidebarFacetKey[]).map((k) => [
        k, new Map((sidebarFacets?.[k] ?? []).map((b) => [b.value, b.count])),
      ]),
    ) as Record<SidebarFacetKey, Map<string, number>>;
    return maps;
  }, [sidebarFacets]);

  // Applied-filter chips (everything active except the search box, which is
  // visible on its own above the list).
  const activeChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; clear: () => void }> = [];
    const f = filters;
    if (f.stage !== "all") chips.push({ key: "stage", label: `Stage: ${allStages.find((s) => String(s.id) === f.stage)?.name ?? f.stage}`, clear: () => setFilter("stage", "all") });
    if (f.owner !== "all") chips.push({ key: "owner", label: `Created by: ${userOptions.find((u) => String(u.id) === f.owner)?.name ?? f.owner}`, clear: () => setFilter("owner", "all") });
    if (f.sla !== "all") chips.push({ key: "sla", label: SLA_LABELS[f.sla] ?? f.sla, clear: () => setFilter("sla", "all") });
    if (f.division !== "all") chips.push({ key: "division", label: `Division: ${divisionOptions.find((o) => o.value === f.division)?.label ?? f.division}`, clear: () => setFilter("division", "all") });
    if (f.contentType !== "all") chips.push({ key: "contentType", label: `Content: ${f.contentType === "promotional" ? "Promotional" : "Non-Promotional"}`, clear: () => setFilter("contentType", "all") });
    if (f.docType !== "all") chips.push({ key: "docType", label: `Type: ${documentTypeGroups.flatMap((g) => g.options).find((o) => o.value === f.docType)?.label ?? f.docType}`, clear: () => setFilter("docType", "all") });
    if (f.method !== "all") chips.push({ key: "method", label: `Method: ${methodOptions.find((o) => o.value === f.method)?.label ?? f.method}`, clear: () => setFilter("method", "all") });
    if (f.ind !== "all") chips.push({ key: "ind", label: `Indication: ${metaOptions.indication.find((o) => o.value === f.ind)?.label ?? f.ind}`, clear: () => setFilter("ind", "all") });
    if (f.aud !== "all") chips.push({ key: "aud", label: `Audience: ${metaOptions.audience.find((o) => o.value === f.aud)?.label ?? f.aud}`, clear: () => setFilter("aud", "all") });
    if (f.lang !== "all") chips.push({ key: "lang", label: `Language: ${metaOptions.language.find((o) => o.value === f.lang)?.label ?? f.lang}`, clear: () => setFilter("lang", "all") });
    if (f.country !== "all") chips.push({ key: "country", label: `Country: ${metaOptions.country.find((o) => o.value === f.country)?.label ?? f.country}`, clear: () => setFilter("country", "all") });
    if (f.sku !== "all") chips.push({ key: "sku", label: `SKU: ${f.sku}`, clear: () => setFilter("sku", "all") });
    if (f.product !== "all") chips.push({ key: "product", label: `Product: ${f.product}`, clear: () => setFilter("product", "all") });
    if (f.expiry !== "all") chips.push({ key: "expiry", label: `Expiry: ${EXPIRY_LABELS[f.expiry] ?? f.expiry}`, clear: () => setFilter("expiry", "all") });
    if (f.archived !== "all") chips.push({ key: "archived", label: ARCHIVED_LABELS[f.archived] ?? f.archived, clear: () => setFilter("archived", "all") });
    return chips;
  }, [filters, allStages, userOptions, divisionOptions, documentTypeGroups, methodOptions, metaOptions, setFilter]);

  return {
    filters, setFilter, clearAll,
    docsQ, docs, allStages, userOptions,
    metaOptions, documentTypeGroups, skuOptions, productOptions, divisionOptions, methodOptions,
    facetCounts, activeChips,
    // Paging. `serverTotal` is the count across the whole (filtered) result set.
    page, pageSize, setPage, setPageSize, filtering, serverTotal,
    // Full-text search mode: the server ranked and paged these rows and
    // returned facet counts over the whole match set.
    searchMode, searchTerm, searchFacets, facetFilters, toggleSearchFacet, clearSearchFacets,
    // Saved searches: what to persist, and how to restore one.
    currentSearchFilters, applySavedSearch,
    // "Select all N matching" — the same filter set, for resolve-selection.
    selectionBody,
  };
}

// ---------------------------------------------------------------------------
// Panel UI
// ---------------------------------------------------------------------------

// Collapsible section. Module-level so its open/closed state survives parent
// re-renders (an inline component would remount on every render).
export function FilterSection({ title, defaultOpen = true, children }: {
  title: string; defaultOpen?: boolean; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-b last:border-b-0">
      <CollapsibleTrigger className="flex w-full items-center justify-between py-2.5 px-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground transition-colors">
        {title}
        <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 pb-3 space-y-3">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function SearchableFilterSelect({
  value,
  placeholder,
  options,
  onChange,
  onClearLabel,
}: {
  value: string;
  placeholder: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  onClearLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => (o.label + " " + o.value).toLowerCase().includes(q));
  }, [options, query]);

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const selected = options.find((o) => o.value === value);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="h-10 w-full justify-between rounded-md border bg-background px-3 text-left font-normal shadow-none"
        >
          <span className={cn("truncate", !selected && "text-muted-foreground")}>
            {selected?.label ?? placeholder}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="z-[100] w-[--radix-popover-trigger-width] p-0"
        align="start"
        onWheel={(e) => e.stopPropagation()}
      >
        <Command>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder="Search options…"
          />
          <CommandList className="cms-scrollbar max-h-72">
            <CommandEmpty>No results found.</CommandEmpty>
            <CommandGroup>
              <CommandItem
                value={onClearLabel}
                onSelect={() => {
                  onChange("all");
                  setOpen(false);
                }}
              >
                <Check className={cn("mr-2 h-4 w-4", value === "all" ? "opacity-100" : "opacity-0")} />
                <span>{onClearLabel}</span>
              </CommandItem>
              {filtered.map((option) => (
                <CommandItem
                  key={option.value}
                  value={`${option.label} ${option.value}`}
                  onSelect={() => {
                    onChange(option.value);
                    setOpen(false);
                  }}
                >
                  <Check className={cn("mr-2 h-4 w-4", value === option.value ? "opacity-100" : "opacity-0")} />
                  <span className="truncate">{option.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export function DocumentFilterPanel() {
  // The Product filter exists only while the tenant's product master is on (platform admin).
  const productsOn = useProductsEnabled();
  const {
    filters, setFilter, clearAll,
    allStages, userOptions,
    metaOptions, documentTypeGroups, skuOptions, productOptions, divisionOptions, methodOptions,
    facetCounts, activeChips,
  } = useDocumentFilterData(null, true, { withFacets: true });

  const fmtCount = (m: Map<string, number>, key: string) => ` (${m.get(key) ?? 0})`;
  // M9: only a tenant admin is ever sent an archived document (non-admins are
  // filtered by the visibility predicate), so only they get the control.
  const { user, userType } = useAuth();
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  const hasActive = activeChips.length > 0 || filters.search !== "";

  return (
    <div className="rounded-md border bg-card">
      {hasActive && (
        <div className="flex items-center justify-between px-3 py-2 border-b">
          <span className="text-xs text-muted-foreground">
            {activeChips.length > 0
              ? `${activeChips.length} filter${activeChips.length === 1 ? "" : "s"} active`
              : "Search active"}
          </span>
          <button
            type="button"
            onClick={clearAll}
            className="text-xs font-medium text-primary hover:underline underline-offset-2"
            data-testid="button-clear-all-filters"
          >
            Clear all
          </button>
        </div>
      )}
      <FilterSection title="Workflow" defaultOpen={false}>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Stage</Label>
          <SearchableFilterSelect
            value={filters.stage}
            placeholder="Stage"
            onClearLabel="All stages"
            onChange={(v) => setFilter("stage", v)}
            options={allStages.map((s) => ({ value: String(s.id), label: `${s.name}${fmtCount(facetCounts.stage, String(s.id))}` }))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Created by</Label>
          <SearchableFilterSelect
            value={filters.owner}
            placeholder="Created by"
            onClearLabel="Anyone"
            onChange={(v) => setFilter("owner", v)}
            options={userOptions.map((u) => ({ value: String(u.id), label: `${u.name ?? u.id ?? "Unknown"}${fmtCount(facetCounts.owner, String(u.id))}` }))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">SLA</Label>
          <SearchableFilterSelect
            value={filters.sla}
            placeholder="SLA"
            onClearLabel="All SLA statuses"
            onChange={(v) => setFilter("sla", v)}
            options={[
              { value: "breached", label: `SLA breached${fmtCount(facetCounts.sla, "breached")}` },
              { value: "ok", label: `Within SLA${fmtCount(facetCounts.sla, "ok")}` },
            ]}
          />
        </div>
      </FilterSection>

      <FilterSection title="Product & Content" defaultOpen={false}>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Division</Label>
          <SearchableFilterSelect
            value={filters.division}
            placeholder="Division"
            onClearLabel="All divisions"
            onChange={(v) => setFilter("division", v)}
            options={divisionOptions.map((o) => ({ value: o.value, label: `${o.label}${fmtCount(facetCounts.division, o.value)}` }))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Content Type</Label>
          <SearchableFilterSelect
            value={filters.contentType}
            placeholder="Content Type"
            onClearLabel="All content types"
            onChange={(v) => setFilter("contentType", v)}
            options={[
              { value: "promotional", label: `Promotional${fmtCount(facetCounts.contentType, "promotional")}` },
              { value: "non_promotional", label: `Non-Promotional${fmtCount(facetCounts.contentType, "non_promotional")}` },
            ]}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Document Type</Label>
          <SearchableFilterSelect
            value={filters.docType}
            placeholder="Document Type"
            onClearLabel="All document types"
            onChange={(v) => setFilter("docType", v)}
            options={documentTypeGroups.flatMap((g) => g.options.map((o) => ({ value: o.value, label: `${o.label}${fmtCount(facetCounts.docType, o.value)}` })))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Method of Delivery</Label>
          <SearchableFilterSelect
            value={filters.method}
            placeholder="Method of Delivery"
            onClearLabel="All methods"
            onChange={(v) => setFilter("method", v)}
            options={methodOptions.map((o) => ({ value: o.value, label: `${o.label}${fmtCount(facetCounts.method, o.value)}` }))}
          />
        </div>
      </FilterSection>

      <FilterSection title="Metadata" defaultOpen={false}>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Indication</Label>
          <SearchableFilterSelect
            value={filters.ind}
            placeholder="Indication"
            onClearLabel="All indications"
            onChange={(v) => setFilter("ind", v)}
            options={metaOptions.indication.map((o) => ({ value: o.value, label: `${o.label}${fmtCount(facetCounts.ind, o.value)}` }))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Audience</Label>
          <SearchableFilterSelect
            value={filters.aud}
            placeholder="Audience"
            onClearLabel="All audiences"
            onChange={(v) => setFilter("aud", v)}
            options={metaOptions.audience.map((o) => ({ value: o.value, label: `${o.label}${fmtCount(facetCounts.aud, o.value)}` }))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Language</Label>
          <SearchableFilterSelect
            value={filters.lang}
            placeholder="Language"
            onClearLabel="All languages"
            onChange={(v) => setFilter("lang", v)}
            options={metaOptions.language.map((o) => ({ value: o.value, label: `${o.label}${fmtCount(facetCounts.lang, o.value)}` }))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Country</Label>
          <SearchableFilterSelect
            value={filters.country}
            placeholder="Country"
            onClearLabel="All countries"
            onChange={(v) => setFilter("country", v)}
            options={metaOptions.country.map((o) => ({ value: o.value, label: `${o.label}${fmtCount(facetCounts.country, o.value)}` }))}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">SKU</Label>
          <SearchableFilterSelect
            value={filters.sku}
            placeholder="SKU"
            onClearLabel="All SKUs"
            onChange={(v) => setFilter("sku", v)}
            options={skuOptions.map((o) => ({ value: o.value, label: `${o.value} - ${o.label}${fmtCount(facetCounts.sku, o.value)}` }))}
          />
        </div>
        {productsOn && (productOptions.length > 0 || filters.product !== "all") && (
          <div className="space-y-1">
            <Label className="text-xs font-normal text-muted-foreground">Product</Label>
            <SearchableFilterSelect
              value={filters.product}
              placeholder="Product"
              onClearLabel="All products"
              onChange={(v) => setFilter("product", v)}
              options={productOptions.map((o) => ({ value: o.value, label: `${o.value}${fmtCount(facetCounts.product, o.value)}` }))}
            />
          </div>
        )}
      </FilterSection>

      <FilterSection title="Status" defaultOpen={false}>
        <div className="space-y-1">
          <Label className="text-xs font-normal text-muted-foreground">Expiry</Label>
          <SearchableFilterSelect
            value={filters.expiry}
            placeholder="Expiry"
            onClearLabel="All expiry statuses"
            onChange={(v) => setFilter("expiry", v)}
            options={[
              { value: "active", label: `Active (>30d remaining)${fmtCount(facetCounts.expiry, "active")}` },
              { value: "expiring_soon", label: `Expiring soon (<30d)${fmtCount(facetCounts.expiry, "expiring_soon")}` },
              { value: "expired", label: `Expired${fmtCount(facetCounts.expiry, "expired")}` },
              { value: "none", label: `No expiry set${fmtCount(facetCounts.expiry, "none")}` },
            ]}
          />
        </div>
        {isTenantAdmin && (
          <div className="space-y-1" data-testid="filter-archived">
            <Label className="text-xs font-normal text-muted-foreground">Archived</Label>
            <SearchableFilterSelect
              value={filters.archived}
              placeholder="Archived"
              onClearLabel="Default (hidden; shown inside a binder)"
              onChange={(v) => setFilter("archived", v)}
              options={Object.entries(ARCHIVED_LABELS).map(([value, label]) => ({ value, label }))}
            />
          </div>
        )}
      </FilterSection>
    </div>
  );
}
