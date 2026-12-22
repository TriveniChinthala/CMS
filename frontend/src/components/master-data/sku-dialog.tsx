import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { SkuCodeTypeBadge, type SkuCodeMode } from "@/components/sku-code-type-badge";
import { ProductVariantPicker, type ProductRow } from "@/components/products/product-variant-picker";
import { useSkuTemplates } from "@/pages/admin/reference/sku-shared";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

// The create / edit dialog of Reference Data > SKUs. Shared by that screen and the Master Data hub.
//
// A System SKU's code is built from brand + strength + pack size + dosage form (as always); a Custom SKU's code is
// generated once by the server from a SKU code template, the brand and the SKU variant label typed here ({BRAND:3}-{SKU},
// {BRAND:3}-{SEQ:4} ...). The variant is the SKU's own (a system SKU may carry one as a label). While the tenant's
// product master is on (platform admin), either kind may also be linked to a product of its brand; the link never takes
// part in the code, and the picker is not shown while the product master is off. A SKU that documents or Approved Email
// templates use keeps its code and identity: only its label and active flag change.

export interface SkuUsage { documents: number; emailTemplates: number; total: number }
export interface Sku {
  id: number;
  brand_id: number;
  brand_name: string | null;
  code: string;
  label: string;
  strength: string | null;
  dosage_form: string | null;
  pack_size: string | null;
  is_active: number;
  usage_count: number;
  usage: SkuUsage;
  created_at: string;
  code_mode: SkuCodeMode;
  product_id: number | null;
  product_name: string | null;
  product_code: string | null;
  sku_variant: string | null;
  sku_template_id: number | null;
  template_name: string | null;
  template_snapshot: string | null;
}

interface Brand { id: number; name: string; status?: string }

interface SkuFormState {
  code_mode: SkuCodeMode;
  brand_id: string;
  label: string;
  strength: string;
  dosage_form: string;
  pack_size: string;
  is_active: boolean;
  product_name: string;
  product_id: number | null;
  template_id: string;
  sku_variant: string;
}

const blankForm: SkuFormState = {
  code_mode: "system", brand_id: "", label: "", strength: "", dosage_form: "", pack_size: "", is_active: true,
  product_name: "", product_id: null, template_id: "", sku_variant: "",
};

interface PreviewAnswer {
  ok: boolean;
  code?: string;
  exists?: boolean;
  label?: string;
  message?: string;
  fields?: Record<string, string>;
}

function previewSkuCode(brandName: string, strength: string, packSize: string, dosageForm: string): string {
  const brand = brandName.replace(/[^a-zA-Z0-9]/g, "").slice(0, 3).toUpperCase();
  const strengthPart = strength.match(/\d+(?:\.\d+)?/)?.[0]
    ?? strength.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12).toUpperCase();
  const pack = packSize.match(/\d+/)?.[0] ?? "";
  const dosageInitial = dosageForm.trim().charAt(0).toUpperCase();
  return brand && strengthPart && pack && dosageInitial
    ? `${brand}-${strengthPart}-${pack.padStart(2, "0")}${dosageInitial}`
    : "";
}

export function usageText(u: SkuUsage | undefined, count: number): string {
  if (!u) return `${count} record(s)`;
  const parts: string[] = [];
  if (u.documents) parts.push(`${u.documents} document${u.documents === 1 ? "" : "s"}`);
  if (u.emailTemplates) parts.push(`${u.emailTemplates} email template${u.emailTemplates === 1 ? "" : "s"}`);
  return parts.join(" and ");
}

const Field = ({ label, required, optional, children }: { label: string; required?: boolean; optional?: boolean; children: React.ReactNode }) => (
  <div>
    <label className="text-xs font-medium">
      {label}
      {required && <span className="text-destructive"> *</span>}
      {optional && <span className="text-muted-foreground font-normal"> (optional)</span>}
    </label>
    {children}
  </div>
);

export interface SkuDefaults {
  brand_id?: number | null;
  /** The product row (its id) and its name, as ProductVariantPicker holds them (product master on). */
  product_id?: number | null;
  product_name?: string | null;
}
export interface SkuLocks { brand?: boolean; product?: boolean }

