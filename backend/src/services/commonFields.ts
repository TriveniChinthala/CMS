// ---------------------------------------------------------------------------
// Common configurable field list.
//
// One tenant-admin-managed master list of fields ("configure once, applies
// everywhere") that drives BOTH:
//   - the Documents list column set (available columns + default order), and
//   - the Asset Page View metadata panel (via derivation to APV keys).
//
// Stored as JSON in tenant_settings.common_field_config (NULL = default).
//
// Field keys:
//   - "builtin:<key>" — one of the fixed COMMON_BUILTINS below (unified keys;
//                       each declares which surfaces it supports)
//   - "field:<slug>"  — a custom document field (field_definitions.slug),
//                       shown on both surfaces (list column + APV row)
// ---------------------------------------------------------------------------
import type { TenantDb } from "../db/pg/tenantDb";
import { listCustomFields, getApvConfig as getLegacyApvConfig } from "./apvMetadata";

export interface CommonListSurface {
  columnKey: string;
  defaultWidth: number;
  sortable: boolean;
}

export interface CommonBuiltinDef {
  key: string;
  label: string;
  list: CommonListSurface | null;
  apvKey: string | null;
}

export const COMMON_BUILTINS: CommonBuiltinDef[] = [
  { key: "document_number",     label: "Document #",          list: { columnKey: "document_number",     defaultWidth: 140, sortable: true },  apvKey: "document_number" },
  { key: "document_name",       label: "Title",               list: { columnKey: "title",               defaultWidth: 200, sortable: true },  apvKey: "document_name" },
  { key: "content_type",        label: "Content Type",        list: { columnKey: "content_type",        defaultWidth: 130, sortable: true },  apvKey: null },
  { key: "document_type",       label: "Document Type",       list: { columnKey: "document_type_label", defaultWidth: 160, sortable: true },  apvKey: "document_type" },
  { key: "brand",               label: "Brand",               list: { columnKey: "brand_name",          defaultWidth: 110, sortable: true },  apvKey: null },
  { key: "molecule",            label: "Molecule",            list: { columnKey: "molecule_name",       defaultWidth: 120, sortable: true },  apvKey: null },
  { key: "therapy_area",        label: "Therapy Area",        list: { columnKey: "therapy_area_name",   defaultWidth: 130, sortable: true },  apvKey: null },
  { key: "sku",                 label: "SKU",                 list: { columnKey: "sku_code",            defaultWidth: 100, sortable: true },  apvKey: null },
  // Migration 155. Not in the default column set (existing lists stay as they are); a tenant admin adds it.
  { key: "product",             label: "Product",             list: { columnKey: "product_name",        defaultWidth: 140, sortable: true },  apvKey: null },
  { key: "country",             label: "Country",             list: { columnKey: "target_country",      defaultWidth: 90,  sortable: true },  apvKey: null },
  { key: "division",            label: "Division",            list: { columnKey: "division_name",       defaultWidth: 120, sortable: true }, apvKey: null },
  { key: "methods_of_delivery", label: "Method of Delivery",  list: { columnKey: "methods_of_delivery", defaultWidth: 150, sortable: false }, apvKey: null },
  { key: "metadata",            label: "Metadata",            list: { columnKey: "metadata",            defaultWidth: 220, sortable: false }, apvKey: null },
  { key: "stage",               label: "Stage",               list: { columnKey: "current_stage_name",  defaultWidth: 150, sortable: true },  apvKey: "status" },
  { key: "sla",                 label: "SLA",                 list: { columnKey: "sla",                 defaultWidth: 90,  sortable: true }, apvKey: null },
  { key: "created_by",          label: "Created By",          list: { columnKey: "created_by_name",     defaultWidth: 130, sortable: true },  apvKey: "owner" },
  { key: "created",             label: "Created",             list: { columnKey: "created_at",          defaultWidth: 110, sortable: true },  apvKey: "created" },
  { key: "expires_in",          label: "Expires In",          list: { columnKey: "expires_in",          defaultWidth: 100, sortable: true }, apvKey: null },
  // APV-only built-ins (no list column):
  { key: "version",             label: "Version",             list: null, apvKey: "version" },
  { key: "asset_version",       label: "Asset version",       list: null, apvKey: "asset_version" },
  { key: "modified",            label: "Modified",            list: null, apvKey: "modified" },
  { key: "effective_date",      label: "Effective date",      list: null, apvKey: "effective_date" },
  { key: "expiry_date",         label: "Expiry date",         list: null, apvKey: "expiry_date" },
  { key: "approval_code",       label: "Approval code",       list: null, apvKey: "approval_code" },
  { key: "approved_by",         label: "Approved by",         list: null, apvKey: "approved_by" },
  { key: "uploaded_by",         label: "Uploaded by",         list: null, apvKey: "uploaded_by" },
];

