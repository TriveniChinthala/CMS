import type { Db } from "../../db/pg/index.js";

// See packshot-service.ts for why DAM services take the raw Db plus an explicit
// tenantId instead of the tenant wrapper. It matters most here: the faceted
// search uses `@@` and jsonb functions the wrapper's SQL parser rejects.

export interface AssetSearchFilters {
  q?: string;
  assetTypes?: string[];
  statuses?: string[];
  brandIds?: number[];
  therapyIds?: number[];
  countryCodes?: string[];
  channels?: string[];
  formats?: string[];
  colors?: string[];
  rightsStatus?: string;
  uploadedAfter?: string;
  uploadedBefore?: string;
  collectionId?: number;
  standaloneOnly?: boolean;
  includeDrafts?: boolean;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
  pageSize?: number;
}

export interface AssetSearchRow {
  id: number;
  document_id: number | null;
  document_number: string | null;
  file_name: string;
  mime_type: string;
  file_path: string;
  file_size: number;
  asset_type: string | null;
  asset_status: string | null;
  format: string | null;
  width_px: number | null;
  height_px: number | null;
  duration_seconds: number | null;
  orientation: string | null;
  expiry_date: string | null;
  uploaded_at: string;
  uploaded_by_name: string | null;
  brand_id: number | null;
  brand_name: string | null;
  therapy_area_id: number | null;
  tags: string[];
  ai_tags: string[];
  dominant_colors: string[];
  description: string | null;
  alt_text: string | null;
  download_count: number;
  usage_count: number;
  rights_status: string;
}

export interface FacetBucket {
  value: string;
  label?: string;
  count: number;
}

export interface AssetFacets {
  asset_type: FacetBucket[];
  status: FacetBucket[];
  brand: FacetBucket[];
  therapy: FacetBucket[];
  country: FacetBucket[];
  channel: FacetBucket[];
  format: FacetBucket[];
  rights_status: FacetBucket[];
  color: FacetBucket[];
}

export interface AssetSearchResult {
  assets: AssetSearchRow[];
  facets: AssetFacets;
  total: number;
  page: number;
  page_size: number;
}

/** `split_part(x, '.', -1)` needs PG14; this regex form works everywhere. */
const FORMAT_EXPR = "lower(substring(a.file_name from '[.]([A-Za-z0-9]+)$'))";

/**
 * Rights posture for an asset, derived from its active asset_rights row:
 *   restricted — an expired licence/release/consent, or an explicit
 *                geographic/channel restriction
 *   expiring   — licence or consent lapses within 90 days
 *   clear      — everything else (including assets with no rights record)
 */
const RIGHTS_EXPR = `
  CASE
    WHEN EXISTS (
      SELECT 1 FROM asset_rights r
       WHERE r.asset_id = a.id AND r.tenant_id = a.tenant_id AND r.is_active = true
         AND (
           (r.license_expiry_date IS NOT NULL AND r.license_expiry_date < CURRENT_DATE)
           OR (r.model_release_expiry IS NOT NULL AND r.model_release_expiry < CURRENT_DATE)
           OR (r.patient_consent_expiry IS NOT NULL AND r.patient_consent_expiry < CURRENT_DATE)
           OR r.consent_withdrawal_date IS NOT NULL
           OR jsonb_array_length(COALESCE(r.geographic_restrictions, '[]'::jsonb)) > 0
           OR jsonb_array_length(COALESCE(r.channel_restrictions, '[]'::jsonb)) > 0
         )
    ) THEN 'restricted'
    WHEN EXISTS (
      SELECT 1 FROM asset_rights r
       WHERE r.asset_id = a.id AND r.tenant_id = a.tenant_id AND r.is_active = true
         AND (
           (r.license_expiry_date IS NOT NULL AND r.license_expiry_date <= CURRENT_DATE + INTERVAL '90 days')
           OR (r.patient_consent_expiry IS NOT NULL AND r.patient_consent_expiry <= CURRENT_DATE + INTERVAL '90 days')
         )
    ) THEN 'expiring'
    ELSE 'clear'
  END`;

const SORTABLE: Record<string, string> = {
  uploaded_at: "a.uploaded_at",
  file_name: "a.file_name",
  file_size: "a.file_size",
  asset_type: "a.asset_type",
  expiry_date: "a.expiry_date",
  relevance: "a.uploaded_at",
};

interface WhereClause {
  sql: string;
  params: unknown[];
  joins: string;
}

/**
 * Every optional filter is appended conditionally rather than parameterised as
 * a nullable comparison — binding a genuine NULL into `? IS NULL` fails in
 * Postgres with "could not determine data type of parameter".
 */
