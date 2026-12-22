import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { apiFetch } from "@/lib/api";

/** A product row as GET /api/products returns it (one row per product code). */
export interface ProductRow {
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
  status: "active" | "inactive";
}

/** The brand's product rows (active ones, plus `keepId` when it is inactive, so an older record still shows its product). */
export function useBrandProducts(brandId: number | null | undefined, keepId?: number | null) {
  const q = useQuery({
    queryKey: ["products-for-brand", brandId ?? null],
    queryFn: () => apiFetch<ProductRow[]>(`/api/products?brand_id=${brandId}&status=all`),
    enabled: Boolean(brandId),
    staleTime: 30_000,
  });
  const rows = useMemo(
    () => (q.data ?? []).filter((p) => p.status === "active" || (keepId != null && p.id === keepId)),
    [q.data, keepId],
  );
  return { rows, isLoading: Boolean(brandId) && q.isLoading, error: q.error as Error | null };
}

/** Distinct product names, in the order of the rows (the server orders by name then variant). */
export function productNames(rows: ProductRow[]): string[] {
  const seen = new Map<string, string>();
  for (const r of rows) {
    const key = r.name.trim().toLowerCase();
    if (!seen.has(key)) seen.set(key, r.name);
  }
  return [...seen.values()];
}

export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const variantLabel = (p: ProductRow) => (p.sku_variant ? `${p.sku_variant} (${p.code})` : p.code);

interface Props {
  brandId: number | null;
  /** The chosen product row id. */
  value: number | null;
  /** The chosen product NAME while no row is chosen yet (a name with several variant rows needs a second pick). */
  name: string;
  onChange: (next: { name: string; row: ProductRow | null }) => void;
  disabled?: boolean;
  required?: boolean;
  /** Label texts; the variant step only shows when the chosen name has more than one row. */
  productLabel?: string;
  variantLabelText?: string;
  showCode?: boolean;
  idPrefix?: string;
}

/**
 * Brand → Product (distinct names of the brand) → Variant (the rows of that name). With one row for the name the row is
 * chosen at once; with several the user picks the variant (AB, ABB ...). The chosen row's code is shown read-only.
 */
export function ProductVariantPicker({
  brandId, value, name, onChange, disabled, required, productLabel = "Product", variantLabelText = "Variant",
  showCode = true, idPrefix = "product",
}: Props) {
  const { rows, isLoading } = useBrandProducts(brandId, value);
  const names = useMemo(() => productNames(rows), [rows]);
  const selected = rows.find((r) => r.id === value) ?? null;
  const currentName = selected?.name ?? name;
  const variants = useMemo(() => rows.filter((r) => currentName && sameName(r.name, currentName)), [rows, currentName]);

  // A name with exactly one row needs no second step.
  useEffect(() => {
    if (!selected && currentName && variants.length === 1) onChange({ name: variants[0]!.name, row: variants[0]! });
  }, [selected, currentName, variants, onChange]);

  const star = required ? <span className="text-destructive"> *</span> : <span className="text-muted-foreground font-normal"> (optional)</span>;
  return (
    <div className="space-y-3">
      <div>
        <label className="text-xs font-medium" htmlFor={`${idPrefix}-name`}>{productLabel}{star}</label>
        <SearchableSelect
          id={`${idPrefix}-name`}
          value={currentName ? names.find((n) => sameName(n, currentName)) ?? "" : ""}
          onChange={(v) => onChange({ name: v, row: null })}
          options={names.map((n) => ({ value: n, label: n }))}
          placeholder={!brandId ? "Select a brand first" : isLoading ? "Loading products…" : names.length === 0 ? "No products for this brand" : "Select product…"}
          searchPlaceholder="Search product…"
          emptyLabel="No products found."
          noneLabel={required ? undefined : "No product"}
          disabled={disabled || !brandId || isLoading}
          triggerClassName="mt-1.5"
          data-testid={`${idPrefix}-name`}
        />
      </div>
      {currentName && variants.length > 1 && (
        <div>
          <label className="text-xs font-medium" htmlFor={`${idPrefix}-variant`}>{variantLabelText}<span className="text-destructive"> *</span></label>
          <SearchableSelect
            id={`${idPrefix}-variant`}
            value={selected ? String(selected.id) : ""}
            onChange={(v) => {
              const row = variants.find((r) => String(r.id) === v) ?? null;
              onChange({ name: row?.name ?? currentName, row });
            }}
            options={variants.map((r) => ({ value: String(r.id), label: variantLabel(r) }))}
            placeholder="Select variant…"
            searchPlaceholder="Search variant…"
            emptyLabel="No variants."
            disabled={disabled}
            triggerClassName="mt-1.5"
            data-testid={`${idPrefix}-variant`}
          />
        </div>
      )}
      {showCode && selected && (
        <div>
          <label className="text-xs font-medium">Product code</label>
          <Input value={selected.code} readOnly className="mt-1.5 font-mono bg-muted/40" data-testid={`${idPrefix}-code`} />
        </div>
      )}
    </div>
  );
}
