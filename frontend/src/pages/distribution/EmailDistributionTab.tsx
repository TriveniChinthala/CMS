import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FileText,
  Info,
  LayoutTemplate,
  Link2,
  Loader2,
  Mail,
  MessageSquare,
  Package,
  Paperclip,
  Pencil,
  Plus,
  Puzzle,
  Send,
  ShieldCheck,
  Tag,
  Trash2,
  Wrench,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { useProductsEnabled } from "@/hooks/use-products-enabled";
import { FacetFilter, NONE_VALUE, type FacetOption } from "@/components/facet-filter";
import { PaginationBar } from "@/components/PaginationBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  CrmEmailTab,
  EmailPreviewFrame,
  getStatusBadge,
  type CrmEmailTemplateLifecycleRow,
  type CrmTemplateStatus,
  type ListResponse,
} from "@/pages/admin/crm-email-templates";
import { NewTemplateDialog, type LibraryTemplate } from "./NewTemplateDialog";
import { RESUME_PARAM } from "@/lib/newEmailWizard";
import { LinkChecker } from "@/pages/admin/crm-email/link-checker";
import {
  RequiredContentRulesSection,
  SenderSettingsSection,
  TestAddressSettingsSection,
  useRequiredContentList,
} from "@/pages/admin/crm-email/required-content";
import { ReviewStageBadge } from "@/pages/admin/crm-email/review-document";
import {
  DetailBody, DetailHeader, EmptyState, Facts, LIST_SCROLL_CLASS, ListRow, MasterDetail, Notice, Section,
  StatusPill, WorkspaceToolbar, type MobilePane, type StatusTab, type Tone,
} from "./shared";

type EmailStatusFilter = "all" | "draft" | CrmTemplateStatus;

const LIST_PAGE_SIZES = [10, 25, 50];

type EmailListItem =
  | {
      kind: "draft";
      key: string;
      sortAt: number;
      draft: LibraryTemplate;
    }
  | {
      kind: "lifecycle";
      key: string;
      sortAt: number;
      row: CrmEmailTemplateLifecycleRow;
    };

function toneForStatus(status: CrmTemplateStatus | "draft"): Tone {
  switch (status) {
    case "draft": return "indigo";
    case "in_mlr_review":
    case "pending_approval": return "violet";
    case "returned_to_creator": return "orange";
    case "rejected":
    case "publish_failed": return "danger";
    case "approved": return "success";
    case "published": return "info";
    default: return "neutral";
  }
}

function toTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const s = iso.trim();
  if (!s) return 0;
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const withTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(normalized) ? normalized : `${normalized}Z`;
  const n = Date.parse(withTz);
  return Number.isNaN(n) ? 0 : n;
}

export interface EmailDistributionTabProps {
  isTenantAdmin: boolean;
  reviewerOnly: boolean;
  searchParams: URLSearchParams;
  patchParams: (changes: Record<string, string[] | string | null>) => void;
  toolsOpen: boolean;
  onToolsOpenChange: (open: boolean) => void;
  createOpen: boolean;
  onCreateOpenChange: (open: boolean) => void;
  onGoToClm?: () => void;
  onCountChange?: (count: number) => void;
  /**
   * Which part of the email's life this list shows. "design" (Content Creation → Templates):
   * drafts and emails still in MLR. "publish" (CRM Publishing): approved emails onward.
   * Omitted: everything.
   */
  stage?: "design" | "publish";
}

const DESIGN_STATUSES = new Set<string>(["pending_approval", "in_mlr_review", "returned_to_creator", "rejected"]);
const inStage = (stage: "design" | "publish" | undefined, status: string) =>
  stage == null ? true : stage === "design" ? DESIGN_STATUSES.has(status) : !DESIGN_STATUSES.has(status);