const LEGACY_KEY_ALIASES = new Map<string, string>([
  ["builtin:status", "builtin:stage"],
  ["builtin:owner", "builtin:created_by"],
]);

const BUILTIN_BY_KEY = new Map(COMMON_BUILTINS.map((f) => [f.key, f]));
const COMMON_KEY_SET = new Set(COMMON_BUILTINS.map((f) => `builtin:${f.key}`));

/** Built-ins added after the default set was fixed: offered, but not switched on for a tenant that never configured columns. */
const OPT_IN_BUILTINS = new Set(["product"]);
export const DEFAULT_COMMON_CONFIG: string[] = COMMON_BUILTINS.filter((f) => !OPT_IN_BUILTINS.has(f.key)).map((f) => `builtin:${f.key}`);
export const MAX_COMMON_FIELDS = 60;

export async function normalizeCommonConfig(
  tdb: TenantDb,
  raw: unknown,
): Promise<{ fields: string[]; invalid: string[] } | null> {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0 || raw.length > MAX_COMMON_FIELDS) return null;
  const customRows = await listCustomFields(tdb);
  const customSlugs = new Set(customRows.map((f) => f.slug));
  const seen = new Set<string>();
  const fields: string[] = [];
  const invalid: string[] = [];
  for (const rawItem of raw) {
    if (typeof rawItem !== "string") return null;
    const item = LEGACY_KEY_ALIASES.get(rawItem) ?? rawItem;
    if (seen.has(item)) continue;
    seen.add(item);
    if (COMMON_KEY_SET.has(item)) { fields.push(item); continue; }
    if (item.startsWith("field:") && customSlugs.has(item.slice(6))) { fields.push(item); continue; }
    invalid.push(item);
  }
  return { fields, invalid };
}

export async function getCommonConfig(tdb: TenantDb): Promise<{ fields: string[]; is_default: boolean }> {
  const row = await tdb.get<{ common_field_config: string | null }>(
    "SELECT common_field_config FROM tenant_settings",
  );
  if (!row?.common_field_config) return { fields: DEFAULT_COMMON_CONFIG, is_default: true };
  try {
    const parsed = JSON.parse(row.common_field_config) as unknown;
    const norm = await normalizeCommonConfig(tdb, parsed);
    if (!norm || norm.fields.length === 0) return { fields: DEFAULT_COMMON_CONFIG, is_default: true };
    return { fields: norm.fields, is_default: false };
  } catch {
    return { fields: DEFAULT_COMMON_CONFIG, is_default: true };
  }
}

export async function getEffectiveApvConfig(tdb: TenantDb): Promise<string[]> {
  const { fields, is_default } = await getCommonConfig(tdb);
  if (is_default) return getLegacyApvConfig(tdb);
  const out: string[] = [];
  for (const key of fields) {
    if (key.startsWith("field:")) { out.push(key); continue; }
    const def = BUILTIN_BY_KEY.get(key.slice(8));
    if (def?.apvKey) out.push(`builtin:${def.apvKey}`);
  }
  return out.length > 0 ? out : getLegacyApvConfig(tdb);
}

export function builtinByKey(key: string): CommonBuiltinDef | undefined {
  return BUILTIN_BY_KEY.get(key);
}
