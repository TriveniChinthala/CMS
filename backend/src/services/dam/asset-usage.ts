import type { Db } from "../../db/pg/index.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface AssetUsageRow {
  id: number;
  tenant_id: number;
  asset_id: number;
  document_id: number;
  usage_type: string;
  added_at: string;
  added_by: number | null;
  removed_at: string | null;
  is_active: boolean;
}

/**
 * Idempotent attach. A previously removed link is reactivated rather than
 * duplicated, so the usage history stays a single row per (asset, document).
 */
export async function addAssetUsage(
  db: Db,
  tenantId: number,
  input: { assetId: number; documentId: number; usageType?: string; addedBy: number },
): Promise<AssetUsageRow | undefined> {
  const existing = await db.get<AssetUsageRow>(
    "SELECT * FROM asset_usage WHERE tenant_id = ? AND asset_id = ? AND document_id = ?",
    [tenantId, input.assetId, input.documentId],
  );
  if (existing) {
    await db.run(
      `UPDATE asset_usage
          SET is_active = true, removed_at = NULL, usage_type = ?, added_by = ?, added_at = NOW()
        WHERE id = ?`,
      [input.usageType ?? "embedded", input.addedBy, existing.id],
    );
  } else {
    await db.run(
      "INSERT INTO asset_usage (tenant_id, asset_id, document_id, usage_type, added_by) VALUES (?, ?, ?, ?, ?)",
      [tenantId, input.assetId, input.documentId, input.usageType ?? "embedded", input.addedBy],
    );
  }
  return db.get<AssetUsageRow>(
    "SELECT * FROM asset_usage WHERE tenant_id = ? AND asset_id = ? AND document_id = ?",
    [tenantId, input.assetId, input.documentId],
  );
}

/** Soft-detach: the row stays so the chain of custody keeps the history. */
export async function removeAssetUsage(
  db: Db,
  tenantId: number,
  assetId: number,
  documentId: number,
): Promise<number> {
  const res = await db.run(
    `UPDATE asset_usage SET is_active = false, removed_at = NOW()
      WHERE tenant_id = ? AND asset_id = ? AND document_id = ? AND is_active = true`,
    [tenantId, assetId, documentId],
  );
  return res.changes;
}

export interface DocumentLibraryAsset {
  usage_id: number;
  usage_type: string;
  added_at: string;
  asset_id: number;
  file_name: string;
  mime_type: string;
  file_size: number;
  asset_type: string | null;
  asset_status: string | null;
  width_px: number | null;
  height_px: number | null;
  expiry_date: string | null;
  rights_restricted: boolean;
  rights_expiring: boolean;
}

/**
 * Library assets attached to a document, with the rights flags the document
 * detail page needs to warn on (restricted / lapsing licence or consent).
 */
export async function listDocumentLibraryAssets(
  db: Db,
  tenantId: number,
  documentId: number,
): Promise<DocumentLibraryAsset[]> {
  return db.all<DocumentLibraryAsset>(
    `SELECT au.id AS usage_id, au.usage_type, au.added_at,
            a.id AS asset_id, a.file_name, a.mime_type, a.file_size, a.asset_type, a.asset_status,
            a.width_px, a.height_px, a.expiry_date::text AS expiry_date,
            EXISTS (
              SELECT 1 FROM asset_rights r
               WHERE r.asset_id = a.id AND r.tenant_id = a.tenant_id AND r.is_active = true
                 AND (
                   (r.license_expiry_date IS NOT NULL AND r.license_expiry_date < CURRENT_DATE)
                   OR r.consent_withdrawal_date IS NOT NULL
                   OR jsonb_array_length(COALESCE(r.geographic_restrictions, '[]'::jsonb)) > 0
                   OR jsonb_array_length(COALESCE(r.channel_restrictions, '[]'::jsonb)) > 0
                 )
            ) AS rights_restricted,
            EXISTS (
              SELECT 1 FROM asset_rights r
               WHERE r.asset_id = a.id AND r.tenant_id = a.tenant_id AND r.is_active = true
                 AND r.license_expiry_date IS NOT NULL
                 AND r.license_expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '90 days'
            ) AS rights_expiring
       FROM asset_usage au
       JOIN assets a ON a.id = au.asset_id AND a.tenant_id = au.tenant_id
      WHERE au.tenant_id = ? AND au.document_id = ? AND au.is_active = true AND a.deleted_at IS NULL
      ORDER BY au.id`,
    [tenantId, documentId],
  );
}
