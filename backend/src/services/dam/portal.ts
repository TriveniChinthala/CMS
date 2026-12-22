import type { Db } from "../../db/pg/index.js";
import { searchAssets } from "./asset-library.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface PortalConfig {
  id: number;
  tenant_id: number;
  is_enabled: boolean;
  portal_title: string;
  welcome_message: string | null;
  allowed_brand_ids: number[];
  require_login: boolean;
  custom_css: string | null;
  logo_path: string | null;
}

/** Only approved/active assets ever reach the portal. Drafts are invisible. */
const PORTAL_STATUSES = ["approved", "active"];

export async function getPortalConfig(db: Db, tenantId: number): Promise<PortalConfig> {
  const row = await db.get<PortalConfig>("SELECT * FROM brand_portal_config WHERE tenant_id = ?", [
    tenantId,
  ]);
  if (row) return row;
  await db.run("INSERT INTO brand_portal_config (tenant_id) VALUES (?) ON CONFLICT (tenant_id) DO NOTHING", [
    tenantId,
  ]);
  const created = await db.get<PortalConfig>("SELECT * FROM brand_portal_config WHERE tenant_id = ?", [
    tenantId,
  ]);
  if (!created) throw new Error("portal_config_unavailable");
  return created;
}

export async function updatePortalConfig(
  db: Db,
  tenantId: number,
  patch: Record<string, unknown>,
): Promise<PortalConfig> {
  await getPortalConfig(db, tenantId);
  const sets: string[] = [];
  const params: unknown[] = [];
  if ("is_enabled" in patch) { sets.push("is_enabled = ?"); params.push(patch.is_enabled === true); }
  if ("require_login" in patch) { sets.push("require_login = ?"); params.push(patch.require_login === true); }
  if ("portal_title" in patch) { sets.push("portal_title = ?"); params.push(String(patch.portal_title ?? "Brand Asset Portal")); }
  if ("welcome_message" in patch) { sets.push("welcome_message = ?"); params.push(patch.welcome_message ? String(patch.welcome_message) : null); }
  if ("custom_css" in patch) { sets.push("custom_css = ?"); params.push(patch.custom_css ? String(patch.custom_css) : null); }
  if ("allowed_brand_ids" in patch) {
    sets.push("allowed_brand_ids = ?");
    params.push(JSON.stringify(Array.isArray(patch.allowed_brand_ids) ? patch.allowed_brand_ids : []));
  }
  if (sets.length > 0) {
    params.push(tenantId);
    await db.run(`UPDATE brand_portal_config SET ${sets.join(", ")} WHERE tenant_id = ?`, params);
  }
  return getPortalConfig(db, tenantId);
}

/**
 * Brands a portal user may see: the intersection of the portal's allow-list
 * (empty = all) with the user's own division-brand scope (empty = all). The
 * division scope mirrors how division_brands already limits content elsewhere.
 */
