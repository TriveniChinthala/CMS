import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertTriangle, CheckCircle2, Circle, Cloud, Copy, ExternalLink, FileText, History, Info,
  Loader2, Package, Send, Tag, XCircle,
} from "lucide-react";
import { FacetFilter, NONE_VALUE, type FacetOption } from "@/components/facet-filter";
import { PaginationBar } from "@/components/PaginationBar";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import { useProductsEnabled } from "@/hooks/use-products-enabled";
import { DistributeDialog } from "./DistributeDialog";
import {
  DIST_STATUS_META, type DistDetail, type DistFilter, type DistListItem, type DistStatus,
} from "./clm-types";
import {
  DetailBody, DetailHeader, EmptyState, Facts, LIST_SCROLL_CLASS, ListRow, MasterDetail, Notice,
  Section, StatusPill, WorkspaceToolbar, fmtBytes, fmtDate, type MobilePane, type StatusTab, type Tone,
} from "./shared";

const LIST_PAGE_SIZES = [10, 25, 50, 100];
const HISTORY_PAGE_SIZE = 5;

const STATUS_TONE: Record<DistStatus, Tone> = { not_sent: "warning", sent: "success", failed: "danger" };
const FILTERS: DistFilter[] = ["all", "not_sent", "sent", "failed"];

function distTypeOf(d: { is_training?: boolean | number }): "training" | "promotional" {
  return d.is_training ? "training" : "promotional";
}

function buildOptions(
  items: DistListItem[],
  pick: (d: DistListItem) => { value: string; label: string } | null,
): FacetOption[] {
  const map = new Map<string, FacetOption>();
  for (const d of items) {
    const p = pick(d);
    if (!p) continue;
    const cur = map.get(p.value);
    if (cur) cur.count += 1;
    else map.set(p.value, { ...p, count: 1 });
  }
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
}

function DistStatusPill({ status }: Readonly<{ status: DistStatus }>) {
  const m = DIST_STATUS_META[status];
  return <StatusPill tone={m.tone}>{m.label}</StatusPill>;
}

function TypePill({ training, trainingType, testId }: Readonly<{ training: boolean; trainingType?: string | null; testId: string }>) {
  return training
    ? <StatusPill tone="info" data-testid={testId}>Training · {trainingType || "General"}</StatusPill>
    : <StatusPill tone="violet" data-testid={testId}>Promotional</StatusPill>;
}

