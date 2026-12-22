// Shared helper for the AI localization (Phase 6) and repurposing (Phase 7)
// agents: pulls the free-text fields out of a document's dynamic
// (field_definitions-driven) data_json, ignoring numbers/booleans/dates/etc.
export function extractTextFields(data: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string" && value.trim().length > 0) out[key] = value;
  }
  return out;
}

export interface SourceDocRow {
  id: number;
  tenant_id: number;
  object_type_id: number;
  title: string;
  brand_id: number | null;
  target_country: string | null;
  current_version_id: number | null;
}

export const SOURCE_DOC_COLUMNS =
  "id, tenant_id, object_type_id, title, brand_id, target_country, current_version_id";