export async function brandsForPortalUser(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<Array<{ id: number; name: string; asset_count: number }>> {
  const config = await getPortalConfig(db, tenantId);
  const allowed = Array.isArray(config.allowed_brand_ids) ? config.allowed_brand_ids.map(Number) : [];

  const scoped = await db.all<{ brand_id: number }>(
    `SELECT DISTINCT db.brand_id
       FROM user_divisions ud
       JOIN division_brands db ON db.division_id = ud.division_id AND db.tenant_id = ud.tenant_id
      WHERE ud.tenant_id = ? AND ud.user_id = ?`,
    [tenantId, userId],
  );
  const scopedIds = scoped.map((s) => s.brand_id);

  const where: string[] = ["b.tenant_id = ?", "b.status = 'active'"];
  const params: unknown[] = [tenantId];
  if (allowed.length > 0) { where.push("b.id = ANY(?)"); params.push(allowed); }
  if (scopedIds.length > 0) { where.push("b.id = ANY(?)"); params.push(scopedIds); }

  return db.all<{ id: number; name: string; asset_count: number }>(
    `SELECT b.id, b.name,
            (SELECT COUNT(*) FROM assets a
               LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
              WHERE a.tenant_id = b.tenant_id AND a.deleted_at IS NULL
                AND a.asset_status = ANY(?)
                AND COALESCE(a.brand_id, d.brand_id) = b.id) AS asset_count
       FROM brands b
      WHERE ${where.join(" AND ")}
      ORDER BY b.name`,
    [PORTAL_STATUSES, ...params],
  );
}

export interface PortalCategories {
  brands: Array<{ id: number; name: string; asset_count: number }>;
  content_types: Array<{ value: string; count: number }>;
  countries: Array<{ value: string; count: number }>;
  collections: Array<{ id: number; name: string; asset_count: number }>;
  latest_count: number;
}

export async function getPortalCategories(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<PortalCategories> {
  const brands = await brandsForPortalUser(db, tenantId, userId);
  const search = await searchPortalAssets(db, tenantId, userId, { pageSize: 1 });

  const collections = await db.all<{ id: number; name: string; asset_count: number }>(
    `SELECT c.id, c.name,
            (SELECT COUNT(*) FROM asset_collection_items i WHERE i.collection_id = c.id) AS asset_count
       FROM asset_collections c
      WHERE c.tenant_id = ? AND c.is_public = true
      ORDER BY c.name`,
    [tenantId],
  );

  return {
    brands,
    content_types: search.facets.asset_type.map((f) => ({ value: f.value, count: f.count })),
    countries: search.facets.country.map((f) => ({ value: f.value, count: f.count })),
    collections,
    latest_count: search.total,
  };
}

export interface PortalSearchOptions {
  q?: string;
  brandId?: number;
  assetType?: string;
  countryCode?: string;
  collectionId?: number;
  page?: number;
  pageSize?: number;
}

/**
 * Portal search is the library search with the approval filter and the user's
 * brand scope forced on — a caller cannot widen either through query params.
 */
export async function searchPortalAssets(
  db: Db,
  tenantId: number,
  userId: number,
  options: PortalSearchOptions,
) {
  const brands = await brandsForPortalUser(db, tenantId, userId);
  const allowedBrandIds = brands.map((b) => b.id);
  const requestedBrand = options.brandId;
  // A requested brand outside the user's scope yields nothing, never a wider set.
  const brandIds = requestedBrand
    ? allowedBrandIds.includes(requestedBrand) ? [requestedBrand] : [-1]
    : allowedBrandIds.length > 0 ? allowedBrandIds : undefined;

  return searchAssets(db, tenantId, {
    q: options.q,
    statuses: PORTAL_STATUSES,
    brandIds,
    assetTypes: options.assetType ? [options.assetType] : undefined,
    countryCodes: options.countryCode ? [options.countryCode] : undefined,
    collectionId: options.collectionId,
    sortBy: "uploaded_at",
    sortOrder: "desc",
    page: options.page ?? 1,
    pageSize: options.pageSize ?? 48,
  });
}

/** Portal visibility gate for a single asset, used before serving a download. */
export async function portalCanAccessAsset(
  db: Db,
  tenantId: number,
  userId: number,
  assetId: number,
): Promise<boolean> {
  const brands = await brandsForPortalUser(db, tenantId, userId);
  const allowedBrandIds = brands.map((b) => b.id);
  const where: string[] = [
    "a.tenant_id = ?",
    "a.id = ?",
    "a.deleted_at IS NULL",
    "a.asset_status = ANY(?)",
  ];
  const params: unknown[] = [tenantId, assetId, PORTAL_STATUSES];
  if (allowedBrandIds.length > 0) {
    where.push("COALESCE(a.brand_id, d.brand_id) = ANY(?)");
    params.push(allowedBrandIds);
  }
  const row = await db.get<{ id: number }>(
    `SELECT a.id
       FROM assets a
       LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
      WHERE ${where.join(" AND ")}
      LIMIT 1`,
    params,
  );
  return row != null;
}
