// ---------------------------------------------------------------------------
// Master Data hub (Admin Console > Master Data)
//
// Read-only views over the reference data the existing screens manage:
//   - inventory      one row per master data type: total, active, inactive, last changed
//   - quality        counts of records that need a look, with the records behind each count
//   - tree           Therapy Area > Molecule > Brand > Product > SKU, one level at a time (without the Product level while
//                    the tenant's product master is off: services/productsFeature.ts)
//   - products grid  the Products sheet layout (Salesforce columns), filtered, sorted, paged and exported
//   - changes        the last changes to master data, from the audit log, and the last import
//
// Nothing here writes: creating and editing go through the existing admin reference endpoints. Every table is read
// through the tenant-scoped database (tenantDb); the audit log, which has no tenant-scoped wrapper, is read with an
// explicit tenant predicate.
// ---------------------------------------------------------------------------

import * as XLSX from "xlsx";
import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { isFormulaLike, neutraliseCsvFormula } from "../lib/csvSafe.js";
import { CATALOG_SHEETS } from "./masterDataCatalog.js";
import { PRODUCT_SELECT, toProduct, toSheetDate, type Product } from "./products.js";
import { isProductsEnabledFor } from "./productsFeature.js";

// ---------------------------------------------------------------------------
// The master data types
// ---------------------------------------------------------------------------

export type MasterDataTypeKey =
  | "therapy_areas" | "molecules" | "brands" | "products" | "skus" | "countries"
  | "divisions" | "business_units" | "languages" | "methods_of_delivery"
  | "regulatory_authorities" | "document_categories";

export interface MasterDataTypeDef {
  key: MasterDataTypeKey;
  label: string;
  singular: string;
  table: string;
  /** The path segment of its admin endpoint: /api/admin/reference/<segment>. */
  segment: string;
  /** The existing screen. */
  listPath: string;
  /** SQL (a constant, never user input) that is true for an active row; every row counts as active when the table has no status. */
  activeSql: string;
  /** False when the table has no status column: such a type has no inactive records. */
  hasStatus: boolean;
  /** SQL aggregate of the latest change the table itself records. */
  changedSql: string;
}

const REF = "/app/admin/reference";