function buildWhere(tenantId: number, f: AssetSearchFilters): WhereClause {
  const where: string[] = ["a.tenant_id = ?", "a.deleted_at IS NULL"];
  const params: unknown[] = [tenantId];
  let joins = `
    LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
    LEFT JOIN brands b ON b.id = COALESCE(a.brand_id, d.brand_id) AND b.tenant_id = a.tenant_id
    LEFT JOIN users up ON up.id = a.uploaded_by AND up.tenant_id = a.tenant_id`;

  // Latest version per family only — the library browses assets, not history.
  where.push(`(a.root_asset_id IS NULL OR a.asset_version = (
      SELECT MAX(v.asset_version) FROM assets v
       WHERE v.root_asset_id = a.root_asset_id AND v.tenant_id = a.tenant_id))`);

  if (f.q && f.q.trim()) {
    const q = f.q.trim();
    where.push(
      `(a.search_vector @@ plainto_tsquery('english', ?) OR a.file_name ILIKE ? OR a.description ILIKE ?)`,
    );
    params.push(q, `%${q}%`, `%${q}%`);
  }
  if (f.assetTypes?.length) { where.push("a.asset_type = ANY(?)"); params.push(f.assetTypes); }
  if (f.statuses?.length) { where.push("a.asset_status = ANY(?)"); params.push(f.statuses); }
  if (f.brandIds?.length) { where.push("COALESCE(a.brand_id, d.brand_id) = ANY(?)"); params.push(f.brandIds); }
  if (f.therapyIds?.length) {
    where.push("COALESCE(a.therapy_area_id, d.therapy_area_id) = ANY(?)");
    params.push(f.therapyIds);
  }
  if (f.countryCodes?.length) {
    where.push(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(a.approved_countries,'[]'::jsonb)) cc WHERE cc = ANY(?))`);
    params.push(f.countryCodes);
  }
  if (f.channels?.length) {
    where.push(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(a.approved_channels,'[]'::jsonb)) ch WHERE ch = ANY(?))`);
    params.push(f.channels);
  }
  if (f.formats?.length) { where.push(`${FORMAT_EXPR} = ANY(?)`); params.push(f.formats); }
  if (f.colors?.length) {
    where.push(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(a.dominant_colors,'[]'::jsonb)) dc WHERE dc = ANY(?))`);
    params.push(f.colors);
  }
  if (f.rightsStatus) { where.push(`${RIGHTS_EXPR} = ?`); params.push(f.rightsStatus); }
  if (f.uploadedAfter) { where.push("a.uploaded_at >= ?"); params.push(f.uploadedAfter); }
  if (f.uploadedBefore) { where.push("a.uploaded_at <= ?"); params.push(`${f.uploadedBefore} 23:59:59`); }
  if (f.standaloneOnly) where.push("a.document_id IS NULL");
  if (f.collectionId != null) {
    joins += `
    JOIN asset_collection_items aci ON aci.asset_id = a.id AND aci.collection_id = ?`;
    // The join parameter has to land before the WHERE params, so it is applied
    // by the caller via `collectionJoinParam` below rather than pushed here.
  }
  return { sql: where.join(" AND "), params, joins };
}

function normalizeJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

export async function searchAssets(
  db: Db,
  tenantId: number,
  filters: AssetSearchFilters,
): Promise<AssetSearchResult> {
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(filters.pageSize) || 48));
  const { sql: whereSql, params: whereParams, joins } = buildWhere(tenantId, filters);
  const joinParams = filters.collectionId != null ? [filters.collectionId] : [];
  const allParams = [...joinParams, ...whereParams];

  const sortCol = SORTABLE[filters.sortBy ?? "uploaded_at"] ?? SORTABLE.uploaded_at;
  const sortDir = (filters.sortOrder ?? "desc").toLowerCase() === "asc" ? "ASC" : "DESC";

  const rows = await db.all<AssetSearchRow & { tags: unknown; ai_tags: unknown; dominant_colors: unknown }>(
    `SELECT a.id, a.document_id, d.document_number, a.file_name, a.mime_type, a.file_path,
            a.file_size, a.asset_type, a.asset_status, ${FORMAT_EXPR} AS format,
            a.width_px, a.height_px, a.duration_seconds, a.orientation, a.expiry_date,
            a.uploaded_at, up.name AS uploaded_by_name,
            COALESCE(a.brand_id, d.brand_id) AS brand_id, b.name AS brand_name,
            COALESCE(a.therapy_area_id, d.therapy_area_id) AS therapy_area_id,
            a.tags, a.ai_tags, a.dominant_colors, a.description, a.alt_text,
            (SELECT COUNT(*) FROM asset_downloads dl WHERE dl.asset_id = a.id AND dl.tenant_id = a.tenant_id) AS download_count,
            (SELECT COUNT(*) FROM asset_usage au WHERE au.asset_id = a.id AND au.tenant_id = a.tenant_id AND au.is_active = true) AS usage_count,
            ${RIGHTS_EXPR} AS rights_status
       FROM assets a ${joins}
      WHERE ${whereSql}
      ORDER BY ${sortCol} ${sortDir} NULLS LAST, a.id DESC
      LIMIT ? OFFSET ?`,
    [...allParams, pageSize, (page - 1) * pageSize],
  );

  const totalRow = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM assets a ${joins} WHERE ${whereSql}`,
    allParams,
  );

  const facets = await computeFacets(db, joins, whereSql, allParams);

  return {
    assets: rows.map((r) => ({
      ...r,
      tags: normalizeJsonArray(r.tags),
      ai_tags: normalizeJsonArray(r.ai_tags),
      dominant_colors: normalizeJsonArray(r.dominant_colors),
    })),
    facets,
    total: totalRow?.n ?? 0,
    page,
    page_size: pageSize,
  };
}

