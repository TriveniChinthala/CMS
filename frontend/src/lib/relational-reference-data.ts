export interface RelationalFieldLike {
  slug: string;
  field_type: string;
}

export function numericPickerValue(value: unknown): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw == null || raw === "") return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Fields cleared when a parent picker changes.
 * Cascade is Brand → Therapy → Molecule: changing Brand clears Therapy + Molecule
 * (callers then autofill from the brand hierarchy).
 */
export function dependentFieldSlugs(
  fields: RelationalFieldLike[],
  changedFieldType: string,
): string[] {
  if (changedFieldType === "brand_picker") {
    return fields
      .filter((field) =>
        field.field_type === "therapy_area_picker"
        || field.field_type === "therapy_area_multi_picker"
        || field.field_type === "molecule_picker"
        // A content type with a Product field: the product belongs to the brand.
        || field.field_type === "product_picker")
      .map((field) => field.slug);
  }
  if (changedFieldType === "therapy_area_picker" || changedFieldType === "therapy_area_multi_picker") {
    return fields
      .filter((field) => field.field_type === "molecule_picker")
      .map((field) => field.slug);
  }
  return [];
}
