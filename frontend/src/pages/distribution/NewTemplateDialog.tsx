import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Check, FileText, FileX, Loader2, Plus, Puzzle, Search, Tag } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { clearNewEmailWizard, FOR_NEW_EMAIL_PARAM, FOR_NEW_EMAIL_VALUE, loadNewEmailWizard, saveNewEmailWizard } from "@/lib/newEmailWizard";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { skuOptionLabel, useBrandSkus, useDistributedDocuments, type DistributedDocument } from "@/pages/admin/crm-metadata-form";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useCrmFunctions } from "@/lib/crm-email-feature";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

export interface LibraryTemplate {
  eventType: string;
  /** G1: an email template, or an approved fragment reps add to a template's slot. */
  kind?: "template" | "fragment";
  label: string;
  subject: string;
  updatedAt: string;
  brand: string | null;
  sourceDocument: { id: number; documentNumber: string; title: string } | null;
  fieldsCount: number;
  attachmentsCount: number;
  lifecycle: null | {
    id: number;
    version: number;
    status: "pending_approval" | "approved" | "published" | "rejected" | "withdrawn" | "expired" | "superseded" | "in_mlr_review" | "returned_to_creator";
    cmsDocumentId: string | null;
    brand: string | null;
    validUntil: string | null;
    publishedAt: string | null;
    emailsSent: number;
    /** G1: for a fragment, the emails that carried it and how many were opened / clicked. */
    fragmentUsage?: { sent: number; opened: number; clicked: number; lastSentAt: string | null };
  };
}


const STEPS = ["Brand", "Documents", "Layout"] as const;

/** Starting points for a layout designed from this dialog (the same starters as the Standard Template Library). */
const LAYOUT_STARTERS = [
  ["branded", "Branded product email", "Logo, brand band, headline, text, documents"],
  ["followup", "Simple follow-up", "A short note after a visit"],
  ["newsletter", "Newsletter", "Picture-led, two-column section"],
  ["blank", "Blank canvas", "Design everything yourself"],
] as const;