async function facetQuery(
  db: Db,
  joins: string,
  whereSql: string,
  params: unknown[],
  valueExpr: string,
  labelExpr = "NULL",
  extraFrom = "",
): Promise<FacetBucket[]> {
  const rows = await db.all<{ value: string | null; label: string | null; count: number }>(
    `SELECT ${valueExpr} AS value, ${labelExpr} AS label, COUNT(*) AS count
       FROM assets a ${joins} ${extraFrom}
      WHERE ${whereSql}
      GROUP BY 1, 2
      HAVING ${valueExpr} IS NOT NULL
      ORDER BY count DESC, 1
      LIMIT 50`,
    params,
  );
  return rows.map((r) => ({
    value: String(r.value),
    label: r.label ?? undefined,
    count: Number(r.count),
  }));
}

/**
 * Facet counts are computed over the CURRENT filter set (not per-facet
 * "everything except my own dimension"), which keeps this to one query per
 * dimension. Counts therefore narrow as filters are applied.
 */
async function computeFacets(
  db: Db,
  joins: string,
  whereSql: string,
  params: unknown[],
): Promise<AssetFacets> {
  const [asset_type, status, brand, therapy, format, rights_status, country, channel, color] =
    await Promise.all([
      facetQuery(db, joins, whereSql, params, "a.asset_type"),
      facetQuery(db, joins, whereSql, params, "a.asset_status"),
      facetQuery(db, joins, whereSql, params, "COALESCE(a.brand_id, d.brand_id)::text", "b.name"),
      facetQuery(db, joins, whereSql, params, "COALESCE(a.therapy_area_id, d.therapy_area_id)::text"),
      facetQuery(db, joins, whereSql, params, FORMAT_EXPR),
      facetQuery(db, joins, whereSql, params, RIGHTS_EXPR),
      facetQuery(db, joins, whereSql, params, "cc.value",
        "NULL",
        ", LATERAL jsonb_array_elements_text(COALESCE(a.approved_countries,'[]'::jsonb)) cc(value)"),
      facetQuery(db, joins, whereSql, params, "ch.value",
        "NULL",
        ", LATERAL jsonb_array_elements_text(COALESCE(a.approved_channels,'[]'::jsonb)) ch(value)"),
      facetQuery(db, joins, whereSql, params, "dc.value",
        "NULL",
        ", LATERAL jsonb_array_elements_text(COALESCE(a.dominant_colors,'[]'::jsonb)) dc(value)"),
    ]);
  return { asset_type, status, brand, therapy, country, channel, format, rights_status, color };
}

export interface AssetDetail extends AssetSearchRow {
  approved_countries: string[];
  approved_channels: string[];
  approved_audiences: string[];
  regulatory_classification: string | null;
  fair_balance_status: string | null;
  linked_claim_ids: unknown[];
  pi_version_referenced: string | null;
  approval_code: string | null;
  approved_at: string | null;
  withdrawn_at: string | null;
  withdrawal_reason: string | null;
  archived_at: string | null;
  resolution_dpi: number | null;
  color_space: string | null;
  has_transparency: boolean;
  ai_description: string | null;
  extracted_metadata: Record<string, unknown>;
  phash: string | null;
  storage_provider: string | null;
}

