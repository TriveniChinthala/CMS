/**
 * "Create new document here" — a binder's context defaults (brand, molecule,
 * therapy area, country) become EDITABLE defaults on the New Document and
 * Upload Multiple forms, and the saved document is filed into the binder.
 *
 * The defaults are written into the form's own `values` keyed by each field's
 * slug, matched by field TYPE (brand_picker, molecule_picker, …) because slugs
 * are per-tenant configuration. A value is only set when the field is empty,
 * so nothing the author typed is ever overwritten, and the author can change
 * or clear every pre-filled value before saving.
 */
import { useQuery } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { fetchBinderDetail, binderDetailKey, type BinderDetail } from "./binderApi";

interface FieldLike { slug: string; field_type: string }

/** The context defaults a form reads: a binder's own, or inherited ones. */
type BinderDefaults = Pick<BinderDetail["binder"], "brand_id" | "molecule_id" | "therapy_area_id" | "target_country">;

export function binderDefaultValues(
  fields: FieldLike[],
  binder: BinderDefaults | null | undefined,
  current: Record<string, unknown> = {},
): Record<string, unknown> {
  if (!binder) return {};
  const out: Record<string, unknown> = {};
  const empty = (slug: string) => {
    const v = current[slug];
    return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
  };
  for (const f of fields) {
    if (!empty(f.slug)) continue;
    switch (f.field_type) {
      case "brand_picker":
        if (binder.brand_id != null) out[f.slug] = binder.brand_id;
        break;
      case "molecule_picker":
        if (binder.molecule_id != null) out[f.slug] = binder.molecule_id;
        break;
      case "therapy_area_picker":
        if (binder.therapy_area_id != null) out[f.slug] = binder.therapy_area_id;
        break;
      case "therapy_area_multi_picker":
        if (binder.therapy_area_id != null) out[f.slug] = [binder.therapy_area_id];
        break;
      case "country_picker":
        if (binder.target_country) out[f.slug] = binder.target_country;
        break;
      case "country_multi_picker":
        if (binder.target_country) out[f.slug] = [binder.target_country];
        break;
    }
  }
  return out;
}

/** Read `?binder_id=` and load that binder (null when absent or invalid). */
export function useBinderFromQuery(raw: string | null) {
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const q = useQuery({
    queryKey: id ? binderDetailKey(id) : ["document-binders", "detail", "none"],
    queryFn: () => fetchBinderDetail(id!),
    enabled: id != null,
    retry: false,
  });
  return { binderId: id, detail: q.data ?? null, loading: q.isLoading && id != null, error: q.error as Error | null };
}

/** File a freshly created document into the binder (manual filing). */
export async function fileIntoBinder(binderId: number, documentId: number): Promise<void> {
  await apiPost(`/api/document-binders/${binderId}/documents`, { document_id: documentId });
}

/**
 * Binder defaults for a form whose Brand options are limited by division: the
 * default brand is only applied when it is one of the chosen division's
 * brands (the same list the Brand picker offers), so a pre-filled value is
 * never one the picker itself would refuse.
 */
export async function divisionAwareDefaults(
  fields: FieldLike[],
  binder: BinderDefaults | null | undefined,
  current: Record<string, unknown>,
  divisionId: number | null,
): Promise<Record<string, unknown>> {
  const out = binderDefaultValues(fields, binder, current);
  const brandField = fields.find((f) => f.field_type === "brand_picker");
  if (!binder || !brandField || !(brandField.slug in out) || divisionId == null) return out;
  try {
    const brands = await apiFetch<Array<{ id: number }>>(`/api/reference-data/brands?division_id=${divisionId}`);
    if (!brands.some((b) => Number(b.id) === binder.brand_id)) delete out[brandField.slug];
  } catch {
    delete out[brandField.slug];
  }
  return out;
}
