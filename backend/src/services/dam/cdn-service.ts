import { malwareBlock } from "../malwareScan.js";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { getDriverForAsset } from "../storageConfig.js";
import { listRenditions } from "./rendition-engine.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface CdnUrlRow {
  id: number;
  tenant_id: number;
  asset_id: number;
  rendition_id: number | null;
  cdn_url: string;
  cdn_path: string;
  is_active: boolean;
  published_at: string;
  invalidated_at: string | null;
  profile_code?: string | null;
}

const PUBLISHABLE_STATUSES = new Set(["approved", "active"]);

/**
 * Public delivery URL for one rendition.
 *
 * On S3 the tenant's own driver supplies a real object URL, so production
 * traffic is served straight from the bucket / its CDN distribution. On local
 * disk there is no object host, so the URL points at this app's own public
 * /cdn route (routes/dam/public.ts), which applies the same status checks.
 */
export async function buildCdnUrl(
  db: Db,
  tenantId: number,
  tenantSlug: string,
  assetId: number,
  renditionCode: string,
  relPath: string,
  provider: string | null,
): Promise<{ url: string; path: string }> {
  const cdnPath = `${tenantSlug}/${assetId}/${renditionCode}`;
  if (provider === "s3") {
    try {
      const tdb = getTenantDb(db, tenantId);
      const driver = await getDriverForAsset(tenantId, tdb, provider);
      if (driver.getPublicObjectUrl) {
        return { url: driver.getPublicObjectUrl(relPath), path: cdnPath };
      }
    } catch (err) {
      logger.warn(
        { assetId, err: (err as Error).message },
        "dam: S3 public URL unavailable — falling back to the app-served /cdn path",
      );
    }
  }
  return { url: `/cdn/${cdnPath}`, path: cdnPath };
}

export interface PublishResult {
  published: number;
  urls: CdnUrlRow[];
  skipped?: string;
}

/** Publish CDN URLs for every rendition of an approved/active asset. */
export async function publishToCdn(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<PublishResult> {
  const asset = await db.get<{
    id: number; asset_status: string | null; storage_provider: string | null; deleted_at: string | null;
  }>(
    "SELECT id, asset_status, storage_provider, deleted_at FROM assets WHERE id = ? AND tenant_id = ?",
    [assetId, tenantId],
  );
  if (!asset || asset.deleted_at) return { published: 0, urls: [], skipped: "not_found" };
  if (!PUBLISHABLE_STATUSES.has(asset.asset_status ?? "draft")) {
    return { published: 0, urls: [], skipped: "not_approved" };
  }

  const tenant = await db.get<{ slug: string }>("SELECT slug FROM tenants WHERE id = ?", [tenantId]);
  const slug = tenant?.slug ?? String(tenantId);
  const renditions = await listRenditions(db, tenantId, assetId);

  let published = 0;
  for (const rendition of renditions) {
    const { url, path } = await buildCdnUrl(
      db, tenantId, slug, assetId, rendition.profile_code, rendition.file_path, rendition.storage_provider,
    );
    const existing = await db.get<{ id: number }>(
      "SELECT id FROM cdn_asset_urls WHERE tenant_id = ? AND asset_id = ? AND rendition_id = ?",
      [tenantId, assetId, rendition.id],
    );
    if (existing) {
      await db.run(
        "UPDATE cdn_asset_urls SET cdn_url = ?, cdn_path = ?, is_active = true, published_at = NOW(), invalidated_at = NULL WHERE id = ?",
        [url, path, existing.id],
      );
    } else {
      await db.run(
        "INSERT INTO cdn_asset_urls (tenant_id, asset_id, rendition_id, cdn_url, cdn_path) VALUES (?, ?, ?, ?, ?)",
        [tenantId, assetId, rendition.id, url, path],
      );
    }
    published++;
  }
  return { published, urls: await listCdnUrls(db, tenantId, assetId) };
}

export async function unpublishFromCdn(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<number> {
  const res = await db.run(
    "UPDATE cdn_asset_urls SET is_active = false, invalidated_at = NOW() WHERE tenant_id = ? AND asset_id = ? AND is_active = true",
    [tenantId, assetId],
  );
  return res.changes;
}

export async function listCdnUrls(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<CdnUrlRow[]> {
  return db.all<CdnUrlRow>(
    `SELECT c.*, p.code AS profile_code
       FROM cdn_asset_urls c
       LEFT JOIN asset_renditions r ON r.id = c.rendition_id AND r.tenant_id = c.tenant_id
       LEFT JOIN rendition_profiles p ON p.id = r.profile_id AND p.tenant_id = c.tenant_id
      WHERE c.tenant_id = ? AND c.asset_id = ? AND c.is_active = true
      ORDER BY p.sort_order NULLS LAST, c.id`,
    [tenantId, assetId],
  );
}

export interface CdnLookup {
  tenantId: number;
  assetId: number;
  relPath: string;
  fileName: string;
  format: string;
  storageProvider: string;
}

/**
 * Resolve a public /cdn/:tenantSlug/:assetId/:renditionCode request. Returns
 * null for anything not currently published — a withdrawn asset must 404.
 */
export async function resolveCdnRequest(
  db: Db,
  tenantSlug: string,
  assetId: number,
  renditionCode: string,
): Promise<CdnLookup | null> {
  const tenant = await db.get<{ id: number }>("SELECT id FROM tenants WHERE slug = ?", [tenantSlug]);
  if (!tenant) return null;

  const row = await db.get<{
    file_path: string; file_name: string; format: string; storage_provider: string;
    asset_status: string | null; deleted_at: string | null; scan_status: string;
  }>(
    `SELECT r.file_path, r.file_name, r.format, r.storage_provider, a.asset_status, a.deleted_at, a.scan_status
       FROM cdn_asset_urls c
       JOIN asset_renditions r ON r.id = c.rendition_id AND r.tenant_id = c.tenant_id
       JOIN rendition_profiles p ON p.id = r.profile_id AND p.tenant_id = c.tenant_id
       JOIN assets a ON a.id = c.asset_id AND a.tenant_id = c.tenant_id
      WHERE c.tenant_id = ? AND c.asset_id = ? AND p.code = ? AND c.is_active = true
      LIMIT 1`,
    [tenant.id, assetId, renditionCode],
  );
  if (!row || row.deleted_at || malwareBlock(row)) return null;
  if (!PUBLISHABLE_STATUSES.has(row.asset_status ?? "draft")) return null;

  return {
    tenantId: tenant.id,
    assetId,
    relPath: row.file_path,
    fileName: row.file_name,
    format: row.format,
    storageProvider: row.storage_provider,
  };
}