/** Approved → Ready → In CRM, so the state of the document reads at a glance. */
function PublishingSteps({ detail }: Readonly<{ detail: DistDetail }>) {
  const blocked = detail.send_blockers.length > 0;
  const status = detail.distribution_status;
  const steps: { label: string; note: string; state: "done" | "current" | "blocked" | "failed" | "todo" }[] = [
    { label: "Approved", note: fmtDate(detail.document.approved_at), state: "done" },
    {
      label: "Ready to send",
      note: blocked ? "Needs attention" : "All checks passed",
      state: status === "sent" ? "done" : blocked ? "blocked" : "done",
    },
    {
      label: "In the CRM",
      note: status === "sent" ? fmtDate(detail.last_sent_at) : status === "failed" ? "Last attempt failed" : "Not sent yet",
      state: status === "sent" ? "done" : status === "failed" ? "failed" : blocked ? "todo" : "current",
    },
  ];
  return (
    <ol className="grid grid-cols-1 gap-3 sm:grid-cols-3" data-testid="publishing-steps">
      {steps.map((s, i) => {
        const Icon = s.state === "done" ? CheckCircle2 : s.state === "failed" ? XCircle : s.state === "blocked" ? AlertTriangle : Circle;
        const color = {
          done: "text-emerald-600", failed: "text-rose-600", blocked: "text-amber-600", current: "text-primary", todo: "text-muted-foreground/50",
        }[s.state];
        return (
          <li key={s.label} className="flex items-start gap-2.5">
            <Icon className={cn("mt-0.5 h-5 w-5 shrink-0", color)} aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground">{i + 1}. {s.label}</p>
              <p className="text-xs text-muted-foreground">{s.note}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

interface ClmDistributionTabProps {
  isTenantAdmin: boolean;
  salesforceConnected: boolean;
  salesforceStatusKnown: boolean;
  canAccessEmail: boolean;
  searchParams: URLSearchParams;
  patchParams: (changes: Record<string, string[] | string | null>) => void;
  onCountChange?: (count: number) => void;
}

export function ClmDistributionTab({
  isTenantAdmin, salesforceConnected, salesforceStatusKnown, canAccessEmail, searchParams, patchParams, onCountChange,
}: Readonly<ClmDistributionTabProps>) {
  // The product of a document exists only while the tenant's product master is on (platform admin).
  const productsOn = useProductsEnabled();
  const selectedId = Number(searchParams.get("documentId")) || null;
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [status, setStatus] = useState<DistFilter>("all");
  const [brandSel, setBrandSel] = useState<string[]>([]);
  const [productSel, setProductSel] = useState<string[]>([]);
  const [typeSel, setTypeSel] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(LIST_PAGE_SIZES[0]);
  const [mobilePane, setMobilePane] = useState<MobilePane>("list");
  const [preview, setPreview] = useState<{ url: string } | null>(null);
  const [historyPage, setHistoryPage] = useState(1);
  const [sendOpen, setSendOpen] = useState(false);

  const listScrollRef = useRef<HTMLDivElement>(null);
  const syncedDocIdRef = useRef<number | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    setPage(1);
  }, [debouncedQ, status, pageSize, brandSel, productSel, typeSel]);

  const listQ = useQuery({
    queryKey: ["distribution", "documents", { q: debouncedQ }],
    queryFn: () => {
      const params = new URLSearchParams();
      if (debouncedQ) params.set("q", debouncedQ);
      const qs = params.toString();
      return apiFetch<{ documents: DistListItem[]; crm: DistDetail["crm"] }>(
        qs ? `/api/distribution/documents?${qs}` : "/api/distribution/documents",
      );
    },
    enabled: isTenantAdmin && salesforceConnected,
  });

  const allDocs = useMemo(() => listQ.data?.documents ?? [], [listQ.data]);

  useEffect(() => {
    onCountChange?.(allDocs.length);
  }, [allDocs.length, onCountChange]);

  const brandOf = (d: DistListItem) => d.brand_name || NONE_VALUE;
  const productOf = (d: DistListItem) => d.product_name || NONE_VALUE;

  // Facet options are built from the full list so choices never disappear.
  const brandOptions = useMemo(
    () => buildOptions(allDocs, (d) => ({ value: brandOf(d), label: d.brand_name || "No brand" })),
    [allDocs],
  );
  const productOptions = useMemo(
    () => buildOptions(allDocs, (d) => ({ value: productOf(d), label: d.product_name || "No product" })),
    [allDocs],
  );
  const typeOptions = useMemo(
    () => buildOptions(allDocs, (d) => {
      const t = distTypeOf(d);
      return { value: t, label: t === "training" ? "Training" : "Promotional" };
    }),
    [allDocs],
  );

  const facetDocs = useMemo(
    () => allDocs.filter((d) =>
      (brandSel.length === 0 || brandSel.includes(brandOf(d)))
      && (productSel.length === 0 || productSel.includes(productOf(d)))
      && (typeSel.length === 0 || typeSel.includes(distTypeOf(d)))),
    [allDocs, brandSel, productSel, typeSel],
  );

  const statusCounts = useMemo(() => ({
    all: facetDocs.length,
    not_sent: facetDocs.filter((d) => d.distribution_status === "not_sent").length,
    sent: facetDocs.filter((d) => d.distribution_status === "sent").length,
    failed: facetDocs.filter((d) => d.distribution_status === "failed").length,
  }), [facetDocs]);

  const docs = useMemo(
    () => (status === "all" ? facetDocs : facetDocs.filter((d) => d.distribution_status === status)),
    [facetDocs, status],
  );

  const tabs: StatusTab<DistFilter>[] = FILTERS.map((f) => ({
    value: f,
    label: f === "all" ? "All" : DIST_STATUS_META[f].label,
    count: statusCounts[f],
    tone: f === "all" ? undefined : STATUS_TONE[f],
  }));

  const activeFacetCount = brandSel.length + productSel.length + typeSel.length;
  const clearFacets = () => {
    setBrandSel([]);
    setProductSel([]);
    setTypeSel([]);
  };
  const chipsFor = (label: string, sel: string[], options: FacetOption[], remove: (v: string) => void) =>
    sel.map((v) => ({
      key: `${label}-${v}`,
      label: `${label}: ${options.find((o) => o.value === v)?.label ?? v}`,
      onRemove: () => remove(v),
    }));
  const facetChips = [
    ...chipsFor("Brand", brandSel, brandOptions, (v) => setBrandSel((s) => s.filter((x) => x !== v))),
    ...chipsFor("Product", productSel, productOptions, (v) => setProductSel((s) => s.filter((x) => x !== v))),
    ...chipsFor("Type", typeSel, typeOptions, (v) => setTypeSel((s) => s.filter((x) => x !== v))),
  ];

  const totalItems = docs.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const pageSafe = Math.min(page, totalPages);
  const pagedDocs = useMemo(
    () => docs.slice((pageSafe - 1) * pageSize, pageSafe * pageSize),
    [docs, pageSafe, pageSize],
  );

  const selected = useMemo(() => {
    if (selectedId) {
      const hit = pagedDocs.find((d) => d.id === selectedId) ?? docs.find((d) => d.id === selectedId);
      if (hit) return hit;
    }
    return pagedDocs[0] ?? docs[0] ?? null;
  }, [docs, pagedDocs, selectedId]);

  const select = (id: number) => {
    syncedDocIdRef.current = id;
    patchParams({ documentId: String(id) });
  };

  useEffect(() => {
    if (selected && selected.id !== selectedId) select(selected.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, selectedId]);

  // A deep link or back/forward navigation: show the page of the list that holds that document.
  useEffect(() => {
    if (!selectedId || docs.length === 0 || syncedDocIdRef.current === selectedId) return;
    syncedDocIdRef.current = selectedId;
    const idx = docs.findIndex((d) => d.id === selectedId);
    if (idx < 0) return;
    const needPage = Math.floor(idx / pageSize) + 1;
    if (needPage !== pageSafe) setPage(needPage);
  }, [selectedId, docs, pageSize, pageSafe]);

  /** Move to a page / page size and keep a document of that page selected. */
  const goTo = (nextPage: number, nextSize: number) => {
    const slice = docs.slice((nextPage - 1) * nextSize, nextPage * nextSize);
    setPage(nextPage);
    if (slice.length > 0 && !(selectedId && slice.some((d) => d.id === selectedId))) select(slice[0].id);
    else if (selectedId) syncedDocIdRef.current = selectedId;
    listScrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
  };
  const handlePageChange = (p: number) => goTo(Math.max(1, Math.min(p, totalPages)), pageSize);
  const handlePageSizeChange = (n: number) => {
    const size = LIST_PAGE_SIZES.includes(n) ? n : LIST_PAGE_SIZES[0];
    setPageSize(size);
    goTo(1, size);
  };

  const detailQ = useQuery({
    queryKey: ["distribution", "document", selected?.id],
    queryFn: () => apiFetch<DistDetail>(`/api/distribution/documents/${selected!.id}`),
    enabled: isTenantAdmin && salesforceConnected && Boolean(selected?.id),
  });

  useEffect(() => {
    setPreview(null);
    setHistoryPage(1);
    setSendOpen(false);
  }, [selected?.id]);

  const previewMut = useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ url: string; kind?: string; expires_at: string | null }>(
        `/api/distribution/documents/${id}/preview-url`,
        { method: "POST", body: "{}" },
      ),
    onSuccess: (d) => setPreview({ url: d.url }),
    onError: (e: Error) =>
      toast({ title: "Could not create preview URL", description: e.message, variant: "destructive" }),
  });

  const detail = detailQ.data;
  const blockers = detail?.send_blockers ?? [];
  const previewDisabled = detail?.asset?.storage_provider !== "s3" || previewMut.isPending;

  const history = detail?.history ?? [];
  const historyTotalPages = Math.max(1, Math.ceil(history.length / HISTORY_PAGE_SIZE));
  const historyPageSafe = Math.min(historyPage, historyTotalPages);
  const pagedHistory = history.slice((historyPageSafe - 1) * HISTORY_PAGE_SIZE, historyPageSafe * HISTORY_PAGE_SIZE);

  if (!salesforceStatusKnown) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </p>
      </div>
    );
  }

  if (!salesforceConnected) {
    if (!canAccessEmail) return <Navigate to="/app/documents" replace />;
    return (
      <Card data-testid="clm-not-connected">
        <EmptyState
          icon={<Cloud className="h-5 w-5" />}
          title="CRM is not connected"
          hint="Connect your CRM to publish CLM documents here, or switch to Email Distribution."
        />
      </Card>
    );
  }

  const sendLabel = detail?.already_distributed ? "Send to CRM again" : "Send to CRM";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 sm:gap-4" data-testid="clm-distribution-tab">
      {detail && <DistributeDialog open={sendOpen} onOpenChange={setSendOpen} detail={detail} />}

      <WorkspaceToolbar<DistFilter>
        testId="distribution-toolbar"
        filtersTestId="distribution-facet-filters"
        tabsLabel="Distribution status"
        tabs={tabs}
        activeTab={status}
        onTabChange={setStatus}
        tabTestId={(v) => `filter-dist-${v}`}
        search={{ value: q, onChange: setQ, placeholder: "Search number or title…", ariaLabel: "Search documents", testId: "input-distribution-search" }}
        onRefresh={() => void listQ.refetch()}
        refreshing={listQ.isFetching}
        refreshTestId="button-refresh-distribution"
        filters={
          <>
            <FacetFilter compact label="Brand" icon={<Tag className="h-3.5 w-3.5" />} options={brandOptions} selected={brandSel} onChange={setBrandSel} testId="filter-dist-brand" />
            {productsOn && <FacetFilter compact label="Product" icon={<Package className="h-3.5 w-3.5" />} options={productOptions} selected={productSel} onChange={setProductSel} testId="filter-dist-product" />}
            <FacetFilter compact label="Distribution type" icon={<Send className="h-3.5 w-3.5" />} options={typeOptions} selected={typeSel} onChange={setTypeSel} testId="filter-dist-type" searchable={false} />
          </>
        }
        chips={facetChips}
        chipsTestId="distribution-active-chips"
        resultText={`${totalItems} of ${allDocs.length} document${allDocs.length === 1 ? "" : "s"}`}
        resultTestId="text-distribution-result-count"
        canClear={activeFacetCount > 0 || q !== ""}
        onClear={() => { clearFacets(); setQ(""); }}
        clearTestId="button-clear-dist-filters"
      />

      <MasterDetail
        mobilePane={mobilePane}
        onMobilePane={setMobilePane}
        listLabel="Documents"
        hasSelection={Boolean(selected)}
        listTestId="mobile-pane-list"
        detailTestId="mobile-pane-detail"
        list={
          <>
            <div ref={listScrollRef} className={LIST_SCROLL_CLASS}>
              {listQ.isLoading && (
                <p className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading approved documents…
                </p>
              )}
              {!listQ.isLoading && docs.length === 0 && (
                <EmptyState
                  icon={<FileText className="h-5 w-5" />}
                  title="No documents to show"
                  hint="Approved CLM documents appear here. Try another status, or clear the search and filters."
                  action={activeFacetCount > 0 ? (
                    <Button type="button" size="sm" variant="outline" onClick={clearFacets}>Clear filters</Button>
                  ) : undefined}
                />
              )}
              <ul className="space-y-1">
                {pagedDocs.map((d) => (
                  <ListRow
                    key={d.id}
                    testId={`dist-row-${d.id}`}
                    selected={selected?.id === d.id}
                    tone={STATUS_TONE[d.distribution_status]}
                    eyebrow={d.document_number}
                    trailing={<DistStatusPill status={d.distribution_status} />}
                    title={d.title}
                    subtitle={[d.document_type_label || d.content_type, d.brand_name, productsOn ? d.product_name : null].filter(Boolean).join(" · ")}
                    badges={<TypePill training={Boolean(d.is_training)} trainingType={d.training_type} testId={d.is_training ? `badge-doc-training-${d.id}` : `badge-doc-promotional-${d.id}`} />}
                    onClick={() => { select(d.id); setMobilePane("detail"); }}
                  />
                ))}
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
              noun="document"
              testIdPrefix="distribution"
            />
          </>
        }
        detail={
          <>
            {!selected && (
              <EmptyState icon={<FileText className="h-5 w-5" />} title="Select a document" hint="Pick an approved document on the left to review it and publish it to the CRM." />
            )}
            {selected && detailQ.isLoading && (
              <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading details…
              </p>
            )}
            {selected && detailQ.isError && (
              <div className="p-6"><Notice tone="danger" title="This document is not eligible for distribution." /></div>
            )}
            {detail && (
              <>
                <DetailHeader
                  onBack={() => setMobilePane("list")}
                  eyebrow={[detail.document.document_number, detail.document.document_type_label].filter(Boolean).join(" · ")}
                  title={detail.document.title}
                  badges={
                    <>
                      <DistStatusPill status={detail.distribution_status} />
                      <TypePill
                        training={Boolean(detail.document.is_training)}
                        trainingType={detail.document.training_type}
                        testId={detail.document.is_training ? "badge-detail-training" : "badge-detail-promotional"}
                      />
                    </>
                  }
                  meta={detail.last_sent_at ? `Last sent ${fmtDate(detail.last_sent_at)}` : "Never sent to the CRM"}
                  actions={
                    <>
                      <Button asChild variant="outline" size="sm" className="gap-1.5" data-testid="button-open-document">
                        <Link to={`/app/documents/${detail.document.id}`}><ExternalLink className="h-3.5 w-3.5" /> Open document</Link>
                      </Button>
                      <Button
                        size="sm"
                        className="gap-1.5"
                        disabled={blockers.length > 0}
                        title={blockers[0]}
                        data-testid="button-send-for-distribution"
                        onClick={() => setSendOpen(true)}
                      >
                        <Send className="h-3.5 w-3.5" /> {sendLabel}
                      </Button>
                    </>
                  }
                />

                <DetailBody>
                  {blockers.length > 0 && (
                    <Notice tone="warning" icon={<AlertTriangle className="h-4 w-4" />} title="This document can't be sent yet" testId="text-send-disabled-reason">
                      <ul className="list-disc space-y-0.5 pl-4">
                        {blockers.map((b) => <li key={b}>{b}</li>)}
                      </ul>
                    </Notice>
                  )}
                  {detail.already_distributed && blockers.length === 0 && (
                    <Notice tone="info" icon={<Info className="h-4 w-4" />} title="Already in the CRM">
                      Sending again updates the existing record{detail.salesforce_id ? <> <span className="font-mono text-xs">({detail.salesforce_id})</span></> : null}.
                    </Notice>
                  )}

                  <Section title="Publishing status">
                    <PublishingSteps detail={detail} />
                  </Section>

                  <Section title="Document">
                    <Facts
                      items={[
                        { label: "Brand", value: detail.document.brand },
                        { label: "Content type", value: detail.document.content_type },
                        { label: "Approval code", value: detail.document.approval_code },
                        { label: "Countries", value: detail.document.countries.join(", ") },
                        { label: "Languages", value: detail.document.languages.join(", ") },
                        { label: "Stage", value: detail.document.current_stage },
                        { label: "Approved", value: fmtDate(detail.document.approved_at) },
                        { label: "Expires", value: fmtDate(detail.document.expires_at) },
                      ]}
                    />
                  </Section>

                  <Section
                    title="Asset"
                    description={detail.asset ? undefined : "No file on this document"}
                    aside={detail.asset && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={previewDisabled}
                        title={previewDisabled && !previewMut.isPending ? "Preview needs the asset on S3 (unsigned public object URL)." : undefined}
                        data-testid="button-preview-url"
                        onClick={() => previewMut.mutate(detail.document.id)}
                      >
                        {previewMut.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        Get preview link
                      </Button>
                    )}
                  >
                    {detail.asset ? (
                      <div className="space-y-4">
                        <div className="flex items-center gap-3">
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                            <FileText className="h-5 w-5" />
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{detail.asset.file_name}</p>
                            <p className="text-xs text-muted-foreground">
                              {detail.asset.mime_type} · {fmtBytes(detail.asset.file_size)} · v{detail.asset.version}
                            </p>
                          </div>
                        </div>
                        {preview && (
                          <div className="space-y-2 rounded-lg border bg-muted/30 p-3" data-testid="preview-url-box">
                            <p className="text-xs text-muted-foreground">
                              Public S3 link, no expiry. The object must be public-read in AWS to open without signing in.
                            </p>
                            <p className="break-all font-mono text-xs">{preview.url}</p>
                            <div className="flex gap-2">
                              <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5" data-testid="button-open-preview-url"
                                onClick={() => window.open(preview.url, "_blank", "noopener,noreferrer")}>
                                <ExternalLink className="h-3.5 w-3.5" /> Open
                              </Button>
                              <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5" data-testid="button-copy-preview-url"
                                onClick={() => {
                                  void navigator.clipboard.writeText(preview.url);
                                  toast({ title: "Copied S3 URL" });
                                }}>
                                <Copy className="h-3.5 w-3.5" /> Copy
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">Add a file to the document before sending it.</p>
                    )}
                  </Section>

                  {detail.asset?.storage_provider === "s3" && (
                    <Section title="What is sent to the CRM" description="The record the CRM receives" collapsible defaultOpen={false} testId="salesforce-payload-summary">
                      <ul className="list-disc space-y-1.5 pl-4 text-sm text-muted-foreground">
                        {detail.crm.payload_profile === "cms_content_push_v1" ? (
                          <>
                            <li>
                              <span className="text-foreground">Content record:</span> title, brand, product SKU, expiry date and MLR reference, with approval status{" "}
                              <em>{detail.document.content_type === "promotional" ? "Approved Promotional" : "Approved Non Promotional"}</em>.
                            </li>
                            <li>
                              <span className="text-foreground">Classification:</span> {detail.document.is_training
                                ? `Training${detail.document.training_type ? ` · ${detail.document.training_type}` : ""}`
                                : "Promotional"}. You choose this when you send.
                            </li>
                            <li>
                              <span className="text-foreground">Pages:</span> one entry per PDF page, each with a public link to <span className="font-mono text-xs">{detail.asset.file_name}</span> (link up to 255 characters).
                            </li>
                          </>
                        ) : (
                          <>
                            <li>
                              <span className="text-foreground">Presentation:</span> name, brand, code, version, document link, approval and expiry dates, countries and languages.
                            </li>
                            <li>
                              <span className="text-foreground">Classification:</span> {detail.document.is_training
                                ? `Training${detail.document.training_type ? ` · ${detail.document.training_type}` : ""}`
                                : "Promotional"}. You choose this when you send.
                            </li>
                            <li>
                              <span className="text-foreground">Slide 1:</span> <span className="font-mono text-xs">{detail.asset.file_name}</span>.
                            </li>
                            {detail.salesforce_id && (
                              <li>Resending updates the existing CRM record <span className="font-mono text-xs">{detail.salesforce_id}</span>.</li>
                            )}
                          </>
                        )}
                      </ul>
                    </Section>
                  )}

                  <Section
                    title="Send history"
                    icon={<History className="h-4 w-4" />}
                    aside={<span className="rounded-full bg-muted px-2 text-[11px] font-semibold tabular-nums text-muted-foreground">{history.length}</span>}
                    collapsible
                    defaultOpen={history.length > 0}
                    testId="send-history-panel"
                  >
                    {history.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No send attempts yet.</p>
                    ) : (
                      <div className="space-y-3">
                        <ul className="space-y-2">
                          {pagedHistory.map((h) => (
                            <li key={h.id} className="space-y-1 rounded-lg border bg-background px-3 py-2.5 text-xs" data-testid={`history-row-${h.id}`}>
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-foreground">{fmtDate(h.initiated_at)}</span>
                                <StatusPill tone={h.status === "success" ? "success" : "danger"}>{h.status === "success" ? "Success" : "Failed"}</StatusPill>
                              </div>
                              <p className="break-words text-muted-foreground">
                                {[h.initiated_by_name, h.http_status != null ? `HTTP ${h.http_status}` : null, h.is_resend === 1 ? "Resend" : null, h.salesforce_id].filter(Boolean).join(" · ") || "—"}
                              </p>
                              {h.document_url && (
                                <p className="break-all font-mono text-[10px] text-muted-foreground" data-testid={`history-document-url-${h.id}`}>
                                  Asset URL: {h.document_url}
                                </p>
                              )}
                              {h.error && <p className="break-words text-destructive">{h.error}</p>}
                            </li>
                          ))}
                        </ul>
                        {historyTotalPages > 1 && (
                          <div className="flex items-center justify-between border-t pt-2">
                            <span className="text-xs tabular-nums text-muted-foreground">Page {historyPageSafe} of {historyTotalPages}</span>
                            <div className="flex gap-1">
                              <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={historyPageSafe <= 1}
                                onClick={() => setHistoryPage((p) => Math.max(1, p - 1))} data-testid="btn-history-prev">Previous</Button>
                              <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={historyPageSafe >= historyTotalPages}
                                onClick={() => setHistoryPage((p) => Math.min(historyTotalPages, p + 1))} data-testid="btn-history-next">Next</Button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </Section>

                  <Section title="Technical details" description="IDs and storage" collapsible defaultOpen={false}>
                    <Facts
                      items={[
                        { label: "Document ID", value: detail.document.id },
                        { label: "Asset ID", value: detail.asset?.id },
                        { label: "Storage", value: detail.asset?.storage_provider },
                        { label: "File copy", value: detail.asset?.file_kind.replaceAll("_", " ") },
                        { label: "Salesforce ID", value: detail.salesforce_id ? <span className="font-mono text-xs">{detail.salesforce_id}</span> : null },
                      ]}
                    />
                  </Section>
                </DetailBody>
              </>
            )}
          </>
        }
      />
    </div>
  );
}