export const MASTER_DATA_TYPES: readonly MasterDataTypeDef[] = [
  { key: "therapy_areas", label: "Therapy Areas", singular: "Therapy Area", table: "therapy_areas", segment: "therapy-areas", listPath: `${REF}/therapy-areas`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "molecules", label: "Molecules", singular: "Molecule", table: "molecules", segment: "molecules", listPath: `${REF}/molecules`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "brands", label: "Brands", singular: "Brand", table: "brands", segment: "brands", listPath: `${REF}/brands`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "products", label: "Products", singular: "Product", table: "products", segment: "products", listPath: `${REF}/products`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(updated_at)" },
  { key: "skus", label: "SKUs", singular: "SKU", table: "skus", segment: "skus", listPath: `${REF}/skus`, activeSql: "is_active = 1", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "countries", label: "Countries", singular: "Country", table: "countries_in_scope", segment: "countries", listPath: `${REF}/countries`, activeSql: "1 = 1", hasStatus: false, changedSql: "MAX(created_at)" },
  { key: "divisions", label: "Divisions", singular: "Division", table: "divisions", segment: "divisions", listPath: `${REF}/divisions`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "business_units", label: "Business Units", singular: "Business Unit", table: "business_units", segment: "business-units", listPath: `${REF}/business-units`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "languages", label: "Languages", singular: "Language", table: "languages", segment: "languages", listPath: `${REF}/languages`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "methods_of_delivery", label: "Methods of Delivery", singular: "Method of Delivery", table: "methods_of_delivery", segment: "methods-of-delivery", listPath: `${REF}/methods-of-delivery`, activeSql: "status = 'active'", hasStatus: true, changedSql: "MAX(created_at)" },
  { key: "regulatory_authorities", label: "Regulatory Authorities", singular: "Regulatory Authority", table: "regulatory_authorities", segment: "regulatory-authorities", listPath: `${REF}/regulatory-authorities`, activeSql: "1 = 1", hasStatus: false, changedSql: "MAX(created_at)" },
  { key: "document_categories", label: "Document Categories", singular: "Document Category", table: "document_categories", segment: "document-categories", listPath: `${REF}/document-categories`, activeSql: "1 = 1", hasStatus: false, changedSql: "MAX(created_at)" },
];

export const typeDef = (key: string): MasterDataTypeDef | undefined => MASTER_DATA_TYPES.find((t) => t.key === key);

/** The types the hub shows: Products only while the tenant's product master is on. */
export const masterDataTypesFor = (productsOn: boolean): readonly MasterDataTypeDef[] =>
  MASTER_DATA_TYPES.filter((t) => productsOn || t.key !== "products");

/** A timestamp as the other tables write it ("YYYY-MM-DD HH:MM:SS", UTC), whatever the column type. */
function stamp(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace("T", " ");
  return String(v).slice(0, 19).replace("T", " ");
}

// ---------------------------------------------------------------------------
// Audit log: what counts as a change to master data
// ---------------------------------------------------------------------------

const SEGMENTS = MASTER_DATA_TYPES.map((t) => t.segment).join("|");

/**
 * The master data type an audit row is about, or NULL when it is about something else. Admin reference routes are
 * recorded with their HTTP path; the product and SKU routes also write their own rows (target_type); an upload through
 * the master data page is 'import'.
 */
const AUDIT_TYPE_SQL = `CASE
    WHEN a.http_path ~ '^/api/admin/reference/(${SEGMENTS})(/|$)'
      THEN replace(substring(a.http_path from '^/api/admin/reference/([a-z-]+)'), '-', '_')
    WHEN a.target_type = 'product' THEN 'products'
    WHEN a.target_type = 'sku' THEN 'skus'
    WHEN a.http_path ~ '^/api/admin/master-data/[^/]+/import$' THEN 'import'
  END`;

const AUDIT_PREFILTER = `a.tenant_id = ? AND COALESCE(a.result, 'success') <> 'failed'
    AND (a.http_path LIKE '/api/admin/reference/%' OR a.http_path LIKE '/api/admin/master-data/%' OR a.target_type IN ('product', 'sku'))`;

/** The latest successful change of each type, from the most recent audit rows of the tenant. */
async function lastAuditChanges(db: Db, tenantId: number): Promise<Map<string, string>> {
  const rows = await db.all<{ type_key: string; at: unknown }>(
    `SELECT x.type_key, MAX(x.occurred_at) AS at
       FROM (SELECT ${AUDIT_TYPE_SQL} AS type_key, a.occurred_at
               FROM system_audit_log a
              WHERE ${AUDIT_PREFILTER}
              ORDER BY a.occurred_at DESC, a.id DESC
              LIMIT 3000) x
      WHERE x.type_key IS NOT NULL AND x.type_key <> 'import'
      GROUP BY x.type_key`,
    [tenantId],
  );
  const out = new Map<string, string>();
  for (const r of rows) {
    const s = stamp(r.at);
    if (s) out.set(r.type_key, s);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

export interface InventoryRow {
  key: MasterDataTypeKey;
  label: string;
  singular: string;
  list_path: string;
  total: number;
  active: number;
  inactive: number;
  /** False when the type has no status (every record counts as active). */
  has_status: boolean;
  /** The latest of the records' own timestamps and the latest audited change; null when the type is empty. */
  last_changed: string | null;
}

/** One query per table, run together, plus one grouped read of the audit log for the "last changed" of edits. */
export async function masterDataInventory(tdb: TenantDb, db: Db, tenantId: number): Promise<InventoryRow[]> {
  const types = masterDataTypesFor(await isProductsEnabledFor(tdb));
  const [counts, audited] = await Promise.all([
    Promise.all(
      types.map((t) =>
        tdb.get<{ total: number; active: number | null; last_changed: unknown }>(
          `SELECT COUNT(*) AS total, SUM(CASE WHEN ${t.activeSql} THEN 1 ELSE 0 END) AS active, ${t.changedSql} AS last_changed
             FROM ${t.table}`,
        ),
      ),
    ),
    lastAuditChanges(db, tenantId),
  ]);
  return types.map((t, i) => {
    const c = counts[i];
    const total = Number(c?.total ?? 0);
    const active = Number(c?.active ?? 0);
    const own = stamp(c?.last_changed);
    const edited = audited.get(t.key) ?? null;
    return {
      key: t.key,
      label: t.label,
      singular: t.singular,
      list_path: t.listPath,
      total,
      active,
      inactive: total - active,
      has_status: t.hasStatus,
      last_changed: own && edited ? (own > edited ? own : edited) : own ?? edited,
    };
  });
}

// ---------------------------------------------------------------------------
// Recent changes
// ---------------------------------------------------------------------------

export interface ChangeRow {
  id: number;
  at: string | null;
  /** A master data type key, or "import" for an upload. */
  type: string;
  type_label: string;
  action: "Created" | "Updated" | "Deleted" | "Activated" | "Deactivated" | "Imported";
  actor: string;
  record_id: number | null;
  /** The name of the record, when the audit row carries one. */
  label: string | null;
}

export interface LastImport {
  at: string | null;
  /** The sheet or entity that was uploaded (the path of the upload request). */
  entity: string;
  actor: string;
  succeeded: boolean;
}

function parseJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function pickLabel(...sources: Array<Record<string, unknown>>): string | null {
  for (const s of sources) {
    for (const k of ["name", "inn_name", "label", "productCode", "country_name", "code"]) {
      const v = s[k];
      if (typeof v === "string" && v.trim() && v !== "***REDACTED***") return v.trim().slice(0, 120);
    }
  }
  return null;
}

function actionOf(action: string | null, method: string | null, path: string | null): ChangeRow["action"] {
  const suffix = /\.(created|updated|deleted|activated|deactivated)$/.exec(action ?? "")?.[1];
  if (suffix) return (suffix[0]!.toUpperCase() + suffix.slice(1)) as ChangeRow["action"];
  if (path && /\/import$/.test(path)) return "Imported";
  switch ((method ?? "").toUpperCase()) {
    case "POST": return "Created";
    case "DELETE": return "Deleted";
    default: return "Updated";
  }
}

export const CHANGES_LIMIT = 20;

/** The last 20 changes to master data (optionally of one type), newest first. */
export async function recentChanges(db: Db, tenantId: number, type: string | null, limit = CHANGES_LIMIT): Promise<ChangeRow[]> {
  const rows = await db.all<{
    id: number; occurred_at: unknown; action: string | null; http_method: string | null; http_path: string | null;
    actor_display_name: string | null; actor_username: string | null; target_id: number | null; entity_id: string | null;
    entity_label: string | null; before_json: string | null; after_json: string | null; type_key: string;
  }>(
    `SELECT x.* FROM (
       SELECT a.id, a.occurred_at, a.action, a.http_method, a.http_path, a.actor_display_name, a.actor_username,
              a.target_id, a.entity_id, a.entity_label, a.before_json, a.after_json, ${AUDIT_TYPE_SQL} AS type_key
         FROM system_audit_log a
        WHERE ${AUDIT_PREFILTER}
     ) x
      WHERE x.type_key IS NOT NULL${type ? " AND x.type_key = ?" : ""}
      ORDER BY x.occurred_at DESC, x.id DESC
      LIMIT ${Math.max(1, Math.min(100, Math.floor(limit)))}`,
    type ? [tenantId, type] : [tenantId],
  );
  return rows.map((r) => {
    const def = typeDef(r.type_key);
    const idFromEntity = r.entity_id && /^\d+$/.test(r.entity_id) ? Number(r.entity_id) : null;
    return {
      id: Number(r.id),
      at: stamp(r.occurred_at),
      type: r.type_key,
      type_label: def?.label ?? "Import",
      action: actionOf(r.action, r.http_method, r.http_path),
      actor: (r.actor_display_name || r.actor_username || "System").trim(),
      record_id: r.target_id ?? idFromEntity,
      label: r.entity_label?.trim() || pickLabel(parseJson(r.after_json), parseJson(r.before_json)),
    };
  });
}

/** The last upload through the master data page. Its report is not stored; the audit row says when, who and how it ended. */
export async function lastImport(db: Db, tenantId: number): Promise<LastImport | null> {
  const r = await db.get<{ occurred_at: unknown; http_path: string; result: string | null; actor_display_name: string | null; actor_username: string | null }>(
    `SELECT a.occurred_at, a.http_path, a.result, a.actor_display_name, a.actor_username
       FROM system_audit_log a
      WHERE a.tenant_id = ? AND a.http_method = 'POST' AND a.http_path ~ '^/api/admin/master-data/[^/]+/import$'
      ORDER BY a.occurred_at DESC, a.id DESC
      LIMIT 1`,
    [tenantId],
  );
  if (!r) return null;
  return {
    at: stamp(r.occurred_at),
    entity: /^\/api\/admin\/master-data\/([^/]+)\/import$/.exec(r.http_path)?.[1] ?? "",
    actor: (r.actor_display_name || r.actor_username || "System").trim(),
    succeeded: (r.result ?? "success") !== "failed",
  };
}

// ---------------------------------------------------------------------------
// Data quality
// ---------------------------------------------------------------------------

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
  /** Only while the tenant's product master is on. */
  productOnly?: boolean;
}

export interface QualityRecord {
  /** The master data type of the record, so the screen can open it in its own dialog. */
  type: MasterDataTypeKey;
  id: number;
  name: string;
  code: string | null;
  status: string;
  /** What is wrong with it. */
  detail: string;
}

export const QUALITY_RECORD_LIMIT = 200;

interface InactiveParentCheck {
  child: MasterDataTypeKey;
  /** What the parent is called in the message. */
  parent: string;
  from: string;
  where: string;
  select: string;
  /** Only while the tenant's product master is on. */
  productOnly?: boolean;
}

// An active child under a parent that is not active. Each query is one relationship; the count is the number of such
// child and parent pairs.
const INACTIVE_PARENT_CHECKS: readonly InactiveParentCheck[] = [
  { child: "molecules", parent: "therapy area", from: "molecules c JOIN therapy_areas q ON q.id = c.therapy_area_id", where: "c.status = 'active' AND q.status <> 'active'", select: "c.id, c.inn_name AS name, '' AS code, c.status, q.name AS parent_name" },
  { child: "therapy_areas", parent: "parent therapy area", from: "therapy_areas c JOIN therapy_areas q ON q.id = c.parent_id", where: "c.status = 'active' AND q.status <> 'active'", select: "c.id, c.name, '' AS code, c.status, q.name AS parent_name" },
  { child: "brands", parent: "molecule", from: "brands c JOIN molecules q ON q.id = c.molecule_id", where: "c.status = 'active' AND q.status <> 'active'", select: "c.id, c.name, '' AS code, c.status, q.inn_name AS parent_name" },
  { child: "products", parent: "brand", from: "products c JOIN brands q ON q.id = c.brand_id", where: "c.status = 'active' AND q.status <> 'active'", select: "c.id, c.name, c.code, c.status, q.name AS parent_name", productOnly: true },
  { child: "products", parent: "molecule", from: "products c JOIN molecules q ON q.id = c.molecule_id", where: "c.status = 'active' AND q.status <> 'active'", select: "c.id, c.name, c.code, c.status, q.inn_name AS parent_name", productOnly: true },
  { child: "products", parent: "therapy area", from: "products c JOIN therapy_areas q ON q.id = c.therapy_area_id", where: "c.status = 'active' AND q.status <> 'active'", select: "c.id, c.name, c.code, c.status, q.name AS parent_name", productOnly: true },
  { child: "skus", parent: "product", from: "skus c JOIN products q ON q.id = c.product_id", where: "c.is_active = 1 AND q.status <> 'active'", select: "c.id, c.label AS name, c.code, 'active' AS status, q.name AS parent_name", productOnly: true },
  { child: "skus", parent: "brand", from: "skus c JOIN brands q ON q.id = c.brand_id", where: "c.is_active = 1 AND q.status <> 'active'", select: "c.id, c.label AS name, c.code, 'active' AS status, q.name AS parent_name" },
  { child: "divisions", parent: "business unit", from: "divisions c JOIN business_units q ON q.id = c.business_unit_id", where: "c.status = 'active' AND q.status <> 'active'", select: "c.id, c.name, '' AS code, c.status, q.name AS parent_name" },
];

const DUPLICATE_CODE_GROUPS = `SELECT p.brand_id FROM products p GROUP BY p.brand_id, upper(btrim(p.code)) HAVING COUNT(*) > 1`;

export const QUALITY_CHECKS: ReadonlyArray<Omit<QualityCheck, "count">> = [
  { key: "brands_without_molecule", label: "Brands with no molecule", description: "Active brands without a molecule. The brand form requires one; a brand stored without one is given a molecule the next time it is saved." },
  { key: "brands_without_products", label: "Brands with no products", description: "Active brands that no product belongs to.", productOnly: true },
  { key: "products_without_classification", label: "Products with no molecule or therapy area", description: "Products missing their molecule or their therapy area.", productOnly: true },
  { key: "skus_without_product", label: "SKUs with no product", description: "SKUs that are not linked to a product row (older SKUs stay this way until someone links them).", productOnly: true },
  { key: "duplicate_product_codes", label: "Duplicate product codes within a brand", description: "Two products of one brand with the same code (ignoring case and spaces); the number counts the codes that repeat.", productOnly: true },
  { key: "active_under_inactive", label: "Active records under inactive parents", description: "An active molecule, brand, product, SKU or division whose parent is no longer active; the number counts such child and parent pairs." },
];

export const isQualityCheckKey = (k: string): k is QualityCheckKey => QUALITY_CHECKS.some((c) => c.key === k);

/** The checks the hub runs: the product ones only while the tenant's product master is on. */
export const qualityChecksFor = (productsOn: boolean) => QUALITY_CHECKS.filter((c) => productsOn || !c.productOnly);
const isProductOnlyCheck = (key: QualityCheckKey) => Boolean(QUALITY_CHECKS.find((c) => c.key === key)?.productOnly);
const inactiveParentChecksFor = (productsOn: boolean) => INACTIVE_PARENT_CHECKS.filter((c) => productsOn || !c.productOnly);

const BRANDS_WITHOUT_MOLECULE = "FROM brands b WHERE b.status = 'active' AND b.molecule_id IS NULL";

/** The count behind each check: one small query per check. */
export async function qualityChecks(tdb: TenantDb): Promise<QualityCheck[]> {
  const productsOn = await isProductsEnabledFor(tdb);
  const n = async (sql: string): Promise<number> => Number((await tdb.get<{ n: number }>(sql))?.n ?? 0);
  const zero = Promise.resolve(0);
  const [noMolecule, brands, products, skus, duplicates, inactive] = await Promise.all([
    n(`SELECT COUNT(*) AS n ${BRANDS_WITHOUT_MOLECULE}`),
    productsOn ? n("SELECT COUNT(*) AS n FROM brands b WHERE b.status = 'active' AND NOT EXISTS (SELECT 1 FROM products p WHERE p.brand_id = b.id)") : zero,
    productsOn ? n("SELECT COUNT(*) AS n FROM products p WHERE p.molecule_id IS NULL OR p.therapy_area_id IS NULL") : zero,
    productsOn ? n("SELECT COUNT(*) AS n FROM skus s WHERE s.product_id IS NULL") : zero,
    productsOn ? n(`SELECT COUNT(*) AS n FROM (${DUPLICATE_CODE_GROUPS}) d`) : zero,
    Promise.all(inactiveParentChecksFor(productsOn).map((c) => n(`SELECT COUNT(*) AS n FROM ${c.from} WHERE ${c.where}`))).then((xs) => xs.reduce((a, b) => a + b, 0)),
  ]);
  const counts: Record<QualityCheckKey, number> = {
    brands_without_molecule: noMolecule,
    brands_without_products: brands,
    products_without_classification: products,
    skus_without_product: skus,
    duplicate_product_codes: duplicates,
    active_under_inactive: inactive,
  };
  return qualityChecksFor(productsOn).map((c) => ({ ...c, count: counts[c.key] }));
}

/** The records behind one check (at most QUALITY_RECORD_LIMIT; `total` is the full count). */
export async function qualityRecords(tdb: TenantDb, key: QualityCheckKey): Promise<{ total: number; records: QualityRecord[] }> {
  const lim = QUALITY_RECORD_LIMIT;
  const productsOn = await isProductsEnabledFor(tdb);
  // A product check has nothing to show while the product master is off.
  if (!productsOn && isProductOnlyCheck(key)) return { total: 0, records: [] };
  if (key === "brands_without_molecule") {
    const rows = await tdb.all<{ id: number; name: string; status: string }>(
      `SELECT b.id, b.name, b.status ${BRANDS_WITHOUT_MOLECULE} ORDER BY lower(b.name) LIMIT ${lim}`,
    );
    const total = Number((await tdb.get<{ n: number }>(`SELECT COUNT(*) AS n ${BRANDS_WITHOUT_MOLECULE}`))?.n ?? 0);
    return { total, records: rows.map((r) => ({ type: "brands", id: Number(r.id), name: r.name, code: null, status: r.status, detail: "No molecule" })) };
  }
  if (key === "brands_without_products") {
    const rows = await tdb.all<{ id: number; name: string; status: string }>(
      `SELECT b.id, b.name, b.status FROM brands b
        WHERE b.status = 'active' AND NOT EXISTS (SELECT 1 FROM products p WHERE p.brand_id = b.id)
        ORDER BY lower(b.name) LIMIT ${lim}`,
    );
    const total = Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM brands b WHERE b.status = 'active' AND NOT EXISTS (SELECT 1 FROM products p WHERE p.brand_id = b.id)"))?.n ?? 0);
    return { total, records: rows.map((r) => ({ type: "brands", id: Number(r.id), name: r.name, code: null, status: r.status, detail: "No product yet" })) };
  }
  if (key === "products_without_classification") {
    const rows = await tdb.all<{ id: number; name: string; code: string; status: string; molecule_id: number | null; therapy_area_id: number | null }>(
      `SELECT p.id, p.name, p.code, p.status, p.molecule_id, p.therapy_area_id FROM products p
        WHERE p.molecule_id IS NULL OR p.therapy_area_id IS NULL ORDER BY lower(p.name), p.code LIMIT ${lim}`,
    );
    const total = Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM products p WHERE p.molecule_id IS NULL OR p.therapy_area_id IS NULL"))?.n ?? 0);
    return {
      total,
      records: rows.map((r) => ({
        type: "products", id: Number(r.id), name: r.name, code: r.code, status: r.status,
        detail: [r.molecule_id == null ? "No molecule" : null, r.therapy_area_id == null ? "No therapy area" : null].filter(Boolean).join(", "),
      })),
    };
  }
  if (key === "skus_without_product") {
    const rows = await tdb.all<{ id: number; label: string; code: string; is_active: number; brand_name: string | null }>(
      `SELECT s.id, s.label, s.code, s.is_active, (SELECT b.name FROM brands b WHERE b.id = s.brand_id) AS brand_name
         FROM skus s WHERE s.product_id IS NULL ORDER BY lower(s.code) LIMIT ${lim}`,
    );
    const total = Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM skus s WHERE s.product_id IS NULL"))?.n ?? 0);
    return {
      total,
      records: rows.map((r) => ({
        type: "skus", id: Number(r.id), name: r.label, code: r.code, status: Number(r.is_active) === 1 ? "active" : "inactive",
        detail: r.brand_name ? `Brand ${r.brand_name}, no product` : "No product",
      })),
    };
  }
  if (key === "duplicate_product_codes") {
    const rows = await tdb.all<{ id: number; name: string; code: string; status: string; brand_name: string | null }>(
      `SELECT p.id, p.name, p.code, p.status, (SELECT b.name FROM brands b WHERE b.id = p.brand_id) AS brand_name
         FROM products p
        WHERE EXISTS (SELECT 1 FROM products q WHERE q.brand_id = p.brand_id AND upper(btrim(q.code)) = upper(btrim(p.code)) AND q.id <> p.id)
        ORDER BY p.brand_id, upper(btrim(p.code)), p.id LIMIT ${lim}`,
    );
    const total = Number((await tdb.get<{ n: number }>(`SELECT COUNT(*) AS n FROM (${DUPLICATE_CODE_GROUPS}) d`))?.n ?? 0);
    return { total, records: rows.map((r) => ({ type: "products", id: Number(r.id), name: r.name, code: r.code, status: r.status, detail: `Code ${r.code} is repeated${r.brand_name ? ` in brand ${r.brand_name}` : ""}` })) };
  }
  // active_under_inactive
  const records: QualityRecord[] = [];
  let total = 0;
  for (const c of inactiveParentChecksFor(productsOn)) {
    total += Number((await tdb.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${c.from} WHERE ${c.where}`))?.n ?? 0);
    if (records.length >= lim) continue;
    const rows = await tdb.all<{ id: number; name: string; code: string; status: string; parent_name: string | null }>(
      `SELECT ${c.select} FROM ${c.from} WHERE ${c.where} ORDER BY c.id LIMIT ${lim - records.length}`,
    );
    for (const r of rows) {
      records.push({ type: c.child, id: Number(r.id), name: r.name, code: r.code || null, status: r.status, detail: `Active, but its ${c.parent}${r.parent_name ? ` ${r.parent_name}` : ""} is inactive` });
    }
  }
  return { total, records };
}

// ---------------------------------------------------------------------------
// Hierarchy: Therapy Area > Molecule > Brand > Product > SKU, one level at a time
// ---------------------------------------------------------------------------

export type TreeNodeType = "therapy_area" | "molecule" | "brand" | "product" | "sku";

export interface TreeNode {
  /** Unique in the tree (a brand under two molecules appears twice, once per molecule). */
  key: string;
  type: TreeNodeType;
  id: number;
  name: string;
  code: string | null;
  /** active, inactive (or discontinued, for a brand). */
  status: string;
  active: boolean;
  has_children: boolean;
  /** A short note: the product's variant, a SKU's code type, a molecule's ATC code. */
  detail: string | null;
  /** The ancestors the node sits under, which a new child is created with. */
  context: { therapy_area_id?: number; molecule_id?: number; brand_id?: number; product_id?: number };
}

const node = (n: Omit<TreeNode, "key" | "active"> & { key?: string }): TreeNode => ({
  ...n,
  key: n.key ?? `${n.type}:${n.id}`,
  active: n.status === "active",
});

export const TREE_PARENT_TYPES: readonly TreeNodeType[] = ["therapy_area", "molecule", "brand", "product"];

/** The top-level therapy areas. */
export async function treeRoots(tdb: TenantDb): Promise<TreeNode[]> {
  const rows = await tdb.all<{ id: number; name: string; status: string; n_sub: number; n_mol: number }>(
    `SELECT t.id, t.name, t.status,
            (SELECT COUNT(*) FROM therapy_areas c WHERE c.parent_id = t.id) AS n_sub,
            (SELECT COUNT(*) FROM molecules m WHERE m.therapy_area_id = t.id) AS n_mol
       FROM therapy_areas t WHERE t.parent_id IS NULL ORDER BY lower(t.name), t.id`,
  );
  return rows.map((r) => node({
    type: "therapy_area", id: Number(r.id), name: r.name, code: null, status: r.status,
    has_children: Number(r.n_sub) + Number(r.n_mol) > 0, detail: null, context: {},
  }));
}

/**
 * The children of a node. A therapy area has its sub-areas and its molecules; a molecule has the brands that reach it
 * (a brand that has the molecule of its own, or a product of it); a brand under a molecule has its products of that
 * molecule; a product has its SKUs. `molecule_id` says which molecule a brand was opened under.
 */
export async function treeChildren(
  tdb: TenantDb,
  parent: { type: TreeNodeType; id: number; molecule_id?: number | null },
): Promise<TreeNode[]> {
  if (parent.type === "therapy_area") {
    const [subs, molecules] = await Promise.all([
      tdb.all<{ id: number; name: string; status: string; n_sub: number; n_mol: number }>(
        `SELECT c.id, c.name, c.status,
                (SELECT COUNT(*) FROM therapy_areas g WHERE g.parent_id = c.id) AS n_sub,
                (SELECT COUNT(*) FROM molecules m WHERE m.therapy_area_id = c.id) AS n_mol
           FROM therapy_areas c WHERE c.parent_id = ? ORDER BY lower(c.name), c.id`,
        [parent.id],
      ),
      tdb.all<{ id: number; name: string; code: string | null; status: string; n_products: number; n_brands: number }>(
        `SELECT m.id, m.inn_name AS name, m.atc_code AS code, m.status,
                (SELECT COUNT(*) FROM products p WHERE p.molecule_id = m.id) AS n_products,
                (SELECT COUNT(*) FROM brands b WHERE b.molecule_id = m.id) AS n_brands
           FROM molecules m WHERE m.therapy_area_id = ? ORDER BY lower(m.inn_name), m.id`,
        [parent.id],
      ),
    ]);
    return [
      ...subs.map((r) => node({
        type: "therapy_area", id: Number(r.id), name: r.name, code: null, status: r.status,
        has_children: Number(r.n_sub) + Number(r.n_mol) > 0, detail: "Sub-area", context: {},
      })),
      ...molecules.map((r) => node({
        type: "molecule", id: Number(r.id), name: r.name, code: r.code, status: r.status,
        has_children: Number(r.n_products) + Number(r.n_brands) > 0, detail: null, context: { therapy_area_id: parent.id },
      })),
    ];
  }
  const productsOn = await isProductsEnabledFor(tdb);
  if (parent.type === "molecule") {
    const mol = await tdb.get<{ therapy_area_id: number | null }>("SELECT therapy_area_id FROM molecules WHERE id = ?", [parent.id]);
    const ctx = { molecule_id: parent.id, ...(mol?.therapy_area_id != null ? { therapy_area_id: Number(mol.therapy_area_id) } : {}) };
    if (!productsOn) {
      // Product master off: a brand sits under its own molecule, and its SKUs are its children.
      const brands = await tdb.all<{ id: number; name: string; status: string; n_skus: number }>(
        `SELECT b.id, b.name, b.status, (SELECT COUNT(*) FROM skus s WHERE s.brand_id = b.id) AS n_skus
           FROM brands b WHERE b.molecule_id = ? ORDER BY lower(b.name), b.id`,
        [parent.id],
      );
      return brands.map((r) => node({
        key: `brand:${r.id}@molecule:${parent.id}`,
        type: "brand", id: Number(r.id), name: r.name, code: null, status: r.status,
        has_children: Number(r.n_skus) > 0, detail: null, context: ctx,
      }));
    }
    const rows = await tdb.all<{ id: number; name: string; status: string; n_products: number }>(
      `SELECT b.id, b.name, b.status,
              (SELECT COUNT(*) FROM products p WHERE p.brand_id = b.id AND p.molecule_id = ?) AS n_products
         FROM brands b
        WHERE b.molecule_id = ?
           OR EXISTS (SELECT 1 FROM products q WHERE q.brand_id = b.id AND q.molecule_id = ?)
        ORDER BY lower(b.name), b.id`,
      [parent.id, parent.id, parent.id],
    );
    return rows.map((r) => node({
      key: `brand:${r.id}@molecule:${parent.id}`,
      type: "brand", id: Number(r.id), name: r.name, code: null, status: r.status,
      has_children: Number(r.n_products) > 0, detail: null,
      context: ctx,
    }));
  }
  if (parent.type === "brand" && !productsOn) {
    // Product master off: the brand's SKUs are its children.
    const rows = await tdb.all<{ id: number; label: string; code: string; is_active: number; code_mode: string }>(
      "SELECT s.id, s.label, s.code, s.is_active, s.code_mode FROM skus s WHERE s.brand_id = ? ORDER BY lower(s.code), s.id",
      [parent.id],
    );
    return rows.map((r) => node({
      type: "sku", id: Number(r.id), name: r.label, code: r.code, status: Number(r.is_active) === 1 ? "active" : "inactive",
      has_children: false, detail: r.code_mode === "custom" ? "Custom" : "System",
      context: { brand_id: parent.id },
    }));
  }
  if (parent.type === "brand") {
    const moleculeId = parent.molecule_id != null && Number.isInteger(parent.molecule_id) ? parent.molecule_id : null;
    const rows = await tdb.all<{ id: number; name: string; code: string; sku_variant: string | null; status: string; therapy_area_id: number; molecule_id: number; n_skus: number }>(
      `SELECT p.id, p.name, p.code, p.sku_variant, p.status, p.therapy_area_id, p.molecule_id,
              (SELECT COUNT(*) FROM skus s WHERE s.product_id = p.id) AS n_skus
         FROM products p
        WHERE p.brand_id = ?${moleculeId != null ? " AND p.molecule_id = ?" : ""}
        ORDER BY lower(p.name), lower(COALESCE(p.sku_variant, '')), p.code, p.id`,
      moleculeId != null ? [parent.id, moleculeId] : [parent.id],
    );
    return rows.map((r) => node({
      type: "product", id: Number(r.id), name: r.name, code: r.code, status: r.status,
      has_children: Number(r.n_skus) > 0, detail: r.sku_variant,
      context: { brand_id: parent.id, therapy_area_id: Number(r.therapy_area_id), molecule_id: Number(r.molecule_id), product_id: Number(r.id) },
    }));
  }
  if (parent.type === "product") {
    const product = await tdb.get<{ brand_id: number; therapy_area_id: number; molecule_id: number }>(
      "SELECT brand_id, therapy_area_id, molecule_id FROM products WHERE id = ?", [parent.id],
    );
    const rows = await tdb.all<{ id: number; label: string; code: string; is_active: number; code_mode: string }>(
      "SELECT s.id, s.label, s.code, s.is_active, s.code_mode FROM skus s WHERE s.product_id = ? ORDER BY lower(s.code), s.id",
      [parent.id],
    );
    return rows.map((r) => node({
      type: "sku", id: Number(r.id), name: r.label, code: r.code, status: Number(r.is_active) === 1 ? "active" : "inactive",
      has_children: false, detail: r.code_mode === "custom" ? "Custom" : "System",
      context: product ? { brand_id: Number(product.brand_id), product_id: parent.id } : { product_id: parent.id },
    }));
  }
  return [];
}

// ---------------------------------------------------------------------------
// Products grid (the layout of the Products sheet of the master data upload)
// ---------------------------------------------------------------------------

const PRODUCTS_SHEET = CATALOG_SHEETS.find((s) => s.key === "products")!;
const sheetHeader = (catalogKey: string): string => PRODUCTS_SHEET.columns.find((c) => c.key === catalogKey)!.header;

export type GridKey =
  | "name" | "code" | "product_type" | "sku_variant" | "active" | "brand" | "molecule" | "therapy"
  | "start_date" | "end_date" | "launch_date" | "max_sample_qty" | "min_sample_qty" | "description";

interface GridColumn {
  key: GridKey;
  /** The header, the one the Products sheet of the master data upload uses, so an export can be uploaded again. */
  header: string;
  /** SQL of the text the column filter and the search look in. */
  text: string;
  /** SQL the column sorts by. */
  sort: string;
  /** The cell of an exported row. */
  cell: (p: Product) => string | number;
}

const dateText = (col: string) => `COALESCE(to_char(NULLIF(g.${col}, '')::date, 'FMMM/FMDD/YYYY'), '')`;

/** The columns, in sheet order. The headers come from the catalog sheet itself (masterDataCatalog.ts). */
export const PRODUCT_GRID_COLUMNS: readonly GridColumn[] = [
  { key: "name", header: sheetHeader("name"), text: "g.name", sort: "lower(g.name)", cell: (p) => p.name },
  { key: "code", header: sheetHeader("code"), text: "g.code", sort: "g.code", cell: (p) => p.code },
  { key: "product_type", header: sheetHeader("product_type"), text: "COALESCE(g.product_type, '')", sort: "lower(COALESCE(g.product_type, ''))", cell: (p) => p.product_type ?? "" },
  { key: "sku_variant", header: sheetHeader("sku_variant"), text: "COALESCE(g.sku_variant, '')", sort: "lower(COALESCE(g.sku_variant, ''))", cell: (p) => p.sku_variant ?? "" },
  { key: "active", header: sheetHeader("__active"), text: "CASE WHEN g.status = 'active' THEN 'yes' ELSE 'no' END", sort: "g.status", cell: (p) => (p.status === "active" ? "Yes" : "No") },
  { key: "brand", header: sheetHeader("brand_id"), text: "COALESCE(g.brand_name, '')", sort: "lower(COALESCE(g.brand_name, ''))", cell: (p) => p.brand_name ?? "" },
  { key: "molecule", header: sheetHeader("molecule_id"), text: "COALESCE(g.molecule_name, '')", sort: "lower(COALESCE(g.molecule_name, ''))", cell: (p) => p.molecule_name ?? "" },
  { key: "therapy", header: sheetHeader("therapy_area_id"), text: "COALESCE(g.therapy_area_name, '')", sort: "lower(COALESCE(g.therapy_area_name, ''))", cell: (p) => p.therapy_area_name ?? "" },
  { key: "start_date", header: sheetHeader("start_date"), text: dateText("start_date"), sort: "NULLIF(g.start_date, '')", cell: (p) => toSheetDate(p.start_date) },
  { key: "end_date", header: sheetHeader("end_date"), text: dateText("end_date"), sort: "NULLIF(g.end_date, '')", cell: (p) => toSheetDate(p.end_date) },
  { key: "launch_date", header: sheetHeader("launch_date"), text: dateText("launch_date"), sort: "NULLIF(g.launch_date, '')", cell: (p) => toSheetDate(p.launch_date) },
  { key: "max_sample_qty", header: sheetHeader("max_sample_qty"), text: "COALESCE(CAST(g.max_sample_qty AS text), '')", sort: "g.max_sample_qty", cell: (p) => p.max_sample_qty ?? "" },
  { key: "min_sample_qty", header: sheetHeader("min_sample_qty"), text: "COALESCE(CAST(g.min_sample_qty AS text), '')", sort: "g.min_sample_qty", cell: (p) => p.min_sample_qty ?? "" },
  { key: "description", header: sheetHeader("description"), text: "COALESCE(g.description, '')", sort: "lower(COALESCE(g.description, ''))", cell: (p) => p.description ?? "" },
];

export const GRID_KEYS: readonly GridKey[] = PRODUCT_GRID_COLUMNS.map((c) => c.key);
export const isGridKey = (k: string): k is GridKey => GRID_KEYS.includes(k as GridKey);

export interface GridQuery {
  /** Looks in every column. */
  search?: string | null;
  /** A filter per column: the text the column contains ("yes" or "no" for Active). */
  filters?: Partial<Record<GridKey, string>>;
  sort?: GridKey | null;
  dir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

export const GRID_MAX_PAGE_SIZE = 200;
export const GRID_EXPORT_LIMIT = 50000;

const likeOf = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function gridWhere(q: GridQuery): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const search = q.search?.trim();
  if (search) {
    clauses.push(`(${PRODUCT_GRID_COLUMNS.map((c) => `${c.text} ILIKE ?`).join(" OR ")})`);
    for (let i = 0; i < PRODUCT_GRID_COLUMNS.length; i++) params.push(likeOf(search));
  }
  for (const c of PRODUCT_GRID_COLUMNS) {
    const f = q.filters?.[c.key]?.trim();
    if (!f) continue;
    if (c.key === "active") {
      // Exact, so "no" does not also match the text of another column, and "yes"/"no" are the only choices.
      const want = f.toLowerCase();
      if (want === "yes" || want === "no") clauses.push(`g.status = '${want === "yes" ? "active" : "inactive"}'`);
      continue;
    }
    clauses.push(`${c.text} ILIKE ?`);
    params.push(likeOf(f));
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}

function gridOrder(q: GridQuery): string {
  const col = q.sort ? PRODUCT_GRID_COLUMNS.find((c) => c.key === q.sort) : undefined;
  const dir = q.dir === "desc" ? "DESC" : "ASC";
  const first = col ? `${col.sort} ${dir} NULLS LAST, ` : "";
  return ` ORDER BY ${first}lower(g.name), lower(COALESCE(g.sku_variant, '')), g.code, g.id`;
}

export interface GridResult {
  columns: Array<{ key: GridKey; header: string }>;
  rows: Product[];
  total: number;
  page: number;
  page_size: number;
}

const BASE = `FROM (${PRODUCT_SELECT}) g`;

export async function queryProductsGrid(tdb: TenantDb, q: GridQuery): Promise<GridResult> {
  const pageSize = Math.max(1, Math.min(GRID_MAX_PAGE_SIZE, Math.floor(q.pageSize ?? 50)));
  const page = Math.max(1, Math.floor(q.page ?? 1));
  const where = gridWhere(q);
  const [rows, count] = await Promise.all([
    tdb.all<Record<string, unknown>>(
      `SELECT g.* ${BASE}${where.sql}${gridOrder(q)} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      where.params,
    ),
    tdb.get<{ n: number }>(`SELECT COUNT(*) AS n ${BASE}${where.sql}`, where.params),
  ]);
  return {
    columns: PRODUCT_GRID_COLUMNS.map((c) => ({ key: c.key, header: c.header })),
    rows: rows.map(toProduct),
    total: Number(count?.n ?? 0),
    page,
    page_size: pageSize,
  };
}

/** The filtered, sorted rows as a CSV or an .xlsx whose headers are those of the Products sheet, ready to upload again. */
export async function exportProductsGrid(tdb: TenantDb, q: GridQuery, format: "csv" | "xlsx"): Promise<{ body: Buffer | string; contentType: string; fileName: string }> {
  const where = gridWhere(q);
  const rows = (await tdb.all<Record<string, unknown>>(
    `SELECT g.* ${BASE}${where.sql}${gridOrder(q)} LIMIT ${GRID_EXPORT_LIMIT}`,
    where.params,
  )).map(toProduct);
  const aoa: Array<Array<string | number>> = [
    PRODUCT_GRID_COLUMNS.map((c) => c.header),
    ...rows.map((p) => PRODUCT_GRID_COLUMNS.map((c) => c.cell(p))),
  ];
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  if (format === "csv") {
    // Tenant-entered text goes out as CSV: formula-like cells are neutralised (lib/csvSafe.ts); the upload strips the prefix.
    for (const [addr, cell] of Object.entries(sheet)) {
      if (addr.startsWith("!") || !cell || typeof cell !== "object") continue;
      const c = cell as XLSX.CellObject;
      if (c.t === "s" && typeof c.v === "string" && isFormulaLike(c.v)) {
        c.v = neutraliseCsvFormula(c.v);
        c.w = c.v;
      }
    }
    return { body: XLSX.utils.sheet_to_csv(sheet), contentType: "text/csv; charset=utf-8", fileName: "products.csv" };
  }
  const wb = XLSX.utils.book_new();
  // The sheet is named "Products": the upload finds it by name.
  XLSX.utils.book_append_sheet(wb, sheet, PRODUCTS_SHEET.sheetName);
  return {
    body: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    fileName: "products.xlsx",
  };
}
