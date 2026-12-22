// ---------------------------------------------------------------------------
// Products (Reference Data > Products)
//
// A product record is ONE ROW PER PRODUCT CODE, like the Salesforce product master sheet: brand, therapy area, molecule,
// product name, product code, product type, SKU variant label (AB, ABB, B, BB ...), description, status, dates and
// sample quantities. The name repeats across rows; the code identifies the row within its brand. For example brand
// ACAROID, name "ACAROID DF", type "DF 100%" has the codes VI00374 (AB), VI00375 (ABB), VI00376 (B) and VI00377 (BB).
//
// Rules (the API, the screen and the master data import all go through this file):
//   - brand, therapy area and molecule exist in the tenant, and the molecule belongs to the therapy area;
//   - every row of the same brand and name has the same therapy area and molecule;
//   - name 1-120 characters; code 1-40 characters of letters, digits and - _ . , stored trimmed and upper case, unique
//     within the brand; a SKU variant label is at most 20 characters and unique within the brand and name;
//   - dates are real dates (YYYY-MM-DD), the end date is not before the start date; quantities are whole numbers >= 0;
//   - an optional field left empty is stored as NULL;
//   - a product that something uses (PRODUCT_REFERENCES) keeps its brand and cannot be deleted: deactivate it instead.
//
// The SKU variant label is only a label. It is not a SKU record and not a SKU code.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../db/pg/tenantDb.js";

export const PRODUCT_NAME_MAX = 120;
export const PRODUCT_CODE_MAX = 40;
export const PRODUCT_TYPE_MAX = 120;
export const SKU_VARIANT_MAX = 20;
export const PRODUCT_DESCRIPTION_MAX = 2000;

export type ProductStatus = "active" | "inactive";

/** An error the product screens can show: an HTTP status, a stable code, a message and, optionally, per-field messages. */
export class ProductError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly fields?: Record<string, string>,
  ) {
    super(message);
    this.name = "ProductError";
  }
}

