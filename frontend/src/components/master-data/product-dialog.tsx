import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";

// The create / edit dialog of Reference Data > Products. Shared by that screen and the Master Data hub. The rules
// (relations, one therapy area and molecule per brand and name, unique code per brand) are the server's:
// services/products.ts.

export interface ProductUsage { documents: number; skus: number; emailTemplates: number; total: number }
export interface Product {
  id: number;
  brand_id: number;
  brand_name: string | null;
  therapy_area_id: number;
  therapy_area_name: string | null;
  molecule_id: number;
  molecule_name: string | null;
  name: string;
  code: string;
  product_type: string | null;
  sku_variant: string | null;
  description: string | null;
  status: "active" | "inactive";
  start_date: string | null;
  end_date: string | null;
  launch_date: string | null;
  max_sample_qty: number | null;
  min_sample_qty: number | null;
  /** What uses the product. The Products screen lists it with each row; the dialog reads it when it is absent. */
  usage?: ProductUsage;
}
interface Brand { id: number; name: string; status: string }
interface TherapyArea { id: number; name: string; status?: string }
interface Molecule { id: number; inn_name: string; therapy_area_id: number | null; status?: string }

interface FormState {
  brand_id: string;
  therapy_area_id: string;
  molecule_id: string;
  name: string;
  code: string;
  product_type: string;
  sku_variant: string;
  status: "active" | "inactive";
  start_date: string;
  end_date: string;
  launch_date: string;
  max_sample_qty: string;
  min_sample_qty: string;
  description: string;
}

const EMPTY: FormState = {
  brand_id: "", therapy_area_id: "", molecule_id: "", name: "", code: "", product_type: "", sku_variant: "",
  status: "active", start_date: "", end_date: "", launch_date: "", max_sample_qty: "", min_sample_qty: "", description: "",
};

export interface ProductDefaults { brand_id?: number | null; therapy_area_id?: number | null; molecule_id?: number | null }
export interface ProductLocks { brand?: boolean; therapyArea?: boolean; molecule?: boolean }

function toForm(p: Product | null, defaults?: ProductDefaults): FormState {
  if (!p) {
    const s = (n: number | null | undefined) => (n ? String(n) : "");
    return { ...EMPTY, brand_id: s(defaults?.brand_id), therapy_area_id: s(defaults?.therapy_area_id), molecule_id: s(defaults?.molecule_id) };
  }
  return {
    brand_id: String(p.brand_id),
    therapy_area_id: String(p.therapy_area_id),
    molecule_id: String(p.molecule_id),
    name: p.name,
    code: p.code,
    product_type: p.product_type ?? "",
    sku_variant: p.sku_variant ?? "",
    status: p.status,
    start_date: p.start_date ?? "",
    end_date: p.end_date ?? "",
    launch_date: p.launch_date ?? "",
    max_sample_qty: p.max_sample_qty == null ? "" : String(p.max_sample_qty),
    min_sample_qty: p.min_sample_qty == null ? "" : String(p.min_sample_qty),
    description: p.description ?? "",
  };
}

/** Empty optional fields are sent as null; the server stores them as NULL. */
function toPayload(f: FormState) {
  const opt = (s: string) => (s.trim() ? s.trim() : null);
  return {
    brand_id: Number(f.brand_id) || null,
    therapy_area_id: Number(f.therapy_area_id) || null,
    molecule_id: Number(f.molecule_id) || null,
    name: f.name,
    code: f.code,
    product_type: opt(f.product_type),
    sku_variant: opt(f.sku_variant),
    status: f.status,
    start_date: opt(f.start_date),
    end_date: opt(f.end_date),
    launch_date: opt(f.launch_date),
    max_sample_qty: opt(f.max_sample_qty),
    min_sample_qty: opt(f.min_sample_qty),
    description: opt(f.description),
  };
}

export function usageText(u: ProductUsage): string {
  const parts: string[] = [];
  if (u.documents) parts.push(`${u.documents} document${u.documents === 1 ? "" : "s"}`);
  if (u.skus) parts.push(`${u.skus} SKU${u.skus === 1 ? "" : "s"}`);
  if (u.emailTemplates) parts.push(`${u.emailTemplates} email template${u.emailTemplates === 1 ? "" : "s"}`);
  return parts.join(", ");
}

const Optional = () => <span className="text-muted-foreground font-normal">(optional)</span>;
const Required = () => <span className="text-destructive">*</span>;

export interface ProductDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The product being edited; null/undefined = create. */
  editing?: Product | null;
  /** Called after a successful save, after the dialog has closed itself and refreshed the list. */
  onSaved?: () => void;
  /** Values a new product starts with (the hub's "Add product" gives its brand, therapy area and molecule). */
  defaults?: ProductDefaults;
  /** Keep a parent as given in `defaults`: it cannot be changed. */
  lock?: ProductLocks;
}

