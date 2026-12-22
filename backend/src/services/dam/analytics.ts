import type { Db } from "../../db/pg/index.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface DamSummary {
  total_assets: number;
  active_assets: number;
  expiring_90d: number;
  expired: number;
  storage_bytes: number;
  downloads_30d: number;
  pending_pack_shots: number;
}

export async function getSummary(db: Db, tenantId: number): Promise<DamSummary> {
  const row = await db.get<DamSummary>(
    `SELECT
       COUNT(*) AS total_assets,
       COUNT(*) FILTER (WHERE asset_status IN ('active','approved')) AS active_assets,
       COUNT(*) FILTER (WHERE expiry_date IS NOT NULL
                          AND expiry_date > CURRENT_DATE
                          AND expiry_date <= CURRENT_DATE + INTERVAL '90 days') AS expiring_90d,
       COUNT(*) FILTER (WHERE asset_status = 'expired'
                          OR (expiry_date IS NOT NULL AND expiry_date <= CURRENT_DATE)) AS expired,
       COALESCE(SUM(file_size), 0) AS storage_bytes
     FROM assets
     WHERE tenant_id = ? AND deleted_at IS NULL`,
    [tenantId],
  );
  const downloads = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM asset_downloads WHERE tenant_id = ? AND downloaded_at >= NOW() - INTERVAL '30 days'",
    [tenantId],
  );
  const packShots = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM pack_shots WHERE tenant_id = ? AND approval_status = 'submitted'",
    [tenantId],
  );
  return {
    total_assets: Number(row?.total_assets ?? 0),
    active_assets: Number(row?.active_assets ?? 0),
    expiring_90d: Number(row?.expiring_90d ?? 0),
    expired: Number(row?.expired ?? 0),
    storage_bytes: Number(row?.storage_bytes ?? 0),
    downloads_30d: Number(downloads?.n ?? 0),
    pending_pack_shots: Number(packShots?.n ?? 0),
  };
}

export interface CountBucket {
  value: string;
  count: number;
  /**
   * Bytes held by this bucket.
   *
   * Added by Roadmap #123, which asks for storage consumption "by file
   * type/brand/department". The existing count answered "how many photographs
   * do we have"; a storage report has to answer "how much disk do the
   * photographs take", and on a library where one video outweighs a thousand
   * PNGs those are different questions with different answers.
   *
   * Purely ADDITIVE — the `value`/`count` pair every existing consumer reads is
   * untouched — so this is an extension of the shipped breakdown rather than a
   * replacement of it.
   */
  bytes: number;
}

export async function getByType(db: Db, tenantId: number): Promise<CountBucket[]> {
  const rows = await db.all<{ value: string; count: string | number; bytes: string | number }>(
    `SELECT COALESCE(asset_type, 'unknown') AS value, COUNT(*) AS count,
            COALESCE(SUM(file_size), 0) AS bytes
       FROM assets WHERE tenant_id = ? AND deleted_at IS NULL
      GROUP BY 1 ORDER BY bytes DESC, count DESC`,
    [tenantId],
  );
  return rows.map((r) => ({
    value: r.value,
    count: Number(r.count),
    // COUNT and SUM come back from node-postgres as bigint strings.
    bytes: Number(r.bytes),
  }));
}

export async function getByStatus(db: Db, tenantId: number): Promise<CountBucket[]> {
  const rows = await db.all<{ value: string; count: string | number; bytes: string | number }>(
    `SELECT COALESCE(asset_status, 'draft') AS value, COUNT(*) AS count,
            COALESCE(SUM(file_size), 0) AS bytes
       FROM assets WHERE tenant_id = ? AND deleted_at IS NULL
      GROUP BY 1 ORDER BY count DESC`,
    [tenantId],
  );
  return rows.map((r) => ({
    value: r.value,
    count: Number(r.count),
    bytes: Number(r.bytes),
  }));
}

