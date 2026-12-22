// Catalog of the 22 field types. This is DATA - it describes the registry of
// available field types. Per-field business logic must never depend on a
// specific field slug; it should only branch on field_type.

export interface FieldTypeDef {
  value: string;
  label: string;
}

export interface FieldTypeGroup {
  label: string;
  types: FieldTypeDef[];
}

export const FIELD_TYPE_GROUPS: FieldTypeGroup[] = [
  {
    label: "Generic",
    types: [
      { value: "text", label: "Text" },
      { value: "long_text", label: "Long Text" },
      { value: "number", label: "Number" },
      { value: "date", label: "Date" },
      { value: "single_select", label: "Single Select" },
      { value: "multi_select", label: "Multi Select" },
      { value: "user_picker", label: "User Picker" },
      { value: "role_picker", label: "Role Picker" },
    ],
  },
  {
    label: "Pharma Reference",
    types: [
      { value: "brand_picker", label: "Brand Picker" },
      { value: "molecule_picker", label: "Molecule Picker" },
      { value: "therapy_area_picker", label: "Therapy Area Picker" },
      { value: "therapy_area_multi_picker", label: "Therapy Area Multi Picker" },
      { value: "country_picker", label: "Country Picker" },
      { value: "country_multi_picker", label: "Country Multi Picker" },
      { value: "language_picker", label: "Language Picker" },
      { value: "sku_picker", label: "SKU Picker" },
      { value: "product_picker", label: "Product Picker" },
      { value: "audience_picker", label: "Audience Picker" },
      { value: "channel_picker", label: "Channel Picker" },
    ],
  },
  {
    label: "Pharma Deep",
    types: [
      { value: "claim_reference", label: "Claim Reference" },
      { value: "pi_section_picker", label: "PI Section Picker" },
      { value: "file_upload", label: "File Upload" },
    ],
  },
  {
    label: "Cross-document",
    types: [{ value: "lookup", label: "Lookup" }],
  },
];

export const ALL_FIELD_TYPES: FieldTypeDef[] = FIELD_TYPE_GROUPS.flatMap((g) => g.types);

export function labelForFieldType(value: string): string {
  return ALL_FIELD_TYPES.find((t) => t.value === value)?.label ?? value;
}

// Default config seed when a user selects a given field_type.
export const DEFAULT_CONFIG: Record<string, Record<string, unknown>> = {
  text: { maxLength: 500 },
  long_text: { maxLength: 5000 },
  number: { min: null, max: null, step: 1 },
  date: { min: null, max: null },
  single_select: { options: [] },
  multi_select: { options: [] },
  audience_picker: {
    choices: ["HCP-Specialist", "HCP-GP", "HCP-Pharmacist", "HCP-Nurse", "Patient"],
  },
  channel_picker: {
    choices: ["Field Detailing", "Email", "Web", "Conference", "Print", "DTC"],
  },
  lookup: { target_object_type_slug: "" },
};

// Field types that resolve their data at render time from tenant data and
// need no configuration. Shown in the dialog with an informational note.
export const NO_CONFIG_TYPES = new Set<string>([
  "user_picker", "role_picker",
  "brand_picker", "molecule_picker",
  "therapy_area_picker", "therapy_area_multi_picker",
  "country_picker", "country_multi_picker",
  "language_picker", "sku_picker", "product_picker",
  "claim_reference", "pi_section_picker", "file_upload",
]);

export const NO_CONFIG_SOURCE_LABEL: Record<string, string> = {
  user_picker: "users",
  role_picker: "roles",
  brand_picker: "reference data (brands)",
  molecule_picker: "reference data (molecules)",
  therapy_area_picker: "reference data (therapy areas)",
  therapy_area_multi_picker: "reference data (therapy areas)",
  country_picker: "reference data (countries in scope)",
  country_multi_picker: "reference data (countries in scope)",
  language_picker: "reference data (languages)",
  sku_picker: "reference data (SKUs)",
  product_picker: "reference data (products of the chosen brand)",
  claim_reference: "claims",
  pi_section_picker: "PI documents",
  file_upload: "file uploads",
};