export function NewTemplateDialog({
  open,
  onOpenChange,
  onGoToClm,
  resume = false,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onGoToClm?: () => void;
  /** Opened by the way back from designing a layout for this email: restore what the author had chosen. */
  resume?: boolean;
}) {
  // The product of a document exists only while the tenant's product master is on (platform admin).
  const productsOn = useProductsEnabled();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();
  const docsQuery = useDistributedDocuments(open);
  const docs = docsQuery.data ?? [];

  const [step, setStep] = useState(0);
  const [brand, setBrand] = useState("");
  const [brandSearch, setBrandSearch] = useState("");
  const [docSearch, setDocSearch] = useState("");
  const [sourceId, setSourceId] = useState<number | null>(null);
  const [attach, setAttach] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const richEnabled = useCrmFunctions().rich_templates;
  const inlineLinks = useCrmFunctions().inline_document_links;
  // Migration 170: every new template starts from a PUBLISHED library layout and edits in the visual builder.
  // The old built-in starting texts are gone from here; existing legacy templates keep working unchanged.
  const [libraryVersionId, setLibraryVersionId] = useState<number | null>(null);
  // G1: an email reps send, or an approved fragment (one product's block) reps add to an email's slot.
  const [kind, setKind] = useState<"template" | "fragment">("template");
  // An email WITHOUT documents: nothing attached or linked; brand, SKU and product come from the Product Master SKU,
  // and its MLR reference is its own approval code (set when MLR approves it). Fragments always need a document.
  const [withoutDocs, setWithoutDocs] = useState(false);
  const [skuId, setSkuId] = useState<number | null>(null);
  const [language, setLanguage] = useState<"English" | "Hindi" | "Other">("English");
  const location = useLocation();
  // "Design a new layout": pick a starter here, the layout is created and opens in the email designer; publishing it
  // brings the author back to this step with the layout chosen (lib/newEmailWizard.ts).
  const [designingNew, setDesigningNew] = useState(false);
  const [pendingLayoutId, setPendingLayoutId] = useState<number | null>(null);
  const libraryLayouts = useQuery({
    queryKey: ["email-layouts-for-crm"],
    queryFn: () => apiFetch<{ layouts: Array<{ id: number; name: string; description: string | null; brand_id: number | null; status: string; current_version_id: number | null; latest_version: number }> }>("/api/admin/email-layouts"),
    enabled: open,
  });
  const brandRows = useQuery({
    queryKey: ["crm-wizard-brands"],
    queryFn: () => apiFetch<Array<{ id: number; name: string }>>("/api/admin/reference/brands"),
    enabled: open,
  });
  const publishedLayouts = useMemo(() => {
    const brandIdOfName = new Map((brandRows.data ?? []).map((b) => [b.name.trim().toLowerCase(), b.id]));
    const myBrandId = brandIdOfName.get(brand.trim().toLowerCase()) ?? null;
    return (libraryLayouts.data?.layouts ?? []).filter(
      (l) => l.status === "published" && l.current_version_id != null && (l.brand_id == null || l.brand_id === myBrandId),
    );
  }, [libraryLayouts.data, brandRows.data, brand]);

  const reset = () => {
    setStep(0); setBrand(""); setBrandSearch(""); setDocSearch(""); setSourceId(null); setAttach([]);
    setName(""); setNameTouched(false); setLibraryVersionId(null); setKind("template");
    setWithoutDocs(false); setSkuId(null); setLanguage("English");
    setDesigningNew(false); setPendingLayoutId(null);
    autoSkipped.current = { brand: false, documents: false };
  };

  // Brands with their distributed documents. An email may also have no documents, so every Product Master brand is
  // offered for a template; a fragment is always about a document.
  const brands = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of docs) if (d.brand) m.set(d.brand, (m.get(d.brand) ?? 0) + 1);
    if (kind === "template") for (const b of brandRows.data ?? []) if (b.name && !m.has(b.name)) m.set(b.name, 0);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [docs, brandRows.data, kind]);
  const brandId = useMemo(
    () => (brandRows.data ?? []).find((b) => b.name.trim().toLowerCase() === brand.trim().toLowerCase())?.id ?? null,
    [brandRows.data, brand],
  );
  const skusQuery = useBrandSkus(withoutDocs ? brandId : null);
  const skus = skusQuery.data ?? [];
  const sku = skus.find((x) => x.id === skuId) ?? null;
  const brandDocs: DistributedDocument[] = useMemo(() => docs.filter((d) => d.brand === brand), [docs, brand]);
  const source = docs.find((d) => d.id === sourceId) ?? null;
  const q = docSearch.trim().toLowerCase();
  const visibleDocs = brandDocs.filter(
    (d) => !q || d.title.toLowerCase().includes(q) || d.documentNumber.toLowerCase().includes(q) || d.productSkuCode.toLowerCase().includes(q)
      || (d.products ?? []).some((p) => p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q)),
  );
  const visibleBrands = brands.filter(([b]) => !brandSearch.trim() || b.toLowerCase().includes(brandSearch.trim().toLowerCase()));

  const pickBrand = (b: string) => {
    if (b === brand) return;
    setBrand(b); setSourceId(null); setAttach([]); setDocSearch(""); setSkuId(null);
    // A brand with no distributed documents can only have an email without documents.
    setWithoutDocs(kind === "template" && !docs.some((d) => d.brand === b));
  };

  // One brand only: no choice to make, so the wizard starts past it (once; Back still shows it).
  const autoSkipped = useRef({ brand: false, documents: false });
  useEffect(() => {
    if (open && step === 0 && brands.length === 1 && !brand) {
      pickBrand(brands[0][0]);
      if (!autoSkipped.current.brand) { autoSkipped.current.brand = true; setStep(1); }
    }
  }, [open, step, brands, brand]); // eslint-disable-line react-hooks/exhaustive-deps
  // One SKU for the brand: it is the email's SKU. When that was the only question (the brand has no documents), the
  // wizard moves on to the layout, once; the summary there names the SKU and language, and Back changes them.
  useEffect(() => {
    if (!open || !withoutDocs || skuId != null || skus.length !== 1) return;
    pickSku(String(skus[0]!.id));
    const brandHasDocs = docs.some((d) => d.brand === brand);
    if (step === 1 && !brandHasDocs && !autoSkipped.current.documents) { autoSkipped.current.documents = true; setStep(2); }
  }, [open, withoutDocs, skuId, skus, step]); // eslint-disable-line react-hooks/exhaustive-deps
  // One published layout: it is the layout.
  useEffect(() => {
    if (open && kind === "template" && libraryVersionId == null && publishedLayouts.length === 1) {
      setLibraryVersionId(publishedLayouts[0]!.current_version_id);
    }
  }, [open, kind, libraryVersionId, publishedLayouts]);
  // Back from designing a layout for this email: everything as the author left it, on the layout step.
  useEffect(() => {
    if (!open) return;
    // Only the way back restores; any other new email starts clean (a trip left half-way is forgotten).
    const saved = resume ? loadNewEmailWizard() : null;
    clearNewEmailWizard();
    if (!saved) return;
    autoSkipped.current = { brand: true, documents: true };
    setKind(saved.kind); setBrand(saved.brand); setWithoutDocs(saved.withoutDocs); setSkuId(saved.skuId);
    setSourceId(saved.sourceId); setAttach(saved.attach); setLanguage(saved.language);
    setName(saved.name); setNameTouched(saved.nameTouched);
    setPendingLayoutId(saved.layoutId); setStep(2);
    void qc.invalidateQueries({ queryKey: ["email-layouts-for-crm"] });
  }, [open, resume]); // eslint-disable-line react-hooks/exhaustive-deps
  // The layout just designed is chosen as soon as it shows as published (it may not be, if the author came back early).
  useEffect(() => {
    if (pendingLayoutId == null) return;
    const made = publishedLayouts.find((l) => l.id === pendingLayoutId);
    if (made) { setLibraryVersionId(made.current_version_id); setPendingLayoutId(null); }
  }, [pendingLayoutId, publishedLayouts]);
  const designLayoutMut = useMutation({
    mutationFn: async (starter: string) => {
      const made = await apiPost<{ layout: { id: number } }>("/api/admin/email-layouts", {
        name: `${(name.trim() || brand || "New email").slice(0, 90)} layout`,
        starter,
        brandId: brandId ?? undefined,
      });
      return made.layout.id;
    },
    onSuccess: (layoutId) => {
      saveNewEmailWizard({
        brand, kind, sourceId, attach, withoutDocs, skuId, language, name, nameTouched, layoutId,
        returnTo: `${location.pathname}${location.search}`,
      });
      onOpenChange(false);
      navigate(`/app/admin/template-manager/email/${layoutId}?${FOR_NEW_EMAIL_PARAM}=${FOR_NEW_EMAIL_VALUE}`);
    },
    onError: (e: unknown) => toast({ title: "Could not create the layout", description: e instanceof Error ? e.message : String(e), variant: "destructive" }),
  });
  const designNewLayoutPanel = (
    <div className="rounded-xl border border-dashed p-3 space-y-2 sm:col-span-2" data-testid="design-new-layout-panel">
      <p className="text-sm font-medium">Design a new layout for this email</p>
      <p className="text-xs text-muted-foreground">
        Pick a starting point. It opens in the email designer; publish it there and you come straight back here with it chosen.
      </p>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        {LAYOUT_STARTERS.map(([key, label, hint]) => (
          <button
            key={key}
            type="button"
            disabled={designLayoutMut.isPending}
            onClick={() => designLayoutMut.mutate(key)}
            data-testid={`new-layout-starter-${key}`}
            className="rounded-md border p-2.5 text-left text-xs hover:border-indigo-400 hover:bg-muted/40 disabled:opacity-60"
          >
            <div className="font-medium">{label}</div>
            <div className="text-[10px] text-muted-foreground leading-tight mt-0.5">{hint}</div>
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between">
        {designLayoutMut.isPending ? <span className="text-xs text-muted-foreground flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> Creating the layout…</span> : <span />}
        <Button type="button" variant="ghost" size="sm" onClick={() => setDesigningNew(false)}>Cancel</Button>
      </div>
    </div>
  );
  const chooseWithoutDocs = (next: boolean) => {
    setWithoutDocs(next); setSourceId(null); setAttach([]); setSkuId(null);
  };
  const pickSku = (raw: string) => {
    const next = skus.find((x) => String(x.id) === raw) ?? null;
    setSkuId(next?.id ?? null);
    if (next && !nameTouched) setName(`${brand} – ${next.label}`.slice(0, 100));
  };
  const pickSource = (d: DistributedDocument) => {
    setSourceId(d.id);
    setAttach((a) => a.filter((n) => n !== d.documentNumber));
    if (!nameTouched) setName(`${brand} – ${d.title}`.slice(0, 100));
  };

  const create = useMutation({
    mutationFn: async () => {
      // The layout's design is copied into the draft (migration 170); the email itself is designed in the
      // builder, so only the subject travels as a field.
      // G1: a fragment is a block, not a whole email: it needs no layout, only its approved wording.
      if (kind === "template" && libraryVersionId == null) throw new Error("Pick a layout from the Standard Template Library.");
      const made = await apiFetch<{ eventType: string }>("/api/admin/crm-email-templates/templates", {
        method: "POST",
        body: JSON.stringify(kind === "fragment"
          ? { kind, label: name.trim(), subject: name.trim(), bodyHtml: "<p>Write the approved fragment text here.</p>" }
          : { label: name.trim(), subject: "Message from {{Rep Name}}", layoutVersionId: libraryVersionId }),
      });
      await apiFetch(`/api/admin/crm-email-templates/templates/${encodeURIComponent(made.eventType)}/draft`, {
        method: "PUT",
        body: JSON.stringify(withoutDocs
          ? { templateName: name.trim(), fields: [], allowedContentCmsDocumentIds: [], sourceDocumentId: null, skuId, language }
          : { templateName: name.trim(), fields: [], allowedContentCmsDocumentIds: attach, sourceDocumentId: sourceId }),
      });
      return made.eventType;
    },
    onSuccess: (key) => {
      qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates/library"] });
      onOpenChange(false);
      reset();
      navigate(`/app/admin/crm-email-templates/${encodeURIComponent(key)}`);
    },
    onError: (e: Error) => toast({ title: "Could not create the template", description: e.message, variant: "destructive" }),
  });

  const canNext = step === 0 ? !!brand : step === 1 ? (withoutDocs ? skuId != null : !!sourceId) : !!name.trim() && (kind === "fragment" || libraryVersionId != null);
  // Only a fragment needs a distributed document; an email may have none.
  const noDocs = kind === "fragment" && !docsQuery.isLoading && docs.length === 0;

  return (
    <Dialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) reset(); }}>
      <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-4xl max-h-[92vh] flex flex-col gap-3 overflow-hidden p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{kind === "fragment" ? "New email fragment" : "New CRM email template"}</DialogTitle>
          <DialogDescription>
            {kind === "fragment"
              ? "Pick the brand and the one product document the fragment is about. Reps add approved fragments to an email's fragment slot."
              : "Pick the brand, the document the email is about (or no documents), and a layout to start from."}
          </DialogDescription>
          <div className="flex gap-2 pt-1" role="radiogroup" aria-label="What are you making?">
            {([["template", "Email template"], ["fragment", "Email fragment"]] as const).map(([k, l]) => (
              <Button key={k} type="button" size="sm" variant={kind === k ? "default" : "outline"} role="radio" aria-checked={kind === k}
                onClick={() => { setKind(k); setBrand(""); setWithoutDocs(false); setSkuId(null); }} disabled={step > 0} data-testid={`kind-${k}`}>
                {k === "fragment" && <Puzzle className="h-3.5 w-3.5 mr-1" />}{l}
              </Button>
            ))}
          </div>
        </DialogHeader>

        <ol className="flex items-center gap-2 text-xs" aria-label="Steps">
          {STEPS.map((label, i) => (
            <li key={label} className="flex items-center gap-2 flex-1 last:flex-none">
              <span className={`h-6 w-6 rounded-full flex items-center justify-center text-[11px] font-semibold shrink-0 ${
                i < step ? "bg-indigo-600 text-white" : i === step ? "bg-indigo-600 text-white ring-4 ring-indigo-100 dark:ring-indigo-950" : "bg-muted text-muted-foreground"
              }`}>
                {i < step ? <Check className="h-3.5 w-3.5" /> : i + 1}
              </span>
              <span className={i === step ? "font-medium" : "text-muted-foreground"}>{kind === "fragment" && label === "Layout" ? "Name" : label}</span>
              {i < STEPS.length - 1 && <span className="h-px flex-1 bg-border" />}
            </li>
          ))}
        </ol>

        <div className="min-h-[260px] flex-1 overflow-y-auto space-y-3 pr-1">
          {docsQuery.isLoading && <div className="flex justify-center py-16"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>}
          {noDocs && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/20 p-4 text-sm space-y-2.5" data-testid="crm-no-docs">
              <p>
                {onGoToClm
                  ? "No promotional documents have been distributed to the CRM yet. Distribute a document first: the CRM only accepts distributed, promotional material."
                  : "No approved promotional documents are available for an email yet."}
              </p>
              {onGoToClm && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onOpenChange(false);
                    onGoToClm();
                  }}
                >
                  Go to CLM Distribution
                </Button>
              )}
            </div>
          )}

          {!docsQuery.isLoading && !noDocs && step === 0 && (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">Each brand can have many templates.</p>
                {brands.length > 6 && (
                  <div className="relative w-44">
                    <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input value={brandSearch} onChange={(e) => setBrandSearch(e.target.value)} placeholder="Search brands…" className="pl-9" />
                  </div>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="radiogroup" aria-label="Brand">
                {visibleBrands.map(([b, n]) => (
                  <button
                    key={b} type="button" role="radio" aria-checked={brand === b} onClick={() => pickBrand(b)} data-testid={`brand-${b}`}
                    className={`text-left rounded-xl border p-4 transition-all ${
                      brand === b ? "border-indigo-600 ring-2 ring-indigo-200 dark:ring-indigo-900 bg-indigo-50/50 dark:bg-indigo-950/30" : "hover:border-indigo-300 hover:bg-muted/40"
                    }`}
                  >
                    <div className="flex items-center gap-2"><Tag className="h-4 w-4 text-indigo-600 shrink-0" /><span className="font-semibold break-words">{b}</span></div>
                    <p className="text-xs text-muted-foreground mt-1.5">{n === 0 ? "No distributed documents" : `${n} distributed document${n === 1 ? "" : "s"}`}</p>
                  </button>
                ))}
              </div>
            </>
          )}

          {!docsQuery.isLoading && !noDocs && step === 1 && kind === "template" && (
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Documents">
              <Button type="button" size="sm" variant={!withoutDocs ? "default" : "outline"} role="radio" aria-checked={!withoutDocs}
                onClick={() => chooseWithoutDocs(false)} disabled={brandDocs.length === 0} data-testid="wizard-with-doc">
                <FileText className="h-3.5 w-3.5 mr-1" />About a document
              </Button>
              <Button type="button" size="sm" variant={withoutDocs ? "default" : "outline"} role="radio" aria-checked={withoutDocs}
                onClick={() => chooseWithoutDocs(true)} data-testid="wizard-without-docs">
                <FileX className="h-3.5 w-3.5 mr-1" />No documents
              </Button>
              {brandDocs.length === 0 && (
                <p className="w-full text-[11px] text-muted-foreground">{brand} has no documents distributed to the CRM, so its email has no documents.</p>
              )}
            </div>
          )}

          {!docsQuery.isLoading && !noDocs && step === 1 && withoutDocs && (
            <div className="grid gap-4 md:grid-cols-2 md:items-start" data-testid="wizard-no-docs-panel">
              <div className="space-y-1.5">
                <Label htmlFor="crm-new-sku">Which {brand} product SKU is this email for?</Label>
                <SearchableSelect
                  id="crm-new-sku"
                  value={skuId != null ? String(skuId) : ""}
                  onChange={pickSku}
                  options={skus.map((x) => ({ value: String(x.id), label: skuOptionLabel(x), keywords: `${x.product_code ?? ""} ${x.label}` }))}
                  placeholder={skusQuery.isLoading ? "Loading SKUs…" : "Select a SKU"}
                  searchPlaceholder="Search by code, name or product…"
                  emptyLabel={brandId == null ? `${brand} is not in the Product Master.` : "No active SKUs for this brand."}
                  disabled={brandId == null}
                  testId="wizard-select-sku"
                />
                <p className="text-[11px] text-muted-foreground">The brand, SKU code and product the CRM receives come from the Product Master.</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="crm-new-language">Language</Label>
                <select
                  id="crm-new-language" value={language}
                  onChange={(e) => setLanguage(e.target.value === "Hindi" || e.target.value === "Other" ? e.target.value : "English")}
                  className="h-9 w-full rounded-md border bg-background px-2 text-sm" data-testid="wizard-select-language"
                >
                  <option value="English">English</option>
                  <option value="Hindi">Hindi</option>
                  <option value="Other">Other</option>
                </select>
              </div>
              <p className="md:col-span-2 text-xs text-muted-foreground rounded-md border bg-muted/30 p-3">
                A text-only email: nothing is attached or linked, so remove any attached-documents block from the layout.
                Its MLR reference is the email's own approval code, set when MLR approves it.
              </p>
            </div>
          )}

          {!docsQuery.isLoading && !noDocs && step === 1 && !withoutDocs && (
            <div className="grid gap-4 md:grid-cols-2 md:items-start">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <Label>Which {brand} document is this email about?</Label>
                  {brandDocs.length > 5 && (
                    <div className="relative w-56">
                      <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                      <Input value={docSearch} onChange={(e) => setDocSearch(e.target.value)} placeholder="Search documents…" className="pl-9" />
                    </div>
                  )}
                </div>
                <div className="grid gap-2 max-h-72 overflow-y-auto pr-1" role="radiogroup" aria-label="Document">
                  {visibleDocs.map((d) => (
                    <button
                      key={d.id} type="button" role="radio" aria-checked={sourceId === d.id} onClick={() => pickSource(d)} data-testid={`source-${d.documentNumber}`}
                      className={`text-left rounded-lg border px-3 py-2 transition-colors flex items-start gap-3 ${
                        sourceId === d.id ? "border-indigo-600 bg-indigo-50/50 dark:bg-indigo-950/30" : "hover:border-indigo-300 hover:bg-muted/40"
                      }`}
                    >
                      <FileText className="h-4 w-4 mt-0.5 text-indigo-600 shrink-0" />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium break-words">{d.title}</span>
                        <span className="block text-[11px] text-muted-foreground font-mono">{d.documentNumber} · {d.productSkuCode} · {d.mlrReference} · {d.language}</span>
                        {productsOn && (
                          <span className="block text-[11px] text-muted-foreground">
                            {(d.products ?? []).length === 0
                              ? "Product not set on the document"
                              : (d.products ?? []).map((p) => `${p.name}${p.skuVariant ? ` - ${p.skuVariant}` : ""} (${p.code})`).join(", ")}
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                  {visibleDocs.length === 0 && <p className="text-sm text-muted-foreground py-4 text-center">No documents match.</p>}
                </div>
                <p className="text-[11px] text-muted-foreground">Its SKU and MLR reference go on the template, and it is linked in the email automatically.</p>
              </div>

              {brandDocs.length > 1 && (
                <div className="space-y-2">
                  <Label>Also let reps attach <span className="text-muted-foreground font-normal">(optional)</span></Label>
                  <div className="grid gap-1.5 max-h-72 overflow-y-auto pr-1">
                    {brandDocs.filter((d) => d.id !== sourceId).map((d) => (
                      <label key={d.id} className="flex items-start gap-2 rounded-md border px-2.5 py-2 text-sm cursor-pointer hover:bg-muted/40">
                        <input
                          type="checkbox" className="mt-1" checked={attach.includes(d.documentNumber)}
                          onChange={(e) => setAttach((a) => (e.target.checked ? [...a, d.documentNumber] : a.filter((n) => n !== d.documentNumber)))}
                          data-testid={`attach-${d.documentNumber}`}
                        />
                        <span className="min-w-0"><span className="block break-words">{d.title}</span><span className="block text-[11px] font-mono text-muted-foreground">{d.documentNumber}</span></span>
                      </label>
                    ))}
                  </div>
                  <p className="text-[11px] text-muted-foreground">Each one reaches the doctor as a view-only link that opens inside the CMS, never a storage address.</p>
                </div>
              )}
            </div>
          )}

          {!docsQuery.isLoading && !noDocs && step === 2 && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="crm-new-name">{kind === "fragment" ? "Fragment name" : "Template name"}</Label>
                <Input id="crm-new-name" value={name} onChange={(e) => { setName(e.target.value); setNameTouched(true); }} maxLength={100} data-testid="input-crm-new-name" />
                <p className="text-[11px] text-muted-foreground">Shown to reps on the iPad. {brand} · {withoutDocs ? `${sku?.code ?? ""} · ${language} · no documents` : source?.documentNumber}{attach.length > 0 ? ` · +${attach.length} attachment${attach.length === 1 ? "" : "s"}` : ""}</p>
                {attach.length > 0 && !richEnabled && !inlineLinks && (
                  <p className="text-[11px] text-amber-700">Rich templates are switched off for your organisation, so a template with attached documents cannot be published.</p>
                )}
              </div>
              {kind === "fragment" ? (
                <p className="text-xs text-muted-foreground" data-testid="fragment-no-layout">
                  A fragment is written in the editor: plain approved wording and document links, no layout, no rep fields.
                </p>
              ) : (
              <div className="space-y-2">
                <Label>Layout <span className="text-muted-foreground font-normal">(from the Standard Template Library)</span></Label>
                {publishedLayouts.length > 0 ? (
                  <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Library layouts">
                    {publishedLayouts.map((l) => (
                      <button
                        key={`lib-${l.id}`} type="button" role="radio" aria-checked={libraryVersionId === l.current_version_id}
                        onClick={() => { setLibraryVersionId(l.current_version_id); }}
                        data-testid={`library-layout-${l.id}`}
                        className={`text-left rounded-xl border p-3 transition-all ${
                          libraryVersionId === l.current_version_id ? "border-indigo-600 ring-2 ring-indigo-200 dark:ring-indigo-900 bg-indigo-50/50 dark:bg-indigo-950/30" : "hover:border-indigo-300 hover:bg-muted/40"
                        }`}
                      >
                        <div className="font-medium text-sm">{l.name}</div>
                        <p className="text-xs text-muted-foreground mt-1">{l.description || "A designed email layout."}</p>
                        <div className="mt-2 flex flex-wrap gap-1">
                          <Badge className="text-[10px] font-normal bg-indigo-100 text-indigo-800 hover:bg-indigo-100">Visual builder</Badge>
                          <Badge variant="secondary" className="text-[10px] font-normal">v{l.latest_version}</Badge>
                        </div>
                      </button>
                    ))}
                    {designingNew ? designNewLayoutPanel : (
                    <button
                      type="button"
                      onClick={() => setDesigningNew(true)}
                      data-testid="button-design-new-layout"
                      className="flex flex-col items-center justify-center gap-1 rounded-xl border border-dashed p-3 text-center text-sm text-muted-foreground transition-all hover:border-indigo-300 hover:bg-muted/40 hover:text-foreground"
                    >
                      <Plus className="h-4 w-4" />
                      <span className="font-medium">Design a new layout</span>
                      <span className="text-xs">Opens the email designer, then brings you back here.</span>
                    </button>
                    )}
                  </div>
                ) : designingNew ? designNewLayoutPanel : (
                  <div className="rounded-xl border border-dashed p-6 text-center space-y-2">
                    <p className="text-sm font-medium">No published email layouts yet</p>
                    <p className="text-xs text-muted-foreground max-w-md mx-auto">
                      Every email starts from a published layout. Design one now: it opens in the email designer, and
                      publishing it brings you straight back here.
                    </p>
                    <Button type="button" variant="outline" size="sm" onClick={() => setDesigningNew(true)}>
                      Design a new layout
                    </Button>
                  </div>
                )}
              </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="shrink-0 flex-col-reverse gap-2 border-t pt-3 sm:flex-row sm:justify-between">
          <Button variant="outline" onClick={() => (step === 0 ? onOpenChange(false) : setStep(step - 1))} className="w-full sm:w-auto">
            {step === 0 ? "Cancel" : <><ArrowLeft className="h-4 w-4 mr-1.5" /> Back</>}
          </Button>
          {step < 2 ? (
            <Button onClick={() => setStep(step + 1)} disabled={!canNext || noDocs} className="bg-indigo-600 hover:bg-indigo-700 text-white w-full sm:w-auto" data-testid="button-wizard-next">
              Next <ArrowRight className="h-4 w-4 ml-1.5" />
            </Button>
          ) : (
            <Button onClick={() => create.mutate()} disabled={!canNext || create.isPending} className="bg-indigo-600 hover:bg-indigo-700 text-white w-full sm:w-auto" data-testid="button-create-crm-template">
              {create.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}
              Create &amp; design
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
