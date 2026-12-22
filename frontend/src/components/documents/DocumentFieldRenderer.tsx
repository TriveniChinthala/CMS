/**
 * Dynamic document-field renderer — the per-object-type fields of the
 * document create form (brand / molecule / therapy area pickers, SKU,
 * indications, countries, languages, selects, text, dates).
 *
 * Extracted verbatim from pages/documents/new.tsx so the single-document
 * wizard and the multi-file upload grid render, filter and validate the SAME
 * fields in the same way. Behaviour is unchanged; only the location moved.
 */
import { useEffect, useState } from "react";
import { sameCountryCode } from "@/lib/iso-countries";
import { Link } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { SkuCodeTypeBadge } from "@/components/sku-code-type-badge";

export interface PickerOption { value: string | number; label: string; extra?: Record<string, unknown> }
export interface FieldDef {
  id: number; name: string; slug: string; field_type: string;
  required: boolean; order_index: number;
  config: Record<string, unknown>;
  options?: PickerOption[];
}
export const UNSUPPORTED_TYPES = new Set([
  "claim_reference", "pi_section_picker", "file_upload", "lookup",
]);

// Pickers whose options are sourced from a tenant reference table - for the
// empty-state link.
export const PICKER_REF_LINKS: Record<string, { label: string; href: string }> = {
  brand_picker:              { label: "brands",         href: "/app/admin/reference/brands" },
  molecule_picker:           { label: "molecules",      href: "/app/admin/reference/molecules" },
  therapy_area_picker:       { label: "therapy areas",  href: "/app/admin/reference/therapy-areas" },
  therapy_area_multi_picker: { label: "therapy areas",  href: "/app/admin/reference/therapy-areas" },
  country_picker:            { label: "countries",      href: "/app/admin/reference/countries" },
  country_multi_picker:      { label: "countries",      href: "/app/admin/reference/countries" },
  language_picker:           { label: "languages",      href: "/app/admin/reference/languages" },
};

export function fieldRequiredErrorMessage(f: FieldDef): string {
  if (f.field_type === "therapy_area_picker" || f.field_type === "therapy_area_multi_picker") {
    return "Please select a Therapy Area.";
  }
  if (f.field_type === "molecule_picker") return "Please select a Molecule.";
  if (f.field_type === "brand_picker") return "Please select a Brand.";
  if (f.field_type === "product_picker") return "Please select a Product.";
  return `${f.name} is required`;
}

/**
 * Required-field errors for the dynamic fields, keyed by field slug — the rule
 * the wizard's validateDocumentForm applies (unsupported types are skipped;
 * null, "" and [] count as empty).
 */
export function validateDynamicFields(
  fields: FieldDef[],
  values: Record<string, unknown>,
): Record<string, string> {
  const errs: Record<string, string> = {};
  for (const f of fields) {
    if (UNSUPPORTED_TYPES.has(f.field_type)) continue;
    if (!f.required) continue;
    const v = values[f.slug];
    const empty = v == null || v === "" || (Array.isArray(v) && v.length === 0);
    if (empty) errs[f.slug] = fieldRequiredErrorMessage(f);
  }
  return errs;
}

export function renderReviewValue(f: FieldDef, value: unknown): string {
  if (value == null || value === "") return "-";
  if (Array.isArray(value)) {
    if (value.length === 0) return "-";
    return value.map((v) => labelForOption(f, v)).join(", ");
  }
  return labelForOption(f, value);
}

export function labelForOption(f: FieldDef, raw: unknown): string {
  if (!f.options) return String(raw);
  const isCountry = f.field_type === "country_picker" || f.field_type === "country_multi_picker";
  const found = f.options.find((o) => String(o.value) === String(raw))
    ?? (isCountry ? f.options.find((o) => sameCountryCode(o.value, raw)) : undefined);
  return found ? found.label : String(raw);
}