export function ProductDialog({ open, onOpenChange, editing = null, onSaved, defaults, lock }: ProductDialogProps) {
  const qc = useQueryClient();
  const [form, setForm] = useState<FormState>(EMPTY);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);

  const productsQ = useQuery({
    queryKey: ["admin-products"],
    queryFn: () => apiFetch<Product[]>("/api/admin/reference/products"),
    enabled: open,
  });
  const brandsQ = useQuery({ queryKey: ["brands"], queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands") });
  const tasQ = useQuery({ queryKey: ["therapy-areas"], queryFn: () => apiFetch<TherapyArea[]>("/api/admin/reference/therapy-areas") });
  const moleculesQ = useQuery({ queryKey: ["molecules"], queryFn: () => apiFetch<Molecule[]>("/api/admin/reference/molecules") });
  // A row that does not carry what uses it (the hub's grid): ask the server, so a used product still shows that its brand cannot change.
  const detailQ = useQuery({
    queryKey: ["admin-product", editing?.id],
    queryFn: () => apiFetch<Product>(`/api/admin/reference/products/${editing!.id}`),
    enabled: open && !!editing && !editing.usage,
  });
  // An inactive brand, therapy area or molecule is not offered for a new product. An existing product keeps the ones it
  // already has, so the form can still show them.
  const brands = useMemo(() => activeOnly(brandsQ.data, [editing?.brand_id, form.brand_id]), [brandsQ.data, editing, form.brand_id]);
  const therapyAreas = useMemo(() => activeOnly(tasQ.data, [editing?.therapy_area_id, form.therapy_area_id]), [tasQ.data, editing, form.therapy_area_id]);
  const molecules = useMemo(() => activeOnly(moleculesQ.data, [editing?.molecule_id, form.molecule_id]), [moleculesQ.data, editing, form.molecule_id]);
  const products = productsQ.data ?? [];
  const usage = editing?.usage ?? detailQ.data?.usage;

  useEffect(() => {
    if (open) {
      setForm(toForm(editing, defaults));
      setFieldErrors({});
      setServerError(null);
    }
  }, [open, editing]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setFieldErrors((e) => {
      if (!e[key]) return e;
      const { [key]: _gone, ...rest } = e;
      return rest;
    });
  };

  const moleculeOptions = useMemo(
    () => molecules
      .filter((m) => form.therapy_area_id && String(m.therapy_area_id) === form.therapy_area_id)
      .map((m) => ({ value: String(m.id), label: m.inn_name })),
    [molecules, form.therapy_area_id],
  );
  /** Other rows of the same brand and name: they share therapy area and molecule with this one. */
  const siblings = useMemo(
    () => products.filter((p) =>
      String(p.brand_id) === form.brand_id
      && p.name.trim().toLowerCase() === form.name.trim().toLowerCase()
      && p.id !== editing?.id),
    [products, form.brand_id, form.name, editing],
  );

  const save = useMutation({
    mutationFn: () =>
      editing
        ? apiPut(`/api/admin/reference/products/${editing.id}`, toPayload(form))
        : apiPost("/api/admin/reference/products", toPayload(form)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-products"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error & { payload?: { details?: { fields?: Record<string, string> } } }) => {
      setFieldErrors(e.payload?.details?.fields ?? {});
      setServerError(e.message);
    },
  });

  const canSave = form.brand_id && form.therapy_area_id && form.molecule_id && form.name.trim() && form.code.trim();
  const err = (k: keyof FormState) => fieldErrors[k] ? <p className="text-xs text-destructive mt-1">{fieldErrors[k]}</p> : null;
  const brandLocked = Boolean(editing && usage && usage.total > 0);
  // A parent given by the hub is fixed while creating; an existing product can still be edited as usual.
  const fixed = (k: keyof ProductLocks) => Boolean(lock?.[k] && !editing);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] w-[min(96vw,44rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit Product ${editing.code}` : "New Product"}</DialogTitle>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => { e.preventDefault(); if (canSave) save.mutate(); }}
        >
          <div>
            <Label>Parent brand <Required /></Label>
            <SearchableSelect
              value={form.brand_id}
              onChange={(v) => set("brand_id", v)}
              options={brands.map((b) => ({ value: String(b.id), label: b.name }))}
              placeholder={brandsQ.isLoading ? "Loading brands…" : "Select brand"}
              searchPlaceholder="Search brand…"
              emptyLabel="No brands found."
              disabled={brandsQ.isLoading || brandLocked || fixed("brand")}
            />
            {brandLocked && <p className="text-xs text-muted-foreground mt-1">Used by {usageText(usage!)}: the brand cannot change.</p>}
            {err("brand_id")}
          </div>
          <div>
            <Label>Parent therapy area <Required /></Label>
            <SearchableSelect
              value={form.therapy_area_id}
              onChange={(v) => { set("therapy_area_id", v); if (v !== form.therapy_area_id) set("molecule_id", ""); }}
              options={therapyAreas.map((t) => ({ value: String(t.id), label: t.name }))}
              placeholder={tasQ.isLoading ? "Loading therapy areas…" : "Select therapy area"}
              searchPlaceholder="Search therapy area…"
              emptyLabel="No therapy areas found."
              disabled={tasQ.isLoading || fixed("therapyArea")}
            />
            {err("therapy_area_id")}
          </div>
          <div>
            <Label>Parent molecule <Required /></Label>
            <SearchableSelect
              value={form.molecule_id}
              onChange={(v) => set("molecule_id", v)}
              options={moleculeOptions}
              placeholder={!form.therapy_area_id ? "Select a therapy area first" : moleculesQ.isLoading ? "Loading molecules…" : "Select molecule"}
              searchPlaceholder="Search molecule…"
              emptyLabel="No molecules in this therapy area."
              disabled={!form.therapy_area_id || moleculesQ.isLoading || fixed("molecule")}
            />
            {err("molecule_id")}
            {siblings.length > 0 && (
              <p className="text-xs text-muted-foreground mt-1">
                {editing && editing.name.trim().toLowerCase() === form.name.trim().toLowerCase()
                  ? `This product name has ${siblings.length} other variant row${siblings.length === 1 ? "" : "s"}; a change of therapy area or molecule applies to all of them.`
                  : `This product name already has ${siblings.length} row${siblings.length === 1 ? "" : "s"} with therapy area ${siblings[0]!.therapy_area_name ?? "?"} and molecule ${siblings[0]!.molecule_name ?? "?"}; use the same.`}
              </p>
            )}
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="product-name">Product name <Required /></Label>
              <Input id="product-name" value={form.name} maxLength={120} placeholder="e.g. ACAROID DF" onChange={(e) => set("name", e.target.value)} />
              {err("name")}
            </div>
            <div>
              <Label htmlFor="product-code">Product code <Required /></Label>
              <Input
                id="product-code" className="font-mono" value={form.code} maxLength={40} placeholder="e.g. VI00374"
                onChange={(e) => set("code", e.target.value.toUpperCase())}
              />
              <p className="text-xs text-muted-foreground mt-1">Letters, digits and - _ . ; unique within the brand.</p>
              {err("code")}
            </div>
            <div>
              <Label htmlFor="product-type">Product type <Optional /></Label>
              <Input id="product-type" value={form.product_type} maxLength={120} placeholder="e.g. DF 100%" onChange={(e) => set("product_type", e.target.value)} />
              {err("product_type")}
            </div>
            <div>
              <Label htmlFor="product-variant">SKU variant <Optional /></Label>
              <Input id="product-variant" value={form.sku_variant} maxLength={20} placeholder="e.g. AB" onChange={(e) => set("sku_variant", e.target.value)} />
              <p className="text-xs text-muted-foreground mt-1">A short label (AB, ABB, B, BB). Not a SKU code.</p>
              {err("sku_variant")}
            </div>
            <div>
              <Label>Status</Label>
              <Select value={form.status} onValueChange={(v) => set("status", v as FormState["status"])}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">Active</SelectItem>
                  <SelectItem value="inactive">Inactive</SelectItem>
                </SelectContent>
              </Select>
              {err("status")}
            </div>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            {([["start_date", "Start date"], ["end_date", "End date"], ["launch_date", "Launch date"]] as const).map(([k, label]) => (
              <div key={k}>
                <Label htmlFor={`product-${k}`}>{label} <Optional /></Label>
                <Input id={`product-${k}`} type="date" value={form[k]} onChange={(e) => set(k, e.target.value)} />
                {err(k)}
              </div>
            ))}
          </div>
          {form.launch_date && form.start_date && form.launch_date < form.start_date && (
            <p className="text-xs text-amber-700">The launch date is before the start date.</p>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {([["max_sample_qty", "Max sample order qty"], ["min_sample_qty", "Min sample order qty"]] as const).map(([k, label]) => (
              <div key={k}>
                <Label htmlFor={`product-${k}`}>{label} <Optional /></Label>
                <Input id={`product-${k}`} type="number" min={0} step={1} value={form[k]} onChange={(e) => set(k, e.target.value)} />
                {err(k)}
              </div>
            ))}
          </div>
          <div>
            <Label htmlFor="product-description">Description <Optional /></Label>
            <Textarea id="product-description" rows={3} value={form.description} onChange={(e) => set("description", e.target.value)} />
            {err("description")}
          </div>
          {serverError && Object.keys(fieldErrors).length === 0 && <p className="text-xs text-destructive">{serverError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={!canSave || save.isPending}>
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