export function EmailDistributionTab({
  isTenantAdmin,
  reviewerOnly,
  searchParams,
  patchParams,
  toolsOpen,
  onToolsOpenChange,
  createOpen,
  onCreateOpenChange,
  onGoToClm,
  onCountChange,
  stage,
}: EmailDistributionTabProps) {
  const showsDrafts = isTenantAdmin && stage !== "publish";
  const [resumeNewEmail, setResumeNewEmail] = useState(false);
  // Back from designing a layout for a new email (lib/newEmailWizard.ts): reopen the New template dialog.
  useEffect(() => {
    if (searchParams.get(RESUME_PARAM) !== "1") return;
    patchParams({ [RESUME_PARAM]: null });
    setResumeNewEmail(true);
    onCreateOpenChange(true);
  }, [searchParams]); // eslint-disable-line react-hooks/exhaustive-deps
  const productsOn = useProductsEnabled();
  const qc = useQueryClient();
  const { toast } = useToast();

  const rawStatus = (searchParams.get("status") ?? "all") as EmailStatusFilter;
  const statusFilter: EmailStatusFilter =
    rawStatus === "all" ? "all"
      : rawStatus === "draft" ? (showsDrafts ? "draft" : "all")
        : inStage(stage, rawStatus) ? rawStatus : "all";
  const setStatusFilter = (next: EmailStatusFilter) =>
    patchParams({ status: next === "all" ? null : next });

  const brandKey = searchParams.getAll("brand").join("\0");
  const productKey = searchParams.getAll("product").join("\0");
  const typeKey = searchParams.getAll("type").join("\0");
  const brandSel = useMemo(() => (brandKey ? brandKey.split("\0") : []), [brandKey]);
  const productSel = useMemo(() => (productKey ? productKey.split("\0") : []), [productKey]);
  const typeSel = useMemo(() => (typeKey ? typeKey.split("\0") : []), [typeKey]);

  const [searchQuery, setSearchQuery] = useState(searchParams.get("q") ?? "");
  useEffect(() => {
    const t = setTimeout(() => patchParams({ q: searchQuery.trim() || null }), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery]);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(LIST_PAGE_SIZES[0]);
  const [mobilePane, setMobilePane] = useState<MobilePane>("list");
  const [toDeleteDraft, setToDeleteDraft] = useState<LibraryTemplate | null>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const syncedKeyRef = useRef<string | null>(null);
  const pendingPageSizeRef = useRef<number | null>(null);

  const selectedDraftParam = searchParams.get("draft") || null;

  useEffect(() => {
    setPage(1);
  }, [statusFilter, searchQuery, pageSize, brandKey, productKey, typeKey]);

  // Lifecycle submissions (shared between Tenant Admins and CRM Email Publishers).
  // Fetches all server pages so client pagination & sorting see the complete filtered set
  // without dropping items beyond page 1 (50 rows).
  const apiStatus = statusFilter === "draft" ? "all" : statusFilter;
  const listQuery = useQuery({
    queryKey: ["/api/admin/crm-email-templates", apiStatus, false, brandSel, productSel, typeSel],
    queryFn: async () => {
      const buildQs = (targetPage: number) => {
        const qs = new URLSearchParams({ status: apiStatus, page: String(targetPage) });
        brandSel.forEach((v) => qs.append("brand", v));
        productSel.forEach((v) => qs.append("product", v));
        typeSel.forEach((v) => qs.append("type", v));
        return qs.toString();
      };
      const first = await apiFetch<ListResponse>(`/api/admin/crm-email-templates?${buildQs(1)}`);
      const limit = first.limit ?? Math.max(1, first.rows.length);
      if (first.rows.length === 0 || first.rows.length >= first.total || limit <= 0) {
        return first;
      }
      const totalPagesToFetch = Math.min(20, Math.ceil(first.total / limit));
      const rest = await Promise.all(
        Array.from({ length: totalPagesToFetch - 1 }, (_, i) =>
          apiFetch<ListResponse>(`/api/admin/crm-email-templates?${buildQs(i + 2)}`),
        ),
      );
      const seen = new Set<number>();
      const allRows: CrmEmailTemplateLifecycleRow[] = [];
      for (const pageRes of [first, ...rest]) {
        for (const r of pageRes.rows) {
          if (!seen.has(r.id)) {
            seen.add(r.id);
            allRows.push(r);
          }
        }
      }
      return { ...first, rows: allRows };
    },
    placeholderData: (prev) => prev,
  });

  // Unsubmitted drafts from /library (Tenant Admins only — publishers do not author)
  const libraryQuery = useQuery({
    queryKey: ["/api/admin/crm-email-templates/library"],
    queryFn: () => apiFetch<{ templates: LibraryTemplate[] }>("/api/admin/crm-email-templates/library"),
    enabled: isTenantAdmin,
    placeholderData: (prev) => prev,
  });

  const deleteDraftMut = useMutation({
    mutationFn: (key: string) =>
      apiFetch(`/api/admin/crm-email-templates/templates/${encodeURIComponent(key)}`, {
        method: "DELETE",
      }),
    onSuccess: (_data, key) => {
      setToDeleteDraft(null);
      if (selectedDraftParam === key) {
        patchParams({ draft: null });
      }
      void qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates/library"] });
      toast({ title: "Draft deleted" });
    },
    onError: (e: Error) =>
      toast({ title: "Could not delete draft", description: e.message, variant: "destructive" }),
  });

  const unsubmittedDrafts = useMemo(
    () => (showsDrafts ? (libraryQuery.data?.templates ?? []).filter((t) => t.lifecycle === null) : []),
    [showsDrafts, libraryQuery.data],
  );

  // Merge draft brands into brand facet options so a brand with only drafts is still filterable
  const facets = listQuery.data?.facets;
  const brandOptions = useMemo(() => {
    const map = new Map<string, FacetOption>();
    for (const o of facets?.brand ?? []) map.set(o.value, { ...o });
    for (const d of unsubmittedDrafts) {
      const val = d.brand?.trim() ? d.brand : NONE_VALUE;
      const lbl = d.brand?.trim() ? d.brand : "No brand";
      const cur = map.get(val);
      if (cur) cur.count += 1;
      else map.set(val, { value: val, label: lbl, count: 1 });
    }
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [facets?.brand, unsubmittedDrafts]);
  const productOptions = facets?.product ?? [];
  const typeOptions = facets?.type ?? [];

  const filteredDrafts = useMemo(() => {
    if (!isTenantAdmin) return [];
    const q = searchQuery.trim().toLowerCase();
    return unsubmittedDrafts.filter((d) => {
      if (brandSel.length > 0) {
        const bVal = d.brand?.trim() || NONE_VALUE;
        if (!brandSel.includes(bVal)) return false;
      }
      if (productSel.length > 0 && !productSel.includes(NONE_VALUE)) return false;
      if (typeSel.length > 0) return false;
      if (!q) return true;
      return (
        d.label.toLowerCase().includes(q) ||
        d.eventType.toLowerCase().includes(q) ||
        d.subject.toLowerCase().includes(q) ||
        (d.brand && d.brand.toLowerCase().includes(q)) ||
        (d.sourceDocument &&
          (d.sourceDocument.documentNumber.toLowerCase().includes(q) ||
            d.sourceDocument.title.toLowerCase().includes(q)))
      );
    });
  }, [isTenantAdmin, unsubmittedDrafts, brandSel, productSel, typeSel, searchQuery]);

  const allRows = listQuery.data?.rows ?? [];
  const rows = allRows.filter((r) => inStage(stage, r.crm_status));
  // ?documentId= (from a review document's "Publish to CRM"): the latest submission that document holds.
  const documentIdParam = Number(searchParams.get("documentId")) || null;
  const lifecycleForDocument = documentIdParam
    ? allRows.filter((r) => r.document_id === documentIdParam).reduce<number | null>((best, r) => (best == null || r.id > best ? r.id : best), null)
    : null;
  const selectedLifecycleParam = Number(searchParams.get("lifecycleId")) || lifecycleForDocument;
  const filteredRows = useMemo(() => {
    if (statusFilter === "draft") return [];
    if (!searchQuery.trim()) return rows;
    const q = searchQuery.trim().toLowerCase();
    return rows.filter(
      (r) =>
        r.email_template_key.toLowerCase().includes(q) ||
        (r.template_name && r.template_name.toLowerCase().includes(q)) ||
        (r.cms_document_id && r.cms_document_id.toLowerCase().includes(q)) ||
        (r.brand && r.brand.toLowerCase().includes(q)) ||
        (r.product_sku_code && r.product_sku_code.toLowerCase().includes(q)) ||
        (r.product_name && r.product_name.toLowerCase().includes(q)) ||
        (r.product_code && r.product_code.toLowerCase().includes(q)) ||
        (r.mlr_reference && r.mlr_reference.toLowerCase().includes(q)) ||
        r.subject_snapshot.toLowerCase().includes(q) ||
        (r.submittedByName && r.submittedByName.toLowerCase().includes(q)) ||
        (r.crm_template_id && r.crm_template_id.toLowerCase().includes(q)),
    );
  }, [rows, searchQuery, statusFilter]);

  const items: EmailListItem[] = useMemo(() => {
    const draftItems: EmailListItem[] =
      statusFilter === "all" || statusFilter === "draft"
        ? filteredDrafts.map((d) => ({
            kind: "draft",
            key: `draft:${d.eventType}`,
            sortAt: toTimestamp(d.updatedAt),
            draft: d,
          }))
        : [];
    const lifecycleItems: EmailListItem[] =
      statusFilter === "draft"
        ? []
        : filteredRows.map((r) => ({
            kind: "lifecycle",
            key: `lc:${r.id}`,
            sortAt: toTimestamp(r.submitted_at),
            row: r,
          }));
    return [...draftItems, ...lifecycleItems].sort((a, b) => {
      if (b.sortAt !== a.sortAt) return b.sortAt - a.sortAt;
      if (a.kind !== b.kind) return a.kind === "lifecycle" ? -1 : 1;
      if (a.kind === "lifecycle" && b.kind === "lifecycle") {
        return b.row.id - a.row.id;
      }
      return a.key.localeCompare(b.key);
    });
  }, [filteredDrafts, filteredRows, statusFilter]);

  const rawCounts = listQuery.data?.statusCounts;
  const counts = rawCounts
    ? Object.fromEntries(Object.entries(rawCounts).filter(([st]) => inStage(stage, st)))
    : undefined;
  const countOf = (st: string): number =>
    counts ? (counts[st] ?? 0) : rows.filter((r) => r.crm_status === st).length;
  const lifecycleTotal = counts
    ? Object.values(counts).reduce((a, b) => a + b, 0)
    : rows.length;
  const allTotal = lifecycleTotal + (showsDrafts ? filteredDrafts.length : 0);

  useEffect(() => {
    onCountChange?.(lifecycleTotal + unsubmittedDrafts.length);
  }, [lifecycleTotal, unsubmittedDrafts.length, onCountChange]);

  const statusTabs = useMemo(() => {
    const base: StatusTab<EmailStatusFilter>[] = [
      { value: "all", label: "All", count: allTotal, tone: "neutral" },
    ];
    if (showsDrafts) {
      base.push({
        value: "draft",
        label: "Drafts",
        count: filteredDrafts.length,
        tone: "indigo",
      });
    }
    base.push(
      ...([
        { value: "in_mlr_review", label: "In MLR review", count: countOf("in_mlr_review"), tone: "violet" },
        { value: "returned_to_creator", label: "Returned", count: countOf("returned_to_creator"), tone: "orange" },
        { value: "approved", label: "Approved", count: countOf("approved"), tone: "success" },
        { value: "published", label: "Published", count: countOf("published"), tone: "info" },
        { value: "withdrawn", label: "Withdrawn", count: countOf("withdrawn"), tone: "neutral" },
      ] as StatusTab<EmailStatusFilter>[]).filter((t) => inStage(stage, t.value)),
    );
    const extras: Array<{ value: CrmTemplateStatus; label: string; tone: Tone }> = [
      { value: "pending_approval", label: "Pending", tone: "warning" },
      { value: "publish_failed", label: "Publish failed", tone: "danger" },
      { value: "rejected", label: "Rejected", tone: "danger" },
      { value: "superseded", label: "Superseded", tone: "violet" },
      { value: "expired", label: "Expired", tone: "neutral" },
    ];
    for (const ex of extras) {
      if (!inStage(stage, ex.value)) continue;
      const n = countOf(ex.value);
      if (n > 0 || statusFilter === ex.value) {
        base.push({ value: ex.value, label: ex.label, count: n, tone: ex.tone });
      }
    }
    return base;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTotal, showsDrafts, filteredDrafts.length, rawCounts, rows, statusFilter, stage]);

  const activeFacetCount = brandSel.length + productSel.length + typeSel.length;
  const filtersActive = activeFacetCount > 0 || statusFilter !== "all" || searchQuery.trim() !== "";
  const clearAll = () => {
    setSearchQuery("");
    patchParams({ brand: null, product: null, type: null, status: null, q: null });
  };
  const labelOf = (options: FacetOption[], v: string) =>
    options.find((o) => o.value === v)?.label ?? v;
  const facetChips = [
    ...brandSel.map((v) => ({
      key: `b-${v}`,
      label: `Brand: ${labelOf(brandOptions, v)}`,
      onRemove: () => patchParams({ brand: brandSel.filter((x) => x !== v) }),
    })),
    ...productSel.map((v) => ({
      key: `p-${v}`,
      label: `Product: ${labelOf(productOptions, v)}`,
      onRemove: () => patchParams({ product: productSel.filter((x) => x !== v) }),
    })),
    ...typeSel.map((v) => ({
      key: `t-${v}`,
      label: `Type: ${labelOf(typeOptions, v)}`,
      onRemove: () => patchParams({ type: typeSel.filter((x) => x !== v) }),
    })),
  ];

  // Pagination & selection
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const pageSafe = Math.min(page, totalPages);
  const pagedItems = useMemo(
    () => items.slice((pageSafe - 1) * pageSize, pageSafe * pageSize),
    [items, pageSafe, pageSize],
  );

  const selectedItem = useMemo(() => {
    if (selectedDraftParam) {
      const d =
        pagedItems.find((it) => it.kind === "draft" && it.draft.eventType === selectedDraftParam) ??
        items.find((it) => it.kind === "draft" && it.draft.eventType === selectedDraftParam);
      if (d) return d;
    }
    if (selectedLifecycleParam) {
      const lc =
        pagedItems.find((it) => it.kind === "lifecycle" && it.row.id === selectedLifecycleParam) ??
        items.find((it) => it.kind === "lifecycle" && it.row.id === selectedLifecycleParam);
      if (lc) return lc;
    }
    return pagedItems[0] ?? items[0] ?? null;
  }, [items, pagedItems, selectedDraftParam, selectedLifecycleParam]);

  const selectItem = useCallback(
    (item: EmailListItem) => {
      syncedKeyRef.current = item.key;
      if (item.kind === "draft") {
        patchParams({ draft: item.draft.eventType, lifecycleId: null });
      } else {
        patchParams({ lifecycleId: String(item.row.id), draft: null });
      }
      setMobilePane("detail");
    },
    [patchParams],
  );

  // Sync page when navigating externally via URL (?lifecycleId=... or ?draft=...)
  const requestedUrlKey = selectedDraftParam
    ? `draft:${selectedDraftParam}`
    : selectedLifecycleParam
      ? `lc:${selectedLifecycleParam}`
      : null;
  useEffect(() => {
    if (!requestedUrlKey || items.length === 0) return;
    if (syncedKeyRef.current === requestedUrlKey) return;
    syncedKeyRef.current = requestedUrlKey;
    const idx = items.findIndex((it) => it.key === requestedUrlKey);
    if (idx < 0) return;
    const needPage = Math.floor(idx / pageSize) + 1;
    if (needPage !== pageSafe) {
      setPage(needPage);
    }
  }, [requestedUrlKey, items, pageSize, pageSafe]);

  // Keep URL aligned with auto-selected item on first load / filter change
  useEffect(() => {
    if (!selectedItem) return;
    if (selectedItem.kind === "draft" && selectedDraftParam !== selectedItem.draft.eventType) {
      syncedKeyRef.current = selectedItem.key;
      patchParams({ draft: selectedItem.draft.eventType, lifecycleId: null });
    } else if (selectedItem.kind === "lifecycle" && selectedLifecycleParam !== selectedItem.row.id) {
      syncedKeyRef.current = selectedItem.key;
      patchParams({ lifecycleId: String(selectedItem.row.id), draft: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedItem?.key]);

  // Live preview HTML for a selected unsubmitted draft
  const selectedDraftKey = selectedItem?.kind === "draft" ? selectedItem.draft.eventType : null;
  const draftPreviewQ = useQuery({
    queryKey: ["crm-draft-html-preview", selectedDraftKey],
    queryFn: async () => {
      const res = await fetch(
        `/api/admin/crm-email-templates/templates/${encodeURIComponent(selectedDraftKey!)}/draft-html`,
        { credentials: "include" },
      );
      if (!res.ok) {
        throw new Error(`Preview unavailable (HTTP ${res.status})`);
      }
      return res.text();
    },
    enabled: Boolean(selectedDraftKey),
    retry: false,
  });

  const handleRefreshAll = () => {
    void listQuery.refetch();
    if (isTenantAdmin) void libraryQuery.refetch();
    if (selectedItem?.kind === "lifecycle") {
      void qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates", selectedItem.row.id] });
    }
    if (selectedDraftKey) {
      void draftPreviewQ.refetch();
    }
  };

  const handlePageChange = (newPage: number) => {
    const activePageSize = pendingPageSizeRef.current ?? pageSize;
    pendingPageSizeRef.current = null;
    const activeTotalPages = Math.max(1, Math.ceil(totalItems / activePageSize));
    const safePage = Math.max(1, Math.min(newPage, activeTotalPages));
    setPage(safePage);
    const slice = items.slice((safePage - 1) * activePageSize, safePage * activePageSize);
    const stillVisible =
      selectedItem && slice.some((it) => it.key === selectedItem.key);
    if (!stillVisible && slice.length > 0) {
      const first = slice[0];
      syncedKeyRef.current = first.key;
      if (first.kind === "draft") {
        patchParams({ draft: first.draft.eventType, lifecycleId: null });
      } else {
        patchParams({ lifecycleId: String(first.row.id), draft: null });
      }
    }
    listScrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
  };

  const handlePageSizeChange = (newSize: number) => {
    const safeSize = LIST_PAGE_SIZES.includes(newSize) ? newSize : LIST_PAGE_SIZES[0];
    pendingPageSizeRef.current = safeSize;
    setPageSize(safeSize);
    setPage(1);
    const firstSlice = items.slice(0, safeSize);
    const stillVisible =
      selectedItem && firstSlice.some((it) => it.key === selectedItem.key);
    if (!stillVisible && firstSlice.length > 0) {
      const first = firstSlice[0];
      syncedKeyRef.current = first.key;
      if (first.kind === "draft") {
        patchParams({ draft: first.draft.eventType, lifecycleId: null });
      } else {
        patchParams({ lifecycleId: String(first.row.id), draft: null });
      }
    } else if (stillVisible && selectedItem) {
      syncedKeyRef.current = selectedItem.key;
    }
    listScrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
  };

  const isLoading = listQuery.isLoading || (isTenantAdmin && libraryQuery.isLoading);
  const isFetching = listQuery.isFetching || (isTenantAdmin && libraryQuery.isFetching);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 sm:gap-4" data-testid="email-distribution-tab">
      <WorkspaceToolbar<EmailStatusFilter>
        testId="email-distribution-toolbar"
        filtersTestId="email-facet-filters"
        tabsLabel="Email template status"
        tabs={statusTabs}
        activeTab={statusFilter}
        onTabChange={setStatusFilter}
        tabTestId={(v) => `filter-email-${v}`}
        search={{
          value: searchQuery,
          onChange: setSearchQuery,
          placeholder: "Search templates, subjects, MLR…",
          ariaLabel: "Search email templates",
          testId: "input-search-crm-templates",
        }}
        onRefresh={handleRefreshAll}
        refreshing={isFetching}
        refreshTestId="button-refresh-crm-templates"
        filters={
          <>
            <FacetFilter compact label="Brand" icon={<Tag className="h-3.5 w-3.5" />} options={brandOptions} selected={brandSel} onChange={(v) => patchParams({ brand: v })} testId="filter-email-brand" />
            {productsOn && (
              <FacetFilter compact label="Product" icon={<Package className="h-3.5 w-3.5" />} options={productOptions} selected={productSel} onChange={(v) => patchParams({ product: v })} testId="filter-email-product" />
            )}
            <FacetFilter compact label="Distribution type" icon={<Send className="h-3.5 w-3.5" />} options={typeOptions} selected={typeSel} onChange={(v) => patchParams({ type: v })} testId="filter-email-type" searchable={false} />
          </>
        }
        chips={facetChips}
        chipsTestId="email-active-chips"
        resultText={
          (isFetching && !isLoading
            ? "Updating…"
            : `${totalItems} template${totalItems === 1 ? "" : "s"}`)
          + (!isFetching && statusFilter !== "draft" && (listQuery.data?.total ?? 0) > allRows.length
            ? ` · from the latest ${allRows.length} of ${listQuery.data?.total}`
            : "")
        }
        resultTestId="email-result-count"
        canClear={filtersActive}
        onClear={clearAll}
        clearTestId="button-clear-email-filters"
      />

      <MasterDetail
        mobilePane={mobilePane}
        onMobilePane={setMobilePane}
        listLabel="Templates"
        hasSelection={Boolean(selectedItem)}
        listTestId="email-mobile-pane-list"
        detailTestId="email-mobile-pane-detail"
        list={
          <>
            <div ref={listScrollRef} className={LIST_SCROLL_CLASS}>
              {isLoading && (
                <div className="space-y-2 p-2">
                  {Array.from({ length: 5 }, (_, i) => (
                    <div key={`sk-${i}`} className="space-y-1.5 rounded-lg border p-3">
                      <Skeleton className="h-3 w-28" />
                      <Skeleton className="h-4 w-44" />
                      <Skeleton className="h-3 w-36" />
                    </div>
                  ))}
                </div>
              )}

              {!isLoading && items.length === 0 && (
                <EmptyState
                  testId="email-empty-state"
                  icon={<Mail className="h-5 w-5" />}
                  title="No email templates"
                  hint={
                    filtersActive
                      ? "No templates match the current filters or search."
                      : stage === "publish"
                        ? "Emails appear here once MLR approves them. Design them under Content Creation → Templates → Email."
                        : reviewerOnly
                        ? "Templates submitted for MLR review and publishing appear here."
                        : "Create an email from a published Standard Template Library layout and submit it for MLR review. Approved emails move to Publishing → Publish Content → CRM · Approved Email."
                  }
                  action={
                    filtersActive ? (
                      <Button type="button" size="sm" variant="outline" onClick={clearAll}>Clear filters</Button>
                    ) : isTenantAdmin && stage !== "publish" ? (
                      <Button type="button" size="sm" onClick={() => onCreateOpenChange(true)} className="gap-1.5">
                        <Plus className="h-3.5 w-3.5" /> Create template
                      </Button>
                    ) : undefined
                  }
                />
              )}

              <ul className="space-y-1">
                {pagedItems.map((item) => {
                  const isSelected = selectedItem?.key === item.key;
                  if (item.kind === "draft") {
                    const d = item.draft;
                    return (
                      <ListRow
                        key={item.key}
                        testId={`email-draft-row-${d.eventType}`}
                        selected={isSelected}
                        tone={toneForStatus("draft")}
                        eyebrow={d.eventType}
                        trailing={<StatusPill tone="indigo">Draft</StatusPill>}
                        title={d.label}
                        subtitle={[d.brand || "No brand", d.sourceDocument?.documentNumber].filter(Boolean).join(" · ")}
                        badges={
                          <>
                            {d.kind === "fragment" && (
                              <StatusPill icon={<Puzzle className="h-3 w-3" />}>Fragment</StatusPill>
                            )}
                            <span className="text-[11px] text-muted-foreground">Ready to design &amp; send for MLR</span>
                          </>
                        }
                        onClick={() => selectItem(item)}
                      />
                    );
                  }

                  const r = item.row;
                  const openComments = r.review?.openComments ?? 0;
                  return (
                    <ListRow
                      key={item.key}
                      testId={`email-row-${r.id}`}
                      titleTestId={`template-name-${r.id}`}
                      selected={isSelected}
                      tone={toneForStatus(r.crm_status)}
                      eyebrow={`${r.cms_document_id || r.email_template_key} · v${r.version}`}
                      trailing={getStatusBadge(r.crm_status)}
                      title={r.template_name || r.email_template_key}
                      subtitle={[r.brand || "No brand", productsOn ? r.product_code : null, r.subject_snapshot].filter(Boolean).join(" · ")}
                      badges={
                        (r.review || openComments > 0 || (r.crm_status === "published" && (r.emailsSent ?? 0) > 0)) && (
                          <>
                            {r.review && <ReviewStageBadge review={r.review} />}
                            {openComments > 0 && (
                              <StatusPill tone="warning" icon={<MessageSquare className="h-3 w-3" />}>
                                {openComments} open comment{openComments === 1 ? "" : "s"}
                              </StatusPill>
                            )}
                            {r.crm_status === "published" && (r.emailsSent ?? 0) > 0 && (
                              <span className="text-[11px] text-muted-foreground">{r.emailsSent} sent</span>
                            )}
                          </>
                        )
                      }
                      onClick={() => selectItem(item)}
                    />
                  );
                })}
              </ul>
            </div>

            <PaginationBar
              page={pageSafe}
              totalPages={totalPages}
              pageSize={pageSize}
              totalItems={totalItems}
              onPage={handlePageChange}
              onPageSize={handlePageSizeChange}
              pageSizeOptions={LIST_PAGE_SIZES}
              noun="template"
              testIdPrefix="email-distribution"
            />
          </>
        }
        detail={
          <>
            {!selectedItem && (
              <EmptyState
                icon={<Mail className="h-5 w-5" />}
                title="Select a template"
                hint="Pick an email template on the left to preview it, follow its MLR review or publish it to the CRM."
              />
            )}

            {selectedItem?.kind === "draft" && (
              <div data-testid="email-draft-detail">
                <DetailHeader
                  onBack={() => setMobilePane("list")}
                  eyebrow={`${selectedItem.draft.eventType} · Unsubmitted draft`}
                  title={selectedItem.draft.label}
                  badges={
                    <>
                      <StatusPill tone="indigo">Draft</StatusPill>
                      {selectedItem.draft.kind === "fragment" && (
                        <StatusPill icon={<Puzzle className="h-3 w-3" />}>Fragment</StatusPill>
                      )}
                      {selectedItem.draft.brand && (
                        <StatusPill icon={<Tag className="h-3 w-3" />}>{selectedItem.draft.brand}</StatusPill>
                      )}
                    </>
                  }
                  meta={`Edited ${new Date(selectedItem.draft.updatedAt).toLocaleDateString()}`}
                  actions={
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="gap-1.5 text-destructive hover:text-destructive"
                        onClick={() => setToDeleteDraft(selectedItem.draft)}
                        data-testid="button-delete-email-draft"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Delete
                      </Button>
                      <Button asChild size="sm" className="gap-1.5" data-testid="button-open-template-designer">
                        <Link to={`/app/admin/crm-email-templates/${encodeURIComponent(selectedItem.draft.eventType)}`}>
                          <Pencil className="h-3.5 w-3.5" /> Edit &amp; submit for MLR
                        </Link>
                      </Button>
                    </>
                  }
                />
                <DetailBody>
                  <Notice tone="info" icon={<Info className="h-4 w-4" />} title="Next step">
                    Open the designer to finalize the email content, attach approved documents, then choose{" "}
                    <strong>Submit for approval</strong> to route this template through MLR review.
                  </Notice>

                  <Section title="Template">
                    <Facts
                      columns={2}
                      items={[
                        { label: "Subject line", value: selectedItem.draft.subject, wide: true },
                        {
                          label: "Source document",
                          value: selectedItem.draft.sourceDocument ? (
                            <>
                              <Link to={`/app/documents/${selectedItem.draft.sourceDocument.id}`} className="font-mono text-primary hover:underline">
                                {selectedItem.draft.sourceDocument.documentNumber}
                              </Link>
                              <span className="text-muted-foreground"> · {selectedItem.draft.sourceDocument.title}</span>
                            </>
                          ) : null,
                        },
                        {
                          label: "Contents",
                          value: (
                            <span className="inline-flex items-center gap-4">
                              <span className="inline-flex items-center gap-1"><Paperclip className="h-3.5 w-3.5 text-muted-foreground" /> {selectedItem.draft.attachmentsCount} documents</span>
                              <span className="inline-flex items-center gap-1"><FileText className="h-3.5 w-3.5 text-muted-foreground" /> {selectedItem.draft.fieldsCount} rep fields</span>
                            </span>
                          ),
                        },
                      ]}
                    />
                  </Section>

                  <Section title="Draft email preview">
                    {draftPreviewQ.isLoading ? (
                      <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" /> Rendering draft preview…
                      </div>
                    ) : draftPreviewQ.isError ? (
                      <p className="text-xs text-muted-foreground">Preview unavailable until the design is saved in the template editor.</p>
                    ) : (
                      <EmailPreviewFrame html={draftPreviewQ.data ?? ""} compact />
                    )}
                  </Section>
                </DetailBody>
              </div>
            )}

            {selectedItem?.kind === "lifecycle" && (
              <CrmEmailTab
                detailPageId={selectedItem.row.id}
                reviewerOnly={reviewerOnly}
                embedded
                onBackMobile={() => setMobilePane("list")}
                onMutated={handleRefreshAll}
                openPublish={searchParams.get("publish") === "1"}
                onPublishOpened={() => patchParams({ publish: null })}
              />
            )}
          </>
        }
      />

      {/* Create template wizard (shared) */}
      {isTenantAdmin && (
        <NewTemplateDialog
          open={createOpen}
          onOpenChange={(o) => { if (!o) setResumeNewEmail(false); onCreateOpenChange(o); }}
          resume={resumeNewEmail}
          onGoToClm={onGoToClm}
        />
      )}

      {/* Email Tools & Compliance Rules Modal (keeps the main workspace minimal) */}
      {isTenantAdmin && (
        <EmailToolsDialog open={toolsOpen} onOpenChange={onToolsOpenChange} />
      )}

      {/* Delete Draft Confirm */}
      <ConfirmDialog
        open={!!toDeleteDraft}
        onOpenChange={(o) => !o && setToDeleteDraft(null)}
        title="Delete this draft?"
        description={`"${toDeleteDraft?.label ?? ""}" was never submitted, so it is removed completely.`}
        confirmLabel="Delete"
        onConfirm={() => toDeleteDraft && deleteDraftMut.mutate(toDeleteDraft.eventType)}
      />
    </div>
  );
}

type EmailToolTab = "required" | "sender" | "links";

function EmailToolsDialog({
  open,
  onOpenChange,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const [toolTab, setToolTab] = useState<EmailToolTab>("required");
  const requiredList = useRequiredContentList(open);
  const rulesCount = requiredList.data?.items?.length ?? 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[calc(100vw-1.5rem)] sm:max-w-4xl h-[min(640px,86dvh)] max-h-[86dvh] flex flex-col gap-0 p-0 overflow-hidden"
        data-testid="dialog-email-tools"
      >
        <div className="shrink-0 border-b bg-muted/20 px-6 pt-5 pb-4 pr-12 space-y-3">
          <DialogHeader className="space-y-1">
            <DialogTitle className="flex items-center gap-2.5 text-base">
              <span className="h-7 w-7 rounded-md bg-indigo-50 text-indigo-600 dark:bg-indigo-950/50 flex items-center justify-center shrink-0">
                <Wrench className="h-4 w-4" />
              </span>
              Email Tools &amp; Compliance
            </DialogTitle>
            <DialogDescription className="text-xs">
              Configure required compliance wording, sender identity &amp; test allowlist, link diagnostics, or jump to email layout design.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background px-3.5 py-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <LayoutTemplate className="h-4 w-4 text-indigo-600 shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground">Standard Template Library</div>
                <p className="text-[11px] text-muted-foreground truncate">
                  Published layouts appear automatically when creating a new CRM email template.
                </p>
              </div>
            </div>
            <Button asChild variant="outline" size="sm" className="h-8 text-xs shrink-0">
              <Link to="/app/admin/template-manager" onClick={() => onOpenChange(false)}>
                Open Layout Library
              </Link>
            </Button>
          </div>
        </div>

        <Tabs
          value={toolTab}
          onValueChange={(v) => setToolTab(v as EmailToolTab)}
          className="flex-1 min-h-0 flex flex-col"
        >
          <div className="shrink-0 border-b bg-background px-6 py-2.5">
            <TabsList className="grid w-full grid-cols-3 sm:w-auto sm:inline-grid h-9">
              <TabsTrigger value="required" data-testid="tab-email-tool-required" className="gap-1.5 text-xs px-3">
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>Required Content</span>
                {rulesCount > 0 && (
                  <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-semibold">
                    {rulesCount}
                  </Badge>
                )}
              </TabsTrigger>
              <TabsTrigger value="sender" data-testid="tab-email-tool-sender" className="gap-1.5 text-xs px-3">
                <Mail className="h-3.5 w-3.5" />
                <span>Sender &amp; Test List</span>
              </TabsTrigger>
              <TabsTrigger value="links" data-testid="tab-email-tool-links" className="gap-1.5 text-xs px-3">
                <Link2 className="h-3.5 w-3.5" />
                <span>Link Checker</span>
              </TabsTrigger>
            </TabsList>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4">
            <TabsContent value="required" className="mt-0" data-testid="crm-required-content">
              <RequiredContentRulesSection active={open && toolTab === "required"} />
            </TabsContent>
            <TabsContent value="sender" className="mt-0">
              <div className="grid gap-4 md:grid-cols-2">
                <SenderSettingsSection />
                <TestAddressSettingsSection />
              </div>
            </TabsContent>
            <TabsContent value="links" className="mt-0">
              <LinkChecker variant="panel" />
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