// ---------------------------------------------------------------------------
// Storage consumption by brand and by department — Roadmap #123
//
// The file-type breakdown (getByType) and the growth-rate trend
// (getStorageTrend) already shipped. These two are the gap.
//
// WHAT "DEPARTMENT" IS IN THIS SCHEMA
// -----------------------------------
// There is no `department` column anywhere in this database, and no
// `departments` table. The org unit this application actually models is
// `divisions` (001_baseline.sql) — the thing user_divisions assigns people to,
// documents.division_id files content under, and tenant_settings.
// enforce_division_scope gates visibility by. "Department" in the roadmap is
// that concept, so the breakdown is by division and is labelled as such.
//
// HOW AN ASSET REACHES ONE
// ------------------------
// `assets` carries no division of its own; only `documents` does. So an asset's
// department is the division of the document it belongs to, and an asset that
// belongs to no document — a DAM library asset, where `document_id IS NULL` —
// has no department at all.
//
// The tempting alternative was brand → division_brands → divisions, which would
// have given library assets a department too. It was rejected because
// division_brands is MANY-TO-MANY: a brand owned by two divisions would have
// its bytes counted under both, and a "storage consumption" report whose
// buckets sum to more than the total storage is worse than one with an
// honest "Unassigned" bucket. The uploader's own divisions (user_divisions) is
// many-to-many for the same reason and describes who uploaded a file rather
// than what it is for.
//
// So there are three real buckets, and all three are reported rather than
// collapsed:
//   - a named division           — the document is filed under it
//   - "Common"                   — the document exists but has no division,
//                                  which in this schema MEANS the shared
//                                  Common division, not "missing data"
//   - "Unassigned"               — the asset belongs to no document
// Collapsing the last two would report library assets as Common, which is a
// claim about them that nobody made.
// ---------------------------------------------------------------------------

export interface StorageBucket {
  /** divisions.id / brands.id, or null for the catch-all buckets. */
  id: number | null;
  label: string;
  count: number;
  bytes: number;
}

/**
 * Storage by brand.
 *
 * `COALESCE(a.brand_id, d.brand_id)` — an asset's own brand when it has one
 * (DAM library assets set it directly), otherwise the brand of the document it
 * hangs off. That is exactly the expression getMostUsed and getLeastUsed above
 * already use, so the three surfaces agree about which brand an asset belongs
 * to.
 */
export async function getStorageByBrand(db: Db, tenantId: number): Promise<StorageBucket[]> {
  const rows = await db.all<{
    id: number | null; label: string | null; count: string | number; bytes: string | number;
  }>(
    `SELECT COALESCE(a.brand_id, d.brand_id) AS id,
            b.name AS label,
            COUNT(*) AS count,
            COALESCE(SUM(a.file_size), 0) AS bytes
       FROM assets a
       LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
       LEFT JOIN brands b ON b.id = COALESCE(a.brand_id, d.brand_id) AND b.tenant_id = a.tenant_id
      WHERE a.tenant_id = ? AND a.deleted_at IS NULL
      GROUP BY 1, 2
      ORDER BY bytes DESC, count DESC`,
    [tenantId],
  );
  return rows.map((r) => ({
    id: r.id == null ? null : Number(r.id),
    // A brand id that resolves to no row would be a broken FK; label it rather
    // than dropping the bytes, so the buckets still sum to total storage.
    label: r.label ?? (r.id == null ? "Unassigned" : `Brand #${r.id}`),
    count: Number(r.count),
    bytes: Number(r.bytes),
  }));
}

/** Storage by department (= division). See the section header above. */
export async function getStorageByDepartment(db: Db, tenantId: number): Promise<StorageBucket[]> {
  const rows = await db.all<{
    id: number | null; label: string | null; has_document: boolean;
    count: string | number; bytes: string | number;
  }>(
    `SELECT d.division_id AS id,
            dv.name AS label,
            (a.document_id IS NOT NULL AND d.id IS NOT NULL) AS has_document,
            COUNT(*) AS count,
            COALESCE(SUM(a.file_size), 0) AS bytes
       FROM assets a
       LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
       LEFT JOIN divisions dv ON dv.id = d.division_id AND dv.tenant_id = a.tenant_id
      WHERE a.tenant_id = ? AND a.deleted_at IS NULL
      GROUP BY 1, 2, 3
      ORDER BY bytes DESC, count DESC`,
    [tenantId],
  );
  return rows.map((r) => ({
    id: r.id == null ? null : Number(r.id),
    label: r.label
      ?? (r.id != null ? `Division #${r.id}`
        // The distinction the header explains: filed under no division is
        // Common; belonging to no document at all is not filed anywhere.
        : r.has_document ? "Common" : "Unassigned"),
    count: Number(r.count),
    bytes: Number(r.bytes),
  }));
}