export async function getAssetDetail(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<AssetDetail | undefined> {
  const row = await db.get<AssetDetail & { tags: unknown; ai_tags: unknown; dominant_colors: unknown }>(
    `SELECT a.*, ${FORMAT_EXPR} AS format, d.document_number,
            COALESCE(a.brand_id, d.brand_id) AS brand_id, b.name AS brand_name,
            COALESCE(a.therapy_area_id, d.therapy_area_id) AS therapy_area_id,
            up.name AS uploaded_by_name,
            (SELECT COUNT(*) FROM asset_downloads dl WHERE dl.asset_id = a.id AND dl.tenant_id = a.tenant_id) AS download_count,
            (SELECT COUNT(*) FROM asset_usage au WHERE au.asset_id = a.id AND au.tenant_id = a.tenant_id AND au.is_active = true) AS usage_count,
            ${RIGHTS_EXPR} AS rights_status
       FROM assets a
       LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
       LEFT JOIN brands b ON b.id = COALESCE(a.brand_id, d.brand_id) AND b.tenant_id = a.tenant_id
       LEFT JOIN users up ON up.id = a.uploaded_by AND up.tenant_id = a.tenant_id
      WHERE a.tenant_id = ? AND a.id = ? AND a.deleted_at IS NULL`,
    [tenantId, assetId],
  );
  if (!row) return undefined;
  return {
    ...row,
    tags: normalizeJsonArray(row.tags),
    ai_tags: normalizeJsonArray(row.ai_tags),
    dominant_colors: normalizeJsonArray(row.dominant_colors),
  };
}

// asset_status, approval_code and withdrawal_reason are deliberately NOT here (migration 167): approving an asset
// publishes it publicly, so status moves go through POST /assets/:id/status (services/dam/asset-approval.ts) only.
const TEXT_FIELDS = [
  "description", "alt_text", "asset_type", "regulatory_classification",
  "fair_balance_status", "pi_version_referenced",
] as const;
const JSON_FIELDS = [
  "tags", "approved_countries", "approved_channels", "approved_audiences", "linked_claim_ids",
] as const;
const INT_FIELDS = ["brand_id", "therapy_area_id"] as const;

/** Whitelisted metadata update. Returns the number of rows changed. */
export async function updateAssetMetadata(
  db: Db,
  tenantId: number,
  assetId: number,
  patch: Record<string, unknown>,
): Promise<number> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const field of TEXT_FIELDS) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(patch[field] == null || patch[field] === "" ? null : String(patch[field]));
    }
  }
  for (const field of JSON_FIELDS) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(JSON.stringify(Array.isArray(patch[field]) ? patch[field] : []));
    }
  }
  for (const field of INT_FIELDS) {
    if (field in patch) {
      const n = Number(patch[field]);
      sets.push(`${field} = ?`);
      params.push(Number.isInteger(n) && n > 0 ? n : null);
    }
  }
  if ("expiry_date" in patch) {
    sets.push("expiry_date = ?");
    params.push(patch.expiry_date ? String(patch.expiry_date) : null);
  }
  if (sets.length === 0) return 0;
  params.push(assetId, tenantId);
  const res = await db.run(
    `UPDATE assets SET ${sets.join(", ")} WHERE id = ? AND tenant_id = ?`,
    params,
  );
  return res.changes;
}

export async function softDeleteAsset(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<number> {
  const res = await db.run(
    "UPDATE assets SET deleted_at = NOW(), asset_status = 'archived' WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL",
    [assetId, tenantId],
  );
  return res.changes;
}

// ---------------------------------------------------------------------------
// Saved searches
// ---------------------------------------------------------------------------

export interface SavedSearchRow {
  id: number;
  name: string;
  filters: Record<string, unknown>;
  created_at: string;
}

export async function listSavedSearches(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<SavedSearchRow[]> {
  return db.all<SavedSearchRow>(
    "SELECT id, name, filters, created_at FROM saved_searches WHERE tenant_id = ? AND user_id = ? ORDER BY name",
    [tenantId, userId],
  );
}

export async function createSavedSearch(
  db: Db,
  tenantId: number,
  userId: number,
  name: string,
  filters: unknown,
): Promise<number> {
  const res = await db.run(
    "INSERT INTO saved_searches (tenant_id, user_id, name, filters) VALUES (?, ?, ?, ?)",
    [tenantId, userId, name, JSON.stringify(filters ?? {})],
  );
  return Number(res.lastInsertRowid);
}

export async function deleteSavedSearch(
  db: Db,
  tenantId: number,
  userId: number,
  id: number,
): Promise<number> {
  const res = await db.run(
    "DELETE FROM saved_searches WHERE id = ? AND tenant_id = ? AND user_id = ?",
    [id, tenantId, userId],
  );
  return res.changes;
}