export interface Product {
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
  description: string | null;
  status: ProductStatus;
  start_date: string | null;
  end_date: string | null;
  launch_date: string | null;
  max_sample_qty: number | null;
  min_sample_qty: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProductWithUsage extends Product {
  /** What uses the product (documents, SKUs, Approved Email templates). A used product cannot be deleted. */
  usage: ProductUsage;
}

// Scalar subqueries instead of joins: the tenantDb rewriter scopes every table it sees, and a LEFT JOIN on an optional
// parent would drop the row (see services/relationalReferenceData.ts getBrandHierarchy).
export const PRODUCT_SELECT = `SELECT p.id, p.brand_id,
         (SELECT b.name FROM brands b WHERE b.id = p.brand_id) AS brand_name,
         p.therapy_area_id,
         (SELECT ta.name FROM therapy_areas ta WHERE ta.id = p.therapy_area_id) AS therapy_area_name,
         p.molecule_id,
         (SELECT m.inn_name FROM molecules m WHERE m.id = p.molecule_id) AS molecule_name,
         p.name, p.code, p.product_type, p.sku_variant, p.description, p.status,
         p.start_date, p.end_date, p.launch_date, p.max_sample_qty, p.min_sample_qty,
         p.created_at, p.updated_at
    FROM products p`;

export function toProduct(r: Record<string, unknown>): Product {
  const int = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    id: Number(r.id),
    brand_id: Number(r.brand_id),
    brand_name: (r.brand_name as string | null) ?? null,
    therapy_area_id: Number(r.therapy_area_id),
    therapy_area_name: (r.therapy_area_name as string | null) ?? null,
    molecule_id: Number(r.molecule_id),
    molecule_name: (r.molecule_name as string | null) ?? null,
    name: String(r.name),
    code: String(r.code),
    product_type: (r.product_type as string | null) ?? null,
    sku_variant: (r.sku_variant as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    status: r.status === "inactive" ? "inactive" : "active",
    start_date: (r.start_date as string | null) ?? null,
    end_date: (r.end_date as string | null) ?? null,
    launch_date: (r.launch_date as string | null) ?? null,
    max_sample_qty: int(r.max_sample_qty),
    min_sample_qty: int(r.min_sample_qty),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/**
 * The tables whose `product_id` column points at a product. A product named by any of them is "used": it keeps its
 * brand and cannot be deleted. Each later feature that links to a product adds its table here.
 */
export const PRODUCT_REFERENCES: ReadonlyArray<{ table: string; key: keyof Omit<ProductUsage, "total"> }> = [
  { table: "skus", key: "skus" },
  { table: "documents", key: "documents" },
  { table: "crm_email_template_lifecycle", key: "emailTemplates" },
];

export interface ProductUsage {
  documents: number;
  skus: number;
  emailTemplates: number;
  total: number;
}

export async function productUsage(tdb: TenantDb, productId: number): Promise<ProductUsage> {
  const usage: ProductUsage = { documents: 0, skus: 0, emailTemplates: 0, total: 0 };
  for (const ref of PRODUCT_REFERENCES) {
    const row = await tdb.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${ref.table} WHERE product_id = ?`, [productId]);
    usage[ref.key] += Number(row?.n ?? 0);
  }
  usage.total = usage.documents + usage.skus + usage.emailTemplates;
  return usage;
}

/** Usage of every product of the tenant that has any. */
async function usageByProduct(tdb: TenantDb): Promise<Map<number, ProductUsage>> {
  const out = new Map<number, ProductUsage>();
  for (const ref of PRODUCT_REFERENCES) {
    const rows = await tdb.all<{ product_id: number; n: number }>(
      `SELECT product_id, COUNT(*) AS n FROM ${ref.table} WHERE product_id IS NOT NULL GROUP BY product_id`,
    );
    for (const r of rows) {
      const id = Number(r.product_id);
      const u = out.get(id) ?? { documents: 0, skus: 0, emailTemplates: 0, total: 0 };
      u[ref.key] += Number(r.n);
      u.total = u.documents + u.skus + u.emailTemplates;
      out.set(id, u);
    }
  }
  return out;
}

/** "2 documents and 1 SKU", for the messages that say why a product is locked. */
export function describeProductUsage(u: ProductUsage): string {
  const parts: string[] = [];
  const add = (n: number, one: string, many: string) => { if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`); };
  add(u.documents, "document", "documents");
  add(u.skus, "SKU", "SKUs");
  add(u.emailTemplates, "Approved Email template", "Approved Email templates");
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** A product code as it is stored: trimmed and upper case. */
export function normaliseProductCode(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase() : typeof raw === "number" ? String(raw) : "";
}

export function productCodeProblem(code: string): string | null {
  if (!code) return "Product code is required.";
  if (code.length > PRODUCT_CODE_MAX) return `Product code must be at most ${PRODUCT_CODE_MAX} characters.`;
  if (!/^[A-Z0-9._-]+$/.test(code)) return "Product code may contain letters, digits and - _ . only.";
  return null;
}

/** A real calendar date in ISO form, or null when it is not one. */
export function isoDateOrNull(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1900 || y > 2999 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** YYYY-MM-DD (what the date inputs of the screen send). */
export function parseIsoDate(raw: string): string | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.trim());
  return m ? isoDateOrNull(Number(m[1]), Number(m[2]), Number(m[3])) : null;
}

/**
 * m/d/yyyy, the date format of the Salesforce product sheet. m/d/yy (how Excel shows a date cell by default, read as
 * 20yy) and YYYY-MM-DD are accepted too.
 */
export function parseSheetDate(raw: string): string | null {
  const s = raw.trim();
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(s);
  if (us) {
    const year = us[3]!.length === 2 ? 2000 + Number(us[3]) : Number(us[3]);
    return isoDateOrNull(year, Number(us[1]), Number(us[2]));
  }
  return parseIsoDate(s);
}

/** An ISO date as the sheet writes it (m/d/yyyy). */
export function toSheetDate(iso: string | null): string {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : "";
}

/** The relational and descriptive values of a product, as they are stored. */
export interface ProductValues {
  brand_id: number;
  therapy_area_id: number;
  molecule_id: number;
  name: string;
  code: string;
  product_type: string | null;
  sku_variant: string | null;
  description: string | null;
  status: ProductStatus;
  start_date: string | null;
  end_date: string | null;
  launch_date: string | null;
  max_sample_qty: number | null;
  min_sample_qty: number | null;
}

function toPositiveInt(raw: unknown): number | null {
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

const blank = (raw: unknown) => raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");

/**
 * Check a request body and report every wrong field at once. Relations are checked separately (checkProductRelations),
 * because they need the database.
 */
export function parseProductInput(body: unknown): ProductValues {
  const src = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const fields: Record<string, string> = {};

  const id = (key: string, label: string) => {
    const n = toPositiveInt(src[key]);
    if (!n) fields[key] = `Select a ${label}.`;
    return n ?? 0;
  };
  const brand_id = id("brand_id", "brand");
  const therapy_area_id = id("therapy_area_id", "therapy area");
  const molecule_id = id("molecule_id", "molecule");

  const name = typeof src.name === "string" ? src.name.replace(/\s+/g, " ").trim() : "";
  if (!name) fields.name = "Product name is required.";
  else if (name.length > PRODUCT_NAME_MAX) fields.name = `Product name must be at most ${PRODUCT_NAME_MAX} characters.`;

  const code = normaliseProductCode(src.code);
  const codeProblem = productCodeProblem(code);
  if (codeProblem) fields.code = codeProblem;

  const optionalText = (key: string, label: string, max: number): string | null => {
    const raw = src[key];
    if (blank(raw)) return null;
    if (typeof raw !== "string" && typeof raw !== "number") { fields[key] = `${label} must be text.`; return null; }
    const v = String(raw).replace(/\s+/g, " ").trim();
    if (v.length > max) fields[key] = `${label} must be at most ${max} characters.`;
    return v;
  };
  const product_type = optionalText("product_type", "Product type", PRODUCT_TYPE_MAX);
  const sku_variant = optionalText("sku_variant", "SKU variant", SKU_VARIANT_MAX);

  let description: string | null = null;
  if (!blank(src.description)) {
    if (typeof src.description !== "string") fields.description = "Description must be text.";
    else {
      description = src.description.trim();
      if (description.length > PRODUCT_DESCRIPTION_MAX) fields.description = `Description must be at most ${PRODUCT_DESCRIPTION_MAX} characters.`;
    }
  }

  let status: ProductStatus = "active";
  if (!blank(src.status)) {
    if (src.status === "active" || src.status === "inactive") status = src.status;
    else fields.status = "Status must be active or inactive.";
  }

  const date = (key: string, label: string): string | null => {
    const raw = src[key];
    if (blank(raw)) return null;
    const v = typeof raw === "string" ? parseIsoDate(raw) : null;
    if (!v) fields[key] = `${label} is not a valid date (YYYY-MM-DD).`;
    return v;
  };
  const start_date = date("start_date", "Start date");
  const end_date = date("end_date", "End date");
  const launch_date = date("launch_date", "Launch date");
  if (start_date && end_date && end_date < start_date) fields.end_date = "End date cannot be before the start date.";

  const qty = (key: string, label: string): number | null => {
    const raw = src[key];
    if (blank(raw)) return null;
    const n = typeof raw === "string" ? Number(raw.trim()) : raw;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      fields[key] = `${label} must be a whole number, 0 or more.`;
      return null;
    }
    return n;
  };
  const max_sample_qty = qty("max_sample_qty", "Max sample order qty");
  const min_sample_qty = qty("min_sample_qty", "Min sample order qty");
  if (max_sample_qty !== null && min_sample_qty !== null && min_sample_qty > max_sample_qty) {
    fields.min_sample_qty = "Min sample order qty cannot be more than the max.";
  }

  if (Object.keys(fields).length > 0) throw new ProductError(400, "invalid_product", "The product is invalid.", fields);
  return {
    brand_id, therapy_area_id, molecule_id, name, code, product_type, sku_variant, description, status,
    start_date, end_date, launch_date, max_sample_qty, min_sample_qty,
  };
}

// ---------------------------------------------------------------------------
// Relations and the rules that span rows
// ---------------------------------------------------------------------------

/**
 * Brand, therapy area and molecule exist in the tenant, are active, and the molecule belongs to the therapy area.
 * Returns the per-field messages (empty when all is well).
 *
 * An inactive parent cannot be chosen for a product. `current` is the product being edited: a parent it already has stays
 * acceptable after it was deactivated, so an existing product can still be saved (a new product has no `current`).
 */
export async function checkProductRelations(
  tdb: TenantDb,
  v: Pick<ProductValues, "brand_id" | "therapy_area_id" | "molecule_id">,
  current?: Pick<ProductValues, "brand_id" | "therapy_area_id" | "molecule_id"> | null,
): Promise<Record<string, string>> {
  const fields: Record<string, string> = {};
  const brand = await tdb.get<{ id: number; status: string }>("SELECT id, status FROM brands WHERE id = ?", [v.brand_id]);
  if (!brand) fields.brand_id = "This brand does not exist.";
  else if (brand.status !== "active" && v.brand_id !== current?.brand_id) fields.brand_id = "This brand is inactive. Select an active brand.";
  const ta = await tdb.get<{ id: number; name: string; status: string }>("SELECT id, name, status FROM therapy_areas WHERE id = ?", [v.therapy_area_id]);
  if (!ta) fields.therapy_area_id = "This therapy area does not exist.";
  else if (ta.status !== "active" && v.therapy_area_id !== current?.therapy_area_id) fields.therapy_area_id = "This therapy area is inactive. Select an active therapy area.";
  const molecule = await tdb.get<{ id: number; inn_name: string; therapy_area_id: number | null; status: string }>(
    "SELECT id, inn_name, therapy_area_id, status FROM molecules WHERE id = ?",
    [v.molecule_id],
  );
  if (!molecule) fields.molecule_id = "This molecule does not exist.";
  else if (molecule.status !== "active" && v.molecule_id !== current?.molecule_id) fields.molecule_id = `Molecule ${molecule.inn_name} is inactive. Select an active molecule.`;
  else if (ta && molecule.therapy_area_id !== ta.id) {
    fields.molecule_id = `Molecule ${molecule.inn_name} does not belong to therapy area ${ta.name}.`;
  }
  return fields;
}

/** The other rows with this brand and name (any case), excluding `exceptId`. */
async function nameSiblings(tdb: TenantDb, brandId: number, name: string, exceptId: number | null) {
  return tdb.all<{ id: number; code: string; therapy_area_id: number; molecule_id: number; sku_variant: string | null }>(
    `SELECT id, code, therapy_area_id, molecule_id, sku_variant FROM products
      WHERE brand_id = ? AND lower(name) = lower(?)${exceptId ? " AND id <> ?" : ""}
      ORDER BY id`,
    exceptId ? [brandId, name, exceptId] : [brandId, name],
  );
}

/**
 * The rules that span rows: the code is unique in the brand, the variant label is unique in the brand and name, and the
 * same brand and name keeps one therapy area and molecule (unless `cascadeGroup`, where the caller moves the whole group).
 */
async function checkRowRules(
  tdb: TenantDb,
  v: ProductValues,
  selfId: number | null,
  opts: { cascadeGroup?: boolean } = {},
): Promise<void> {
  const fields: Record<string, string> = {};
  const codeTaken = await tdb.get<{ id: number }>(
    `SELECT id FROM products WHERE brand_id = ? AND code = ?${selfId ? " AND id <> ?" : ""}`,
    selfId ? [v.brand_id, v.code, selfId] : [v.brand_id, v.code],
  );
  if (codeTaken) fields.code = `Product code ${v.code} already exists for this brand.`;

  const siblings = await nameSiblings(tdb, v.brand_id, v.name, selfId);
  if (v.sku_variant) {
    const clash = siblings.find((s) => (s.sku_variant ?? "").toLowerCase() === v.sku_variant!.toLowerCase());
    if (clash) fields.sku_variant = `Product ${v.name} already has the variant ${v.sku_variant} (code ${clash.code}).`;
  }
  if (!opts.cascadeGroup) {
    const other = siblings.find((s) => s.therapy_area_id !== v.therapy_area_id || s.molecule_id !== v.molecule_id);
    if (other) {
      const [ta, mol] = await Promise.all([
        tdb.get<{ name: string }>("SELECT name FROM therapy_areas WHERE id = ?", [other.therapy_area_id]),
        tdb.get<{ inn_name: string }>("SELECT inn_name FROM molecules WHERE id = ?", [other.molecule_id]),
      ]);
      const msg = `The other rows of product ${v.name} have therapy area ${ta?.name ?? "?"} and molecule ${mol?.inn_name ?? "?"}; every row of a product name has the same therapy area and molecule.`;
      if (other.therapy_area_id !== v.therapy_area_id) fields.therapy_area_id = msg;
      if (other.molecule_id !== v.molecule_id) fields.molecule_id = msg;
    }
  }
  if (Object.keys(fields).length > 0) {
    throw new ProductError(fields.code ? 409 : 400, fields.code ? "product_code_exists" : "invalid_product", Object.values(fields)[0]!, fields);
  }
}

async function requireRelations(tdb: TenantDb, v: ProductValues, current?: Pick<ProductValues, "brand_id" | "therapy_area_id" | "molecule_id"> | null): Promise<void> {
  const fields = await checkProductRelations(tdb, v, current);
  if (Object.keys(fields).length > 0) throw new ProductError(400, "invalid_product", Object.values(fields)[0]!, fields);
}

const isUniqueViolation = (err: unknown) => (err as { code?: string } | null)?.code === "23505";

function uniqueViolationError(v: ProductValues): ProductError {
  return new ProductError(409, "product_code_exists", `Product code ${v.code} or variant ${v.sku_variant ?? ""} already exists for this brand.`, {
    code: `Product code ${v.code} already exists for this brand, or the variant is already used for this product name.`,
  });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface ProductFilters {
  brandId?: number | null;
  therapyAreaId?: number | null;
  moleculeId?: number | null;
  status?: ProductStatus | null;
  name?: string | null;
  search?: string | null;
}

function filterSql(f: ProductFilters): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (f.brandId) { clauses.push("p.brand_id = ?"); params.push(f.brandId); }
  if (f.therapyAreaId) { clauses.push("p.therapy_area_id = ?"); params.push(f.therapyAreaId); }
  if (f.moleculeId) { clauses.push("p.molecule_id = ?"); params.push(f.moleculeId); }
  if (f.status) { clauses.push("p.status = ?"); params.push(f.status); }
  if (f.name && f.name.trim()) { clauses.push("lower(p.name) = lower(?)"); params.push(f.name.replace(/\s+/g, " ").trim()); }
  const q = f.search?.trim().toLowerCase();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    clauses.push("(lower(p.name) LIKE ? OR lower(p.code) LIKE ? OR lower(COALESCE(p.product_type, '')) LIKE ? OR lower(COALESCE(p.sku_variant, '')) LIKE ?)");
    params.push(like, like, like, like);
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}

const ORDER = " ORDER BY lower(p.name), lower(COALESCE(p.sku_variant, '')), p.code, p.id";

export async function listProducts(tdb: TenantDb, f: ProductFilters = {}): Promise<ProductWithUsage[]> {
  const { where, params } = filterSql(f);
  const rows = await tdb.all<Record<string, unknown>>(`${PRODUCT_SELECT}${where}${ORDER}`, params);
  const usage = await usageByProduct(tdb);
  return rows.map((r) => {
    const p = toProduct(r);
    return { ...p, usage: usage.get(p.id) ?? { documents: 0, skus: 0, emailTemplates: 0, total: 0 } };
  });
}

/**
 * What a form needs: the brand's products (active ones unless `status` says otherwise), ordered by name then variant.
 * No brand gives an empty list.
 */
export async function listProductsForForm(
  tdb: TenantDb,
  f: { brandId: number | null; name?: string | null; status?: ProductStatus | "all" | null },
): Promise<Product[]> {
  if (!f.brandId) return [];
  const status = f.status === "all" ? null : (f.status ?? "active");
  const { where, params } = filterSql({ brandId: f.brandId, name: f.name ?? null, status });
  return (await tdb.all<Record<string, unknown>>(`${PRODUCT_SELECT}${where}${ORDER}`, params)).map(toProduct);
}

export async function getProduct(tdb: TenantDb, id: number): Promise<Product | null> {
  const row = await tdb.get<Record<string, unknown>>(`${PRODUCT_SELECT} WHERE p.id = ?`, [id]);
  return row ? toProduct(row) : null;
}

async function requireProduct(tdb: TenantDb, id: number): Promise<Product> {
  const p = await getProduct(tdb, id);
  if (!p) throw new ProductError(404, "product_not_found", "This product does not exist.");
  return p;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const COLUMNS = [
  "brand_id", "therapy_area_id", "molecule_id", "name", "code", "product_type", "sku_variant", "description", "status",
  "start_date", "end_date", "launch_date", "max_sample_qty", "min_sample_qty",
] as const;

export async function createProduct(tdb: TenantDb, v: ProductValues): Promise<Product> {
  await requireRelations(tdb, v);
  await checkRowRules(tdb, v, null);
  try {
    const res = await tdb.run(
      `INSERT INTO products (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
      COLUMNS.map((c) => v[c]),
    );
    return requireProduct(tdb, Number(res.lastInsertRowid));
  } catch (err) {
    if (isUniqueViolation(err)) throw uniqueViolationError(v);
    throw err;
  }
}

export interface ProductUpdateResult {
  before: Product;
  after: Product;
  /** Other rows of the same brand and name whose therapy area and molecule followed this edit. */
  variantsUpdated: number;
}

/**
 * Change a product. When the therapy area or molecule changes and the name stays, the other rows of the same brand and
 * name follow (they always share them). Moving a row to another name must match that name's therapy area and molecule.
 * A used product cannot change brand.
 */
export async function updateProduct(tdb: TenantDb, id: number, v: ProductValues): Promise<ProductUpdateResult> {
  const before = await requireProduct(tdb, id);
  if (v.brand_id !== before.brand_id) {
    const usage = await productUsage(tdb, id);
    if (usage.total > 0) {
      throw new ProductError(409, "product_in_use", `This product is used by ${describeProductUsage(usage)}, so its brand cannot change.`, {
        brand_id: `Used by ${describeProductUsage(usage)}: the brand cannot change.`,
      });
    }
  }
  await requireRelations(tdb, v, before);
  const sameGroup = v.brand_id === before.brand_id && v.name.toLowerCase() === before.name.toLowerCase();
  const relationsChanged = v.therapy_area_id !== before.therapy_area_id || v.molecule_id !== before.molecule_id;
  const cascadeGroup = sameGroup && relationsChanged;
  await checkRowRules(tdb, v, id, { cascadeGroup });
  let variantsUpdated = 0;
  try {
    await tdb.run(
      `UPDATE products SET ${COLUMNS.map((c) => `${c} = ?`).join(", ")},
              updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = ?`,
      [...COLUMNS.map((c) => v[c]), id],
    );
    if (cascadeGroup) {
      const res = await tdb.run(
        `UPDATE products SET therapy_area_id = ?, molecule_id = ?,
                updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
          WHERE brand_id = ? AND lower(name) = lower(?) AND id <> ?`,
        [v.therapy_area_id, v.molecule_id, v.brand_id, v.name, id],
      );
      variantsUpdated = res.changes;
    }
  } catch (err) {
    if (isUniqueViolation(err)) throw uniqueViolationError(v);
    throw err;
  }
  return { before, after: await requireProduct(tdb, id), variantsUpdated };
}

export async function setProductStatus(tdb: TenantDb, id: number, status: ProductStatus): Promise<{ before: Product; after: Product }> {
  const before = await requireProduct(tdb, id);
  await tdb.run(
    "UPDATE products SET status = ?, updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?",
    [status, id],
  );
  return { before, after: await requireProduct(tdb, id) };
}

/** Delete an unused product. A used one answers 409: deactivate it instead. */
export async function deleteProduct(tdb: TenantDb, id: number): Promise<Product> {
  const product = await requireProduct(tdb, id);
  const inUse = (usage: string) =>
    new ProductError(409, "product_in_use", `Cannot delete ${product.name} (${product.code}): it is used by ${usage}. Deactivate it instead.`);
  const usage = await productUsage(tdb, id);
  if (usage.total > 0) throw inUse(describeProductUsage(usage));
  try {
    await tdb.run("DELETE FROM products WHERE id = ?", [id]);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "23503") throw inUse("other records");
    throw err;
  }
  return product;
}