export interface UsageRow {
  asset_id: number;
  file_name: string;
  asset_type: string | null;
  brand_name: string | null;
  file_size: number;
  download_count: number;
  uploaded_at: string;
}

export async function getMostUsed(db: Db, tenantId: number, limit = 10): Promise<UsageRow[]> {
  return db.all<UsageRow>(
    `SELECT a.id AS asset_id, a.file_name, a.asset_type, b.name AS brand_name, a.file_size, a.uploaded_at,
            COUNT(dl.id) AS download_count
       FROM assets a
       LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
       LEFT JOIN brands b ON b.id = COALESCE(a.brand_id, d.brand_id) AND b.tenant_id = a.tenant_id
       LEFT JOIN asset_downloads dl ON dl.asset_id = a.id AND dl.tenant_id = a.tenant_id
      WHERE a.tenant_id = ? AND a.deleted_at IS NULL
      GROUP BY a.id, b.name
      HAVING COUNT(dl.id) > 0
      ORDER BY download_count DESC, a.id
      LIMIT ?`,
    [tenantId, limit],
  );
}

/** Assets older than 90 days that nobody has ever downloaded — wasted spend. */
export async function getLeastUsed(db: Db, tenantId: number, limit = 10): Promise<UsageRow[]> {
  return db.all<UsageRow>(
    `SELECT a.id AS asset_id, a.file_name, a.asset_type, b.name AS brand_name, a.file_size, a.uploaded_at,
            0 AS download_count
       FROM assets a
       LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
       LEFT JOIN brands b ON b.id = COALESCE(a.brand_id, d.brand_id) AND b.tenant_id = a.tenant_id
      WHERE a.tenant_id = ? AND a.deleted_at IS NULL
        AND CAST(a.uploaded_at AS timestamp) < (now() at time zone 'utc') - INTERVAL '90 days'
        AND NOT EXISTS (
          SELECT 1 FROM asset_downloads dl WHERE dl.asset_id = a.id AND dl.tenant_id = a.tenant_id
        )
      ORDER BY a.file_size DESC, a.id
      LIMIT ?`,
    [tenantId, limit],
  );
}

export interface TrendPoint {
  month: string;
  count: number;
  bytes: number;
}

/** Uploads per month for the last 12 months, zero-filled. */
export async function getUploadTrend(db: Db, tenantId: number): Promise<TrendPoint[]> {
  const rows = await db.all<{ month: string; count: number; bytes: number }>(
    `SELECT to_char(date_trunc('month', CAST(a.uploaded_at AS timestamp)), 'YYYY-MM') AS month,
            COUNT(*) AS count, COALESCE(SUM(a.file_size), 0) AS bytes
       FROM assets a
      WHERE a.tenant_id = ? AND a.deleted_at IS NULL
        AND CAST(a.uploaded_at AS timestamp) >= date_trunc('month', (now() at time zone 'utc') - INTERVAL '11 months')
      GROUP BY 1 ORDER BY 1`,
    [tenantId],
  );
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const out: TrendPoint[] = [];
  const now = new Date();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const hit = byMonth.get(key);
    out.push({ month: key, count: Number(hit?.count ?? 0), bytes: Number(hit?.bytes ?? 0) });
  }
  return out;
}

/** Cumulative storage at each month end, derived from the upload trend. */
export async function getStorageTrend(db: Db, tenantId: number): Promise<TrendPoint[]> {
  const before = await db.get<{ bytes: number }>(
    `SELECT COALESCE(SUM(file_size), 0) AS bytes
       FROM assets
      WHERE tenant_id = ? AND deleted_at IS NULL
        AND CAST(uploaded_at AS timestamp) < date_trunc('month', (now() at time zone 'utc') - INTERVAL '11 months')`,
    [tenantId],
  );
  let running = Number(before?.bytes ?? 0);
  const trend = await getUploadTrend(db, tenantId);
  return trend.map((point) => {
    running += point.bytes;
    return { month: point.month, count: point.count, bytes: running };
  });
}