/** Collect selected country codes from any country_picker / country_multi_picker field. */
export function selectedCountryCodes(
  allValues: Record<string, unknown> | undefined,
  allFields: FieldDef[] | undefined,
): string[] {
  const codes: string[] = [];
  const push = (raw: unknown) => {
    if (Array.isArray(raw)) {
      for (const c of raw) {
        if (c != null && c !== "") codes.push(String(c));
      }
    } else if (raw != null && raw !== "") {
      codes.push(String(raw));
    }
  };
  if (allFields?.length) {
    for (const f of allFields) {
      if (f.field_type === "country_picker" || f.field_type === "country_multi_picker") {
        push(allValues?.[f.slug]);
      }
    }
  } else {
    push(allValues?.["country"]);
  }
  return [...new Set(codes)];
}

/** Match language countries_json codes to selected country codes (exact or ISO-2↔ISO-3 prefix). */
export function countryCodeMatches(selected: string[], langCountries: string[]): boolean {
  const sel = selected.map((c) => c.trim().toUpperCase());
  return langCountries.some((lc) => {
    const L = String(lc).trim().toUpperCase();
    return sel.some((s) => {
      if (s === L) return true;
      if (s.length === 2 && L.length === 3 && L.startsWith(s)) return true;
      if (L.length === 2 && s.length === 3 && s.startsWith(L)) return true;
      return false;
    });
  });
}

