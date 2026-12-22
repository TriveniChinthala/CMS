import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2, Loader2, Mail, SendHorizontal, Plus } from "lucide-react";
import { apiDelete, apiFetch, apiPut } from "@/lib/api";
import { useProductsEnabled } from "@/hooks/use-products-enabled";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/**
 * Required content (P0-6): what every Approved Email of a product must carry. Each item points at an MLR-approved
 * document, the approved source of its wording. Submit and publish refuse an email that is missing one; the company
 * address fills the footer of a template that has none. Tenant admins only (the API answers 403 to anyone else, and
 * the panel then stays hidden).
 */

interface Kind { kind: string; label: string }
interface Item {
  id: number;
  product_id: number | null;
  product_name: string | null;
  kind: string;
  document_id: number;
  document_number: string | null;
  document_title: string | null;
  text: string | null;
  /** G3: promotional | non_promotional | both. */
  content_scope?: string;
}
interface Product { id: number; name: string; code?: string | null }

const API = "/api/admin/crm-email-templates/required-content";

export function useRequiredContentList(enabled = true) {
  return useQuery({
    queryKey: ["crm-required-content"],
    queryFn: () => apiFetch<{ kinds: Kind[]; items: Item[] }>(API),
    enabled,
    retry: false,
  });
}

export function RequiredContentRulesSection({ active = true }: Readonly<{ active?: boolean }> = {}) {
  const qc = useQueryClient();
  const list = useRequiredContentList();
  // The Product Master (admin list: every product of the tenant, whatever the products feature switch says).
  // With the product master off, every template has no product and only "All products" applies.
  const productsOn = useProductsEnabled();
  const products = useQuery({
    queryKey: ["reference-products-active"],
    queryFn: () => apiFetch<Product[]>("/api/admin/reference/products?status=active"),
    enabled: active && productsOn,
    retry: false,
  });
  const [productId, setProductId] = useState<string>("");
  const [kind, setKind] = useState<string>("isi");
  const [documentNumber, setDocumentNumber] = useState("");
  const [text, setText] = useState("");
  const [scope, setScope] = useState<string>("promotional");
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () =>
      apiPut(API, {
        productId: productId === "" ? null : Number(productId),
        kind,
        documentNumber: documentNumber.trim(),
        text,
        contentScope: scope,
      }),
    onSuccess: () => {
      setError(null);
      setDocumentNumber("");
      setText("");
      void qc.invalidateQueries({ queryKey: ["crm-required-content"] });
    },
    onError: (e: Error) => setError(e.message),
  });
  const remove = useMutation({
    mutationFn: (id: number) => apiDelete(`${API}/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["crm-required-content"] }),
  });

  if (list.isError) return null; // not a tenant admin
  const kinds = list.data?.kinds ?? [];
  const items = list.data?.items ?? [];
  const labelOf = (k: string) => kinds.find((x) => x.kind === k)?.label ?? k;
  const needsText = kind !== "pi_link";

  return (
    <div className="space-y-4" data-testid="crm-required-content-rules">
      {items.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Product</th>
                <th className="px-3 py-2 text-left font-medium">Emails</th>
                <th className="px-3 py-2 text-left font-medium">Required</th>
                <th className="px-3 py-2 text-left font-medium">Approved source</th>
                <th className="px-3 py-2 text-left font-medium">Wording</th>
                <th className="px-2 py-2 w-10" />
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id} className="border-t align-top">
                  <td className="px-3 py-2 font-medium">{i.product_name ?? "All products"}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {i.content_scope === "non_promotional" ? "Non-promotional" : i.content_scope === "both" ? "All" : "Promotional"}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">{labelOf(i.kind)}</td>
                  <td className="px-3 py-2">
                    <span className="font-mono text-[11px]">{i.document_number}</span>{" "}
                    {i.document_title && <span className="text-muted-foreground">{i.document_title}</span>}
                  </td>
                  <td className="max-w-[26rem] whitespace-pre-line px-3 py-2 text-muted-foreground">{i.text ?? "—"}</td>
                  <td className="px-2 py-1.5 text-right">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"
                      aria-label={`Remove ${labelOf(i.kind)}`}
                      onClick={() => remove.mutate(i.id)}
                      disabled={remove.isPending}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="rounded-lg border border-dashed bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
          No required content rules configured yet. Add safety information, fair balance, PI links, or company address rules below.
        </div>
      )}

      <form
        className="rounded-lg border bg-muted/20 p-3.5 space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
          <Plus className="h-3.5 w-3.5 text-indigo-600" />
          Add required content rule
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1">
            <label htmlFor="rc-product" className="text-[11px] font-medium text-muted-foreground">Product</label>
            <select id="rc-product" aria-label="Product" value={productId} onChange={(e) => setProductId(e.target.value)} className="h-8 w-full rounded-md border bg-background px-2 text-xs">
              <option value="">All products</option>
              {(products.data ?? []).map((p) => <option key={p.id} value={String(p.id)}>{p.name}{p.code ? ` (${p.code})` : ""}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="rc-scope" className="text-[11px] font-medium text-muted-foreground">Applies to</label>
            <select id="rc-scope" aria-label="Which emails" value={scope} onChange={(e) => setScope(e.target.value)} className="h-8 w-full rounded-md border bg-background px-2 text-xs">
              <option value="promotional">Promotional emails</option>
              <option value="non_promotional">Non-promotional emails</option>
              <option value="both">All emails</option>
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="rc-kind" className="text-[11px] font-medium text-muted-foreground">Requirement type</label>
            <select id="rc-kind" aria-label="Required content" value={kind} onChange={(e) => setKind(e.target.value)} className="h-8 w-full rounded-md border bg-background px-2 text-xs">
              {kinds.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="rc-document" className="text-[11px] font-medium text-muted-foreground">Approved source doc #</label>
            <Input id="rc-document" aria-label="Approved source document number" placeholder="e.g. DOC-2026-001" value={documentNumber} onChange={(e) => setDocumentNumber(e.target.value)} className="h-8 text-xs" />
          </div>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
          <div className="flex-1 space-y-1">
            {needsText ? (
              <>
                <label htmlFor="rc-text" className="text-[11px] font-medium text-muted-foreground">Approved wording</label>
                <textarea
                  id="rc-text"
                  aria-label="Approved wording"
                  rows={kind === "company_address" ? 3 : 2}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={kind === "company_address" ? "Company name · Street · Postcode City · Country (up to 4 lines)" : "The approved wording, exactly as the email must carry it"}
                  className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs"
                />
              </>
            ) : (
              <p className="py-1.5 text-xs text-muted-foreground">Every email of this product must link this approved document.</p>
            )}
          </div>
          <Button
            type="submit"
            size="sm"
            className="h-8 px-4 shrink-0"
            disabled={save.isPending || !documentNumber.trim() || (needsText && !text.trim())}
          >
            {save.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : null} Save rule
          </Button>
        </div>
        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      </form>

      <p className="text-[11px] text-muted-foreground">
        A product&apos;s own item replaces the all-products item of the same kind. Submit and publish refuse an email missing any required rule.
      </p>
    </div>
  );
}

/** G2 (migration 192): who may receive a staged template or a "send me a test". Never sales reps by default. */
export function TestAddressSettingsSection() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["crm-email-test-addresses"], queryFn: () => apiFetch<{ addresses: string[] }>("/api/admin/crm-email-templates/test-addresses"), retry: false });
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (addresses: string[]) => apiPut<{ addresses: string[] }>("/api/admin/crm-email-templates/test-addresses", { addresses }),
    onSuccess: () => { setDraft(null); setError(null); void qc.invalidateQueries({ queryKey: ["crm-email-test-addresses"] }); },
    onError: (e: Error) => setError(e.message),
  });
  if (q.isError || !q.data) return null;
  const text = draft ?? q.data.addresses.join("\n");
  return (
    <div className="space-y-3 rounded-lg border bg-card p-4 flex flex-col" data-testid="crm-email-test-addresses">
      <div className="space-y-1">
        <div className="text-sm font-medium flex items-center gap-2">
          <Mail className="h-4 w-4 text-indigo-600" />
          <span>Allowed test addresses</span>
        </div>
        <p className="text-xs text-muted-foreground">
          One per line: an email address or domain (<code className="text-[11px]">@example.com</code>). Only these recipients may receive staged or &ldquo;Send me a test&rdquo; emails.
        </p>
      </div>
      <textarea
        aria-label="Test addresses, one per line"
        value={text}
        onChange={(e) => setDraft(e.target.value)}
        rows={5}
        placeholder={"qa@example.com\n@test.example.com"}
        className="w-full flex-1 rounded-md border bg-background px-2.5 py-2 font-mono text-xs"
      />
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-[11px] text-muted-foreground">Synced to Salesforce with each staged template.</span>
        <Button size="sm" className="h-8" disabled={draft === null || save.isPending} onClick={() => save.mutate(text.split(/[\s,;]+/).filter(Boolean))}>
          {save.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : null} Save test addresses
        </Button>
      </div>
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}

interface Sender { display: "rep" | "company"; companyName: string | null; replyTo: "rep" | "fixed"; replyToAddress: string | null }

/**
 * P1-11: who every Approved Email is from and where replies go. One approved identity per tenant; each submission
 * copies it, so MLR reviews it and the approval binds it. The From address is always the CRM's verified sending domain.
 */
export function SenderSettingsSection() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["crm-email-sender"], queryFn: () => apiFetch<{ sender: Sender }>("/api/admin/crm-email-templates/sender"), retry: false });
  const [draft, setDraft] = useState<Sender | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = draft ?? q.data?.sender ?? null;
  const save = useMutation({
    mutationFn: (s: Sender) => apiPut<{ sender: Sender }>("/api/admin/crm-email-templates/sender", s),
    onSuccess: () => { setDraft(null); setError(null); void qc.invalidateQueries({ queryKey: ["crm-email-sender"] }); },
    onError: (e: Error) => setError(e.message),
  });
  if (q.isError || !current) return null;
  const set = (patch: Partial<Sender>) => setDraft({ ...current, ...patch });
  return (
    <div className="space-y-3 rounded-lg border bg-card p-4 flex flex-col justify-between" data-testid="crm-email-sender">
      <div className="space-y-3">
        <div className="space-y-1">
          <div className="text-sm font-medium flex items-center gap-2">
            <SendHorizontal className="h-4 w-4 text-indigo-600" />
            <span>Sender identity</span>
          </div>
          <p className="text-xs text-muted-foreground">
            Controls who Approved Emails appear from and where doctor replies go. The From address uses your CRM&apos;s verified sending domain.
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="sender-display" className="text-[11px] font-medium text-muted-foreground">Shown as from</label>
            <select id="sender-display" value={current.display} onChange={(e) => set({ display: e.target.value as Sender["display"] })} className="h-8 w-full rounded-md border bg-background px-2 text-xs">
              <option value="rep">The rep's name</option>
              <option value="company">The company</option>
            </select>
            {current.display === "company" && (
              <Input id="sender-company" aria-label="Company name shown as the sender" value={current.companyName ?? ""} onChange={(e) => set({ companyName: e.target.value })} placeholder="Company name" className="h-8 text-xs" />
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor="sender-reply" className="text-[11px] font-medium text-muted-foreground">Replies go to</label>
            <select id="sender-reply" value={current.replyTo} onChange={(e) => set({ replyTo: e.target.value as Sender["replyTo"] })} className="h-8 w-full rounded-md border bg-background px-2 text-xs">
              <option value="rep">The rep</option>
              <option value="fixed">A fixed address</option>
            </select>
            {current.replyTo === "fixed" && (
              <Input id="sender-reply-address" aria-label="Reply-to address" type="email" value={current.replyToAddress ?? ""} onChange={(e) => set({ replyToAddress: e.target.value })} placeholder="medinfo@example.com" className="h-8 text-xs" />
            )}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-[11px] text-muted-foreground">Applies to templates submitted from now on.</span>
        <Button size="sm" className="h-8" disabled={!draft || save.isPending} onClick={() => draft && save.mutate(draft)}>
          {save.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : null} Save sender
        </Button>
      </div>
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}
