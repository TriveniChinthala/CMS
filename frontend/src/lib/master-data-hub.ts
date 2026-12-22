// Types and small helpers of the Master Data hub (Admin Console > Master Data). The server side is
// backend/src/services/masterDataHub.ts; everything here is read-only: creating and editing go through the existing
// Reference Data dialogs.

export const HUB_API = "/api/admin/master-data";
/** Every hub query starts with this key, so one invalidation refreshes the whole page. */
export const HUB_KEY = "master-data-hub";

export type MasterDataTypeKey =
  | "therapy_areas" | "molecules" | "brands" | "products" | "skus" | "countries"
  | "divisions" | "business_units" | "languages" | "methods_of_delivery"
  | "regulatory_authorities" | "document_categories";

export interface InventoryRow {
  key: MasterDataTypeKey;
  label: string;
  singular: string;
  list_path: string;
  total: number;
  active: number;
  inactive: number;
  has_status: boolean;
  last_changed: string | null;
}

export type QualityCheckKey =
  | "brands_without_molecule"
  | "brands_without_products"
  | "products_without_classification"
  | "skus_without_product"
  | "duplicate_product_codes"
  | "active_under_inactive";

export interface QualityCheck {
  key: QualityCheckKey;
  label: string;
  description: string;
  count: number;
}

export interface QualityRecord {
  type: MasterDataTypeKey;
  id: number;
  name: string;
  code: string | null;
  status: string;
  detail: string;
}

export type TreeNodeType = "therapy_area" | "molecule" | "brand" | "product" | "sku";

export interface TreeNode {
  key: string;
  type: TreeNodeType;
  id: number;
  name: string;
  code: string | null;
  status: string;
  active: boolean;
  has_children: boolean;
  detail: string | null;
  context: { therapy_area_id?: number; molecule_id?: number; brand_id?: number; product_id?: number };
}

export interface ChangeRow {
  id: number;
  at: string | null;
  type: string;
  type_label: string;
  action: string;
  actor: string;
  record_id: number | null;
  label: string | null;
}

export interface LastImport {
  at: string | null;
  entity: string;
  actor: string;
  succeeded: boolean;
}

export type GridKey =
  | "name" | "code" | "product_type" | "sku_variant" | "active" | "brand" | "molecule" | "therapy"
  | "start_date" | "end_date" | "launch_date" | "max_sample_qty" | "min_sample_qty" | "description";

/** The parameters of the Products grid: the same ones drive the list and the export. */
export interface GridParams {
  search: string;
  filters: Partial<Record<GridKey, string>>;
  sort: GridKey | null;
  dir: "asc" | "desc";
  page: number;
  pageSize: number;
}

export function gridQueryString(p: GridParams, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams(extra);
  if (p.search.trim()) q.set("search", p.search.trim());
  for (const [k, v] of Object.entries(p.filters)) if (v && v.trim()) q.set(`f_${k}`, v.trim());
  if (p.sort) { q.set("sort", p.sort); q.set("dir", p.dir); }
  q.set("page", String(p.page));
  q.set("page_size", String(p.pageSize));
  return q.toString();
}

/** m/d/yyyy, the date format of the Products sheet, from an ISO date. */
export function sheetDate(iso: string | null | undefined): string {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : "";
}

/** "2026-11-19 13:52:05" (UTC, as the server writes it) as the viewer's local date and time. */
export function localTime(stamp: string | null | undefined): string {
  if (!stamp) return "-";
  const d = new Date(`${stamp.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? stamp : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** "3 days ago" style text for a stamp, falling back to the date. */
export function timeAgo(stamp: string | null | undefined, now = Date.now()): string {
  if (!stamp) return "-";
  const d = new Date(`${stamp.replace(" ", "T")}Z`).getTime();
  if (Number.isNaN(d)) return stamp;
  const s = Math.max(0, Math.round((now - d) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.round(h / 24);
  return days < 30 ? `${days} day${days === 1 ? "" : "s"} ago` : localTime(stamp);
}