export function FieldRenderer({ field, value, error, onChange, allValues, allFields }: {
  field: FieldDef; value: unknown; error?: string; onChange: (v: unknown) => void;
  allValues?: Record<string, unknown>;
  allFields?: FieldDef[];
}) {
  if (UNSUPPORTED_TYPES.has(field.field_type)) {
    return (
      <div className="space-y-1.5">
        <Label>{field.name}</Label>
        <div className="text-sm text-muted-foreground italic border border-dashed rounded p-3">
          {labelForType(field.field_type)} fields are available at Step 12+.
        </div>
      </div>
    );
  }

  // Empty-state for tenant-data pickers.
  const refLink = PICKER_REF_LINKS[field.field_type];
  if (refLink && (field.options ?? []).length === 0) {
    return (
      <div className="space-y-1.5">
        <Label>{field.name} {field.required && <span className="text-red-600">*</span>}</Label>
        <div className="text-sm border border-dashed rounded p-3 flex items-center justify-between bg-muted/40">
          <span>No {refLink.label} configured.</span>
          <Link to={refLink.href} className="inline-flex items-center gap-1 text-xs underline text-primary">
            Add via Reference Data <ExternalLink className="h-3 w-3" />
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <Label htmlFor={`f-${field.slug}`}>
        {field.name} {field.required && <span className="text-red-600">*</span>}
      </Label>
      <FieldInput field={field} value={value} onChange={onChange} allValues={allValues} allFields={allFields} />
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

export function FieldInput({ field, value, onChange, allValues, allFields }: {
  field: FieldDef; value: unknown; onChange: (v: unknown) => void;
  allValues?: Record<string, unknown>;
  allFields?: FieldDef[];
}) {
  const id = `f-${field.slug}`;
  switch (field.field_type) {
    case "text":
      return <Input id={id} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} maxLength={(field.config as { maxLength?: number }).maxLength} />;
    case "long_text":
      return <Textarea id={id} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} maxLength={(field.config as { maxLength?: number }).maxLength} rows={4} />;
    case "number":
      return <Input id={id} type="number" value={(value as string | number | undefined) ?? ""}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        step={(field.config as { step?: number }).step ?? 1}
        min={(field.config as { min?: number | null }).min ?? undefined}
        max={(field.config as { max?: number | null }).max ?? undefined}
      />;
    case "date":
      return <Input id={id} type="date" value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} />;
    case "single_select":
    case "brand_picker":
    case "molecule_picker":
    case "therapy_area_picker":
    case "country_picker":
    case "user_picker":
    case "role_picker":
    case "audience_picker":
    case "channel_picker": {
      const opts = field.options ?? [];
      let v = value == null ? "" : String(value);
      // M13 — a document stored as "IN" shows (and re-saves) the "IND" option.
      if (field.field_type === "country_picker" && v !== "" && !opts.some((o) => String(o.value) === v)) {
        const same = opts.find((o) => sameCountryCode(o.value, v));
        if (same) v = String(same.value);
      }
      return (
        <Select value={v} onValueChange={(s) => {
          // Preserve number type for numeric ids.
          const orig = opts.find((o) => String(o.value) === s);
          onChange(orig ? orig.value : s);
        }}>
          <SelectTrigger id={id}><SelectValue placeholder={opts.length === 0 ? "No options available" : "Select…"} /></SelectTrigger>
          <SelectContent>
            {opts.map((o) => {
              const parentId = (o.extra as { parent_id?: number | null } | undefined)?.parent_id ?? null;
              return (
                <SelectItem key={String(o.value)} value={String(o.value)}>
                  <span style={{ paddingLeft: parentId ? 12 : 0 }}>{o.label}</span>
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      );
    }
    case "product_picker": {
      // The document forms render this field inside RelationalReferenceFields (Brand → Product → Variant). This plain
      // list of the brand's active product rows is the fallback for any other surface that renders fields one by one.
      const selBrandRaw = allFields?.find((f) => f.field_type === "brand_picker");
      const selBrand = selBrandRaw ? allValues?.[selBrandRaw.slug] : undefined;
      const brandNum = selBrand == null || selBrand === "" ? null : Number(selBrand);
      const opts = (field.options ?? []).filter((o) => {
        const x = (o.extra ?? {}) as { brand_id?: number; status?: string };
        return (brandNum == null || x.brand_id === brandNum) && (x.status === "active" || String(o.value) === String(value));
      });
      return (
        <Select value={value == null ? "" : String(value)} onValueChange={(s) => onChange(s ? Number(s) : null)} disabled={brandNum == null}>
          <SelectTrigger id={id}><SelectValue placeholder={brandNum == null ? "Select a Brand first" : opts.length === 0 ? "No products for this brand" : "Select…"} /></SelectTrigger>
          <SelectContent>
            {opts.map((o) => <SelectItem key={String(o.value)} value={String(o.value)}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>
      );
    }
    case "sku_picker": {
      // Step 26b: multi-select sourced from `skus`. Each option carries
      // `brand_id` in extra; filter by the form's currently-selected brand
      // (slug "brand") so the checklist only shows SKUs for the picked brand.
      // Disabled with helper text when no brand is selected yet. Stored as
      // number[] (matches indication_picker pattern but with numeric ids).
      const allOpts = field.options ?? [];
      const selBrand = allValues?.["brand"];
      const selBrandId = typeof selBrand === "number" ? selBrand
        : typeof selBrand === "string" && selBrand !== "" ? Number(selBrand)
        : null;
      const brandOpts = selBrandId == null
        ? []
        : allOpts.filter((o) => {
            const bid = (o.extra as { brand_id?: number } | undefined)?.brand_id;
            return bid == null || bid === selBrandId;
          });
      // Content types with a Product field (added by an administrator): the list narrows to the SKUs of the chosen
      // product NAME (every variant) plus older SKUs with no product, the chosen variant's SKU is preselected, and each
      // option shows a System / Custom badge. Without the field nothing below changes the list.
      const productField = allFields?.find((f) => f.field_type === "product_picker");
      const productRaw = productField ? allValues?.[productField.slug] : undefined;
      const productId = productRaw == null || productRaw === "" ? null : Number(Array.isArray(productRaw) ? productRaw[0] : productRaw);
      const productOpt = productId != null ? productField?.options?.find((o) => Number(o.value) === productId) : undefined;
      const productName = typeof productOpt?.extra?.name === "string" ? productOpt.extra.name.trim().toLowerCase() : null;
      const skuExtra = (o: PickerOption) => (o.extra ?? {}) as { product_id?: number | null; product_name?: string | null; code_mode?: string };
      // A required Product field with no product chosen yet: the SKUs are the product's, so none are offered until it is
      // (and a SKU left over from another brand or product is dropped by the effects below).
      const awaitingProduct = Boolean(productField?.required && productId == null);
      const productOpts = awaitingProduct
        ? []
        : productField && productName
          ? brandOpts.filter((o) => {
              const x = skuExtra(o);
              return x.product_id == null || (x.product_name ?? "").trim().toLowerCase() === productName;
            })
          : brandOpts;
      const [modeFilter, setModeFilter] = useState<"all" | "system" | "custom">("all");
      const kinds = new Set(productOpts.map((o) => (skuExtra(o).code_mode === "custom" ? "custom" : "system")));
      const showModeFilter = Boolean(productField) && kinds.size > 1;
      const opts = showModeFilter && modeFilter !== "all"
        ? productOpts.filter((o) => (skuExtra(o).code_mode === "custom" ? "custom" : "system") === modeFilter)
        : productOpts;
      // Back-compat: accept scalar from legacy data, coerce to array.
      const arr: Array<string | number> = Array.isArray(value)
        ? (value as Array<string | number>)
        : value == null || value === "" ? [] : [value as string | number];
      // Prune already-selected SKUs that no longer belong to the chosen brand (or product name).
      const allowedKeys = new Set(productOpts.map((o) => String(o.value)));
      const pruned = arr.filter((x) => allowedKeys.has(String(x)));
      useEffect(() => {
        if (selBrandId == null) {
          if (arr.length > 0) onChange([]);
        } else if (pruned.length !== arr.length) {
          onChange(pruned);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [selBrandId]);
      useEffect(() => {
        if (!productField || selBrandId == null) return;
        if (productId == null) {
          if (pruned.length !== arr.length) onChange(pruned);
          return;
        }
        // The chosen variant's SKU is preselected; with only one SKU on offer, that one.
        const own = productOpts.filter((o) => Number(skuExtra(o).product_id) === productId).map((o) => o.value);
        const pick = own.length > 0 ? own : productOpts.length === 1 ? [productOpts[0]!.value] : [];
        const next = [...pruned];
        for (const v of pick) if (!next.some((x) => String(x) === String(v))) next.push(v);
        if (next.length !== arr.length || next.some((x, i) => String(x) !== String(arr[i]))) onChange(next);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [productField?.slug, selBrandId, productId, productOpts.length]);
      if (selBrandId == null) {
        return (
          <div className="text-sm text-muted-foreground italic border border-dashed rounded p-3">
            Pick a brand above to enable SKU selection.
          </div>
        );
      }
      if (awaitingProduct) {
        return (
          <div className="text-sm text-muted-foreground italic border border-dashed rounded p-3" data-testid="sku-awaiting-product">
            Choose the product (and its variant) above to see its SKUs.
          </div>
        );
      }
      if (productOpts.length === 0) {
        return (
          <div className="text-sm text-muted-foreground italic border border-dashed rounded p-3">
            {productField && productName ? "No SKUs configured for the selected product." : "No SKUs configured for the selected brand."}
          </div>
        );
      }
      return (
        <div className="space-y-1.5">
          {showModeFilter && (
            <div className="inline-flex rounded-md border border-border p-0.5 text-xs" role="radiogroup" aria-label="SKU code type" data-testid="sku-mode-filter">
              {(["system", "custom", "all"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={modeFilter === m}
                  onClick={() => setModeFilter(m)}
                  className={`px-2.5 py-0.5 rounded ${modeFilter === m ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                >
                  {m === "system" ? "System" : m === "custom" ? "Custom" : "All"}
                </button>
              ))}
            </div>
          )}
          <div className="border rounded-md p-2 space-y-1 max-h-48 overflow-y-auto">
            {opts.map((o) => {
              const checked = arr.some((x) => String(x) === String(o.value));
              const code = (o.extra as { code?: string } | undefined)?.code;
              return (
                <label key={String(o.value)} className="flex items-center gap-2 text-sm cursor-pointer">
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(c) => {
                      if (c) onChange([...arr, o.value]);
                      else onChange(arr.filter((x) => String(x) !== String(o.value)));
                    }}
                  />
                  {code ? (
                    <span><span className="font-mono text-xs text-muted-foreground mr-2">{code}</span>{o.label}</span>
                  ) : o.label}
                  {productField && <SkuCodeTypeBadge mode={skuExtra(o).code_mode === "custom" ? "custom" : "system"} />}
                </label>
              );
            })}
          </div>
        </div>
      );
    }
    case "indication_picker": {
      // Step 20: multi-select sourced from `indications`. Each option carries
      // `molecule_id` in extra; filter by the form's currently-selected
      // molecule (slug "molecule") so reviewers only see indications relevant
      // to the doc's molecule. When no molecule is picked yet, show all.
      const allOpts = field.options ?? [];
      const selMol = allValues?.["molecule"];
      const selMolId = typeof selMol === "number" ? selMol
        : typeof selMol === "string" && selMol !== "" ? Number(selMol)
        : null;
      const molOpts = selMolId == null
        ? allOpts
        : allOpts.filter((o) => {
            const mid = (o.extra as { molecule_id?: number } | undefined)?.molecule_id;
            return mid == null || mid === selMolId;
          });
      // Indication codes are unique per molecule, not globally (e.g. "t2dm"
      // exists once per molecule). Selection is stored by code, so collapse
      // repeats to one row - otherwise the same indication renders several
      // times and every copy toggles together.
      const opts = Array.from(
        new Map(molOpts.map((o) => [String(o.value), o])).values(),
      );
      const arr = Array.isArray(value) ? (value as Array<string | number>) : [];
      // Architect-fix: when molecule changes, prune already-selected indications
      // that are no longer in the filtered option set so we never submit hidden
      // (stale) values from a previously-selected molecule.
      const allowedKeys = new Set(opts.map((o) => String(o.value)));
      const pruned = arr.filter((x) => allowedKeys.has(String(x)));
      useEffect(() => {
        if (selMolId == null) return;
        if (pruned.length !== arr.length) onChange(pruned);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [selMolId]);
      return (
        <div>
          {selMolId == null && allOpts.length > 0 && (
            <p className="text-xs text-muted-foreground mb-1">
              Pick a molecule above to narrow this list.
            </p>
          )}
          <div className="border rounded-md p-2 space-y-1 max-h-48 overflow-y-auto">
            {opts.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {allOpts.length === 0 ? "No indications configured." : "No indications for the selected molecule."}
              </p>
            )}
            {opts.map((o) => {
              const checked = arr.some((x) => String(x) === String(o.value));
              return (
                <label key={String(o.value)} className="flex items-center gap-2 text-sm cursor-pointer">
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(c) => {
                      if (c) onChange([...arr, o.value]);
                      else onChange(arr.filter((x) => String(x) !== String(o.value)));
                    }}
                  />
                  {o.label}
                </label>
              );
            })}
          </div>
        </div>
      );
    }
    case "therapy_area_multi_picker": {
      const opts = field.options ?? [];
      const arr: Array<string | number> = Array.isArray(value) ? (value as Array<string | number>) : [];
      return (
        <div className="border rounded-md p-2 space-y-1 max-h-48 overflow-y-auto">
          {opts.length === 0 && (
            <p className="text-xs text-muted-foreground">No therapy areas configured.</p>
          )}
          {opts.map((o) => {
            const checked = arr.some((x) => String(x) === String(o.value));
            const parentId = (o.extra as { parent_id?: number | null } | undefined)?.parent_id ?? null;
            return (
              <label key={String(o.value)} className="flex items-center gap-2 text-sm cursor-pointer" style={{ paddingLeft: parentId ? 12 : 0 }}>
                <Checkbox
                  checked={checked}
                  onCheckedChange={(c) => {
                    if (c) onChange([...arr, o.value]);
                    else onChange(arr.filter((x) => String(x) !== String(o.value)));
                  }}
                />
                {o.label}
              </label>
            );
          })}
        </div>
      );
    }
    case "country_multi_picker": {
      const opts = field.options ?? [];
      const arr: Array<string | number> = Array.isArray(value) ? (value as Array<string | number>) : [];
      return (
        <div className="border rounded-md p-2 space-y-1 max-h-48 overflow-y-auto">
          {opts.length === 0 && (
            <p className="text-xs text-muted-foreground">No countries configured.</p>
          )}
          {opts.map((o) => {
            // M13 — stored alpha-2 codes tick (and are replaced by) the canonical option.
            const checked = arr.some((x) => String(x) === String(o.value) || sameCountryCode(x, o.value));
            return (
              <label key={String(o.value)} className="flex items-center gap-2 text-sm cursor-pointer">
                <Checkbox
                  checked={checked}
                  onCheckedChange={(c) => {
                    const rest = arr.filter((x) => String(x) !== String(o.value) && !sameCountryCode(x, o.value));
                    onChange(c ? [...rest, o.value] : rest);
                  }}
                />
                {o.label}
              </label>
            );
          })}
        </div>
      );
    }
    case "language_picker": {
      // Filter: always show common languages. Show country-specific languages
      // only when a matching country is selected (any country_*_picker field).
      const allOpts = field.options ?? [];
      const selCountryCodes = selectedCountryCodes(allValues, allFields);
      const opts = allOpts.filter((o) => {
        const assoc = (o.extra as { country_association?: string } | undefined)?.country_association;
        if (assoc !== "country-specific") return true; // common → always show
        if (selCountryCodes.length === 0) return false;
        const countries = (o.extra as { countries?: string[] } | undefined)?.countries ?? [];
        return countryCodeMatches(selCountryCodes, countries);
      });
      const arr: Array<string | number> = Array.isArray(value) ? (value as Array<string | number>) : [];
      // Only render checkboxes for slugs that are currently visible - hidden
      // slugs stay in the value silently until the user actively deselects them
      // or the country choice is widened again. The server validates slugs
      // against active tenant languages at save time.
      return (
        <div>
          {selCountryCodes.length === 0 && allOpts.some((o) => {
            const assoc = (o.extra as { country_association?: string } | undefined)?.country_association;
            return assoc === "country-specific";
          }) && (
            <p className="text-xs text-muted-foreground mb-1">
              Pick a country above to reveal country-specific languages.
            </p>
          )}
          <div className="border rounded-md p-2 space-y-1 max-h-48 overflow-y-auto">
            {opts.length === 0 && (
              <p className="text-xs text-muted-foreground">No languages available for the selected countries.</p>
            )}
            {opts.map((o) => {
              const checked = arr.some((x) => String(x) === String(o.value));
              return (
                <label key={String(o.value)} className="flex items-center gap-2 text-sm cursor-pointer">
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(c) => {
                      if (c) onChange([...arr, o.value]);
                      else onChange(arr.filter((x) => String(x) !== String(o.value)));
                    }}
                  />
                  {o.label}
                </label>
              );
            })}
          </div>
        </div>
      );
    }
    case "multi_select": {
      const opts = field.options ?? [];
      const arr = Array.isArray(value) ? (value as Array<string | number>) : [];
      return (
        <div className="border rounded-md p-2 space-y-1 max-h-48 overflow-y-auto">
          {opts.length === 0 && <p className="text-xs text-muted-foreground">No options configured.</p>}
          {opts.map((o) => {
            const checked = arr.some((x) => String(x) === String(o.value));
            return (
              <label key={String(o.value)} className="flex items-center gap-2 text-sm cursor-pointer">
                <Checkbox
                  checked={checked}
                  onCheckedChange={(c) => {
                    if (c) onChange([...arr, o.value]);
                    else onChange(arr.filter((x) => String(x) !== String(o.value)));
                  }}
                />
                {o.label}
              </label>
            );
          })}
        </div>
      );
    }
    default:
      return <Input id={id} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} />;
  }
}

export function labelForType(t: string): string {
  return t.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}
