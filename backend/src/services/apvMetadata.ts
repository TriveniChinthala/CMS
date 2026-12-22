// ---------------------------------------------------------------------------
// Asset Page View metadata panel configuration.
//
// Tenant admins choose which fields appear in the right-hand metadata panel
// of the Asset Page View, and in what order. Config is stored as JSON in
// tenant_settings.apv_metadata_config (NULL = default built-in set/order).
//
// Field keys:
//   - "builtin:<key>"  — one of the fixed BUILTIN_FIELDS below
//   - "field:<slug>"   — a custom document field (field_definitions.slug,
//                        matched across all object types)
// ---------------------------------------------------------------------------
import type { TenantDb } from "../db/pg/tenantDb";

export interface BuiltinFieldDef {
  key: string; // without the "builtin:" prefix
  label: string;
}

export const BUILTIN_FIELDS: BuiltinFieldDef[] = [
  { key: "document_name", label: "Document name" },
  { key: "document_number", label: "Document number" },
  { key: "version", label: "Version" },
  { key: "asset_version", label: "Asset version" },
  { key: "status", label: "Status" },
  { key: "owner", label: "Owner" },
  { key: "document_type", label: "Document type" },
  { key: "created", label: "Created" },
  { key: "modified", label: "Modified" },
  { key: "effective_date", label: "Effective date" },
  { key: "expiry_date", label: "Expiry date" },
  { key: "approval_code", label: "Approval code" },
  { key: "approved_by", label: "Approved by" },
  { key: "uploaded_by", label: "Uploaded by" },
];

const BUILTIN_KEY_SET = new Set(BUILTIN_FIELDS.map((f) => `builtin:${f.key}`));

// Default = all builtins in their historical order.
export const DEFAULT_APV_CONFIG: string[] = BUILTIN_FIELDS.map((f) => `builtin:${f.key}`);

export const MAX_APV_FIELDS = 40;

export interface CustomFieldMeta {
  slug: string;
  label: string;
  field_type: string;
  // value → display label, for option-based pickers (select, indication, etc.)
  options: Record<string, string>;
}

// Distinct custom fields across all object types (first definition wins for
// label; option maps are merged so values from any OT resolve).
export async function listCustomFields(tdb: TenantDb): Promise<CustomFieldMeta[]> {
  const rows = await tdb.all<{ slug: string; name: string; field_type: string; config_json: string | null }>(
    `SELECT slug, name, field_type, config_json FROM field_definitions ORDER BY object_type_id ASC, order_index ASC`,
  );
  const bySlug = new Map<string, CustomFieldMeta>();
  for (const r of rows) {
    let meta = bySlug.get(r.slug);
    if (!meta) {
      meta = { slug: r.slug, label: r.name, field_type: r.field_type, options: {} };
      bySlug.set(r.slug, meta);
    }
    try {
      const cfg = JSON.parse(r.config_json || "{}") as { options?: Array<{ value: unknown; label: unknown }> };
      for (const o of cfg.options ?? []) {
        const v = String(o.value);
        if (!(v in meta.options)) meta.options[v] = String(o.label ?? o.value);
      }
    } catch { /* ignore malformed config */ }
  }
  // Indication picker labels come from the indications table, not config_json.
  const hasIndication = [...bySlug.values()].some((m) => m.field_type === "indication_picker");
  if (hasIndication) {
    const inds = await tdb.all<{ code: string; label: string }>(
      "SELECT code, label FROM indications WHERE is_active = 1",
    );
    for (const m of bySlug.values()) {
      if (m.field_type !== "indication_picker") continue;
      for (const i of inds) if (!(i.code in m.options)) m.options[i.code] = i.label;
    }
  }
  return [...bySlug.values()];
}

// Validate + normalize a raw config value. Returns the cleaned key array or
// null if the input is structurally invalid. Unknown keys are rejected
// (returned in `invalid`) so admins get explicit feedback.
export async function normalizeApvConfig(
  tdb: TenantDb,
  raw: unknown,
): Promise<{ fields: string[]; invalid: string[] } | null> {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0 || raw.length > MAX_APV_FIELDS) return null;
  const customSlugs = new Set((await listCustomFields(tdb)).map((f) => f.slug));
  const seen = new Set<string>();
  const fields: string[] = [];
  const invalid: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    if (seen.has(item)) continue; // dedupe silently
    seen.add(item);
    if (BUILTIN_KEY_SET.has(item)) { fields.push(item); continue; }
    if (item.startsWith("field:") && customSlugs.has(item.slice(6))) { fields.push(item); continue; }
    invalid.push(item);
  }
  return { fields, invalid };
}

// Read the stored config; falls back to default when unset/corrupt, and
// silently drops keys whose custom field has since been deleted.
export async function getApvConfig(tdb: TenantDb): Promise<string[]> {
  const row = await tdb.get<{ apv_metadata_config: string | null }>(
    "SELECT apv_metadata_config FROM tenant_settings",
  );
  if (!row?.apv_metadata_config) return DEFAULT_APV_CONFIG;
  try {
    const parsed = JSON.parse(row.apv_metadata_config) as unknown;
    const norm = await normalizeApvConfig(tdb, parsed);
    if (!norm || norm.fields.length === 0) return DEFAULT_APV_CONFIG;
    return norm.fields;
  } catch {
    return DEFAULT_APV_CONFIG;
  }
}