function initialForm(defaults?: SkuDefaults): SkuFormState {
  return {
    ...blankForm,
    brand_id: defaults?.brand_id ? String(defaults.brand_id) : "",
    product_id: defaults?.product_id ?? null,
    product_name: defaults?.product_name ?? "",
  };
}

export interface SkuDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The SKU being edited; null/undefined = create. */
  editing?: Sku | null;
  /** Called after a successful save, after the dialog has closed itself and refreshed the list. */
  onSaved?: () => void;
  /** Values a new SKU starts with (the hub's "Add SKU" gives its brand, and its product while the product master is on). */
  defaults?: SkuDefaults;
  /** Keep the brand or the product as given in `defaults`: it cannot be changed. */
  lock?: SkuLocks;
}

export function SkuDialog({ open, onOpenChange, editing = null, onSaved, defaults, lock }: SkuDialogProps) {
  const qc = useQueryClient();
  const productsOn = useProductsEnabled();
  const [form, setForm] = useState<SkuFormState>(blankForm);
  const [error, setError] = useState<string | null>(null);

  const { data: allBrands = [] } = useQuery({
    queryKey: ["admin-brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });
  // An inactive brand is not offered for a new SKU; the brand an existing SKU already has stays.
  const brands = useMemo(() => activeOnly(allBrands, [editing?.brand_id, form.brand_id]), [allBrands, editing, form.brand_id]);
  const templatesQ = useSkuTemplates();
  // A template from the earlier design (naming a product) is listed with its problems and cannot make a SKU until edited.
  const activeTemplates = useMemo(
    () => (templatesQ.data?.rows ?? []).filter((t) => t.is_active && (t.problems?.length ?? 0) === 0),
    [templatesQ.data],
  );
  const customAvailable = activeTemplates.length > 0;

  useEffect(() => {
    if (open) {
      setForm(editing ? {
        code_mode: editing.code_mode,
        brand_id: String(editing.brand_id),
        label: editing.label,
        strength: editing.strength ?? "",
        dosage_form: editing.dosage_form ?? "",
        pack_size: editing.pack_size ?? "",
        is_active: editing.is_active === 1,
        product_name: editing.product_name ?? "",
        product_id: editing.product_id,
        template_id: editing.sku_template_id ? String(editing.sku_template_id) : "",
        sku_variant: editing.sku_variant ?? "",
      } : initialForm(defaults));
      setError(null);
    }
  }, [open, editing]);

  const isCustom = form.code_mode === "custom";
  const used = Boolean(editing && editing.usage_count > 0);
  const identityLocked = Boolean(editing && (editing.code_mode === "custom" || used));
  const productLocked = Boolean(editing && (editing.code_mode === "custom" || (used && editing.product_id != null)));
  // A brand or product given by the hub is fixed while creating; an existing SKU follows the rules above.
  const fixed = (k: keyof SkuLocks) => Boolean(lock?.[k] && !editing);

  // The chosen template uses {SKU}: the variant label is required then.
  const selectedTemplate = activeTemplates.find((t) => String(t.id) === form.template_id);
  const variantNeeded = isCustom && Boolean(selectedTemplate && /\{SKU\}/i.test(selectedTemplate.template_string));
  // The Code field of a new Custom SKU fills live from the server's preview; the server makes the real code on Create.
  const previewInput = isCustom && !editing && form.brand_id && form.template_id && (!variantNeeded || form.sku_variant.trim())
    ? {
        brand_id: Number(form.brand_id), template_id: Number(form.template_id), sku_variant: form.sku_variant.trim() || null,
        ...(productsOn && form.product_id ? { product_id: form.product_id } : {}),
      }
    : null;
  const previewQ = useQuery({
    queryKey: ["sku-code-preview", previewInput],
    queryFn: () => apiPost<PreviewAnswer>("/api/admin/reference/skus/preview-code", previewInput),
    enabled: Boolean(previewInput),
  });
  const preview = previewInput ? previewQ.data : undefined;

  const save = useMutation({
    mutationFn: () => {
      if (editing?.code_mode === "custom") {
        return apiPut(`/api/admin/reference/skus/${editing.id}`, { label: form.label, is_active: form.is_active });
      }
      // The product link is sent only while the product master is on; off, the server ignores it anyway.
      const productLink = productsOn ? { product_id: form.product_id } : {};
      if (isCustom) {
        return apiPost("/api/admin/reference/skus", {
          code_mode: "custom",
          brand_id: Number(form.brand_id),
          template_id: Number(form.template_id),
          sku_variant: form.sku_variant.trim() || null,
          label: form.label.trim() || undefined,
          is_active: form.is_active,
          ...productLink,
        });
      }
      const payload = {
        brand_id: Number(form.brand_id),
        label: form.label,
        strength: form.strength,
        dosage_form: form.dosage_form,
        pack_size: form.pack_size,
        is_active: form.is_active,
        sku_variant: form.sku_variant.trim() || null,
        ...productLink,
      };
      return editing
        ? apiPut(`/api/admin/reference/skus/${editing.id}`, payload)
        : apiPost("/api/admin/reference/skus", payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-skus"] });
      void qc.invalidateQueries({ queryKey: ["admin", "sku-templates"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) => setError(e.message),
  });

  const onProductChange = useCallback(
    (next: { name: string; row: ProductRow | null }) =>
      setForm((f) => ({ ...f, product_name: next.name, product_id: next.row?.id ?? null })),
    [],
  );

  const selectedBrand = brands.find((brand) => String(brand.id) === form.brand_id);
  const systemCode = previewSkuCode(selectedBrand?.name ?? "", form.strength, form.pack_size, form.dosage_form);
  const canSave = editing?.code_mode === "custom"
    ? true
    : isCustom
      ? Boolean(form.brand_id && form.template_id && (!variantNeeded || form.sku_variant.trim()) && preview?.ok && !preview.exists)
      : Boolean(form.brand_id && form.label.trim() && form.strength.trim() && form.dosage_form.trim() && form.pack_size.trim());

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {editing ? `Edit SKU - ${editing.code}` : "New SKU"}
            {editing && <SkuCodeTypeBadge mode={editing.code_mode} />}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-5">
          {!editing && customAvailable && (
            <div className="inline-flex rounded-md border border-border p-0.5" role="radiogroup" aria-label="Code type">
              {(["system", "custom"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={form.code_mode === m}
                  onClick={() => setForm((f) => ({
                      ...blankForm,
                      brand_id: f.brand_id,
                      code_mode: m,
                      ...(lock?.product ? { product_name: f.product_name, product_id: f.product_id } : {}),
                    }))}
                  className={`px-3 py-1 text-xs rounded ${form.code_mode === m ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                  data-testid={`sku-mode-${m}`}
                >
                  {m === "system" ? "System" : "Custom"}
                </button>
              ))}
            </div>
          )}

          {used && (
            <p className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <Lock className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              Used by {usageText(editing!.usage, editing!.usage_count)}: its code and identity are locked. You can change its label and deactivate it.
            </p>
          )}

          <Field label="Brand" required>
            <SearchableSelect
              value={form.brand_id}
              onChange={(brand_id) => setForm((f) => ({ ...f, brand_id, product_name: "", product_id: null }))}
              options={brands.map((b) => ({ value: String(b.id), label: b.name }))}
              placeholder="Select brand…"
              searchPlaceholder="Search brand…"
              emptyLabel="No brands found."
              triggerClassName="mt-1.5"
              disabled={identityLocked || fixed("brand")}
            />
          </Field>

          {isCustom ? (
            <>
              <Field label="SKU code template" required>
                {editing ? (
                  <Input readOnly value={`${editing.template_name ?? "-"}${editing.template_snapshot ? `  (${editing.template_snapshot})` : ""}`} className="mt-1.5 font-mono bg-muted/40" />
                ) : (
                  <SearchableSelect
                    value={form.template_id}
                    onChange={(template_id) => setForm((f) => ({ ...f, template_id }))}
                    options={activeTemplates.map((t) => ({ value: String(t.id), label: `${t.name} — ${t.template_string}` }))}
                    placeholder="Select template…"
                    searchPlaceholder="Search template…"
                    emptyLabel="No active templates."
                    triggerClassName="mt-1.5"
                  />
                )}
              </Field>
              <Field label="SKU variant" required={variantNeeded} optional={!variantNeeded}>
                <Input
                  value={form.sku_variant}
                  disabled={Boolean(editing)}
                  onChange={(e) => setForm((f) => ({ ...f, sku_variant: e.target.value }))}
                  placeholder="e.g. AB, ABB, B"
                  maxLength={20}
                  className="mt-1.5"
                  data-testid="sku-variant"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {editing ? "Part of the code; it never changes." : variantNeeded ? "The template uses {SKU}: this label goes into the code." : "A short label for the pack (AB, ABB, B ...)."}
                </p>
              </Field>
              <Field label="Label" optional>
                <Input
                  value={form.label}
                  onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder={preview?.label || "<brand> - <variant>"}
                  className="mt-1.5"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="Label" required>
                <Input
                  value={form.label}
                  onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder="e.g. Emrok 500 mg Tablet"
                  className="mt-1.5"
                />
              </Field>
              <Field label="SKU variant" optional>
                <Input
                  value={form.sku_variant}
                  onChange={(e) => setForm((f) => ({ ...f, sku_variant: e.target.value }))}
                  placeholder="e.g. AB, ABB, B"
                  maxLength={20}
                  className="mt-1.5"
                  data-testid="sku-variant"
                />
              </Field>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Field label="Strength" required>
                  <Input value={form.strength} disabled={identityLocked} onChange={(e) => setForm((f) => ({ ...f, strength: e.target.value }))} placeholder="500 mg" className="mt-1.5" />
                </Field>
                <Field label="Dosage form" required>
                  <Input value={form.dosage_form} disabled={identityLocked} onChange={(e) => setForm((f) => ({ ...f, dosage_form: e.target.value }))} placeholder="Tablet" className="mt-1.5" />
                </Field>
                <Field label="Pack size" required>
                  <Input value={form.pack_size} disabled={identityLocked} onChange={(e) => setForm((f) => ({ ...f, pack_size: e.target.value }))} placeholder="4 tablets" className="mt-1.5" />
                </Field>
              </div>
            </>
          )}

          {productsOn && (
            <ProductVariantPicker
              brandId={form.brand_id ? Number(form.brand_id) : null}
              value={form.product_id}
              name={form.product_name}
              onChange={onProductChange}
              required={false}
              disabled={productLocked || fixed("product")}
              idPrefix="sku-product"
            />
          )}

          <div>
            <label className="text-xs font-medium">Code</label>
            <Input
              value={
                editing
                  ? (editing.code_mode === "system" && !used ? systemCode || editing.code : editing.code)
                  : isCustom ? (preview?.ok ? preview.code ?? "" : "") : systemCode
              }
              readOnly
              placeholder={isCustom ? "Generated from the template when brand, template and variant are chosen" : "Auto-generated from SKU details"}
              className="mt-1.5 font-mono bg-muted/40"
              data-testid="sku-code"
            />
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              {editing
                ? editing.code_mode === "custom"
                  ? "Generated once from its template; it never changes."
                  : used
                    ? "Locked: the SKU is in use."
                    : "Updates when Brand, Strength, Pack size or Dosage form change."
                : isCustom
                  ? previewQ.isFetching
                    ? "Checking…"
                    : preview && !preview.ok
                      ? <span className="text-destructive">{preview.message}</span>
                      : preview?.exists
                        ? <span className="text-destructive">This code already exists.</span>
                        : "The server makes the code when you create the SKU."
                  : "Generated automatically from Brand + Strength + Pack size + Dosage form"}
            </p>
          </div>

          <div className="flex items-center gap-3 pt-1">
            <Switch checked={form.is_active} onCheckedChange={(v) => setForm((f) => ({ ...f, is_active: v }))} id="is_active" />
            <label htmlFor="is_active" className="text-sm cursor-pointer">
              Active{" "}
              <span className="text-xs text-muted-foreground">- inactive SKUs are hidden from pickers but kept for history</span>
            </label>
          </div>

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => save.mutate()} disabled={!canSave || save.isPending}>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
