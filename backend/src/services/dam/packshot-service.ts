import type { Db } from "../../db/pg/index.js";

// DAM services take the raw Db plus an explicit tenantId and always write
// `tenant_id = ?` themselves, rather than going through getTenantDb. The
// tenant wrapper re-parses every statement with node-sql-parser, which rejects
// the full-text (`@@`) and jsonb (`@>`, `::jsonb`) operators the DAM relies on
// — so a uniform explicit predicate is both safer and consistent across these
// modules. The DAM tables are still registered in TENANT_SCOPED_TABLES so any
// other code path that does use the wrapper stays protected.

export interface PackShotRow {
  id: number;
  tenant_id: number;
  brand_id: number;
  sku_id: number | null;
  country_code: string;
  asset_id: number;
  version: number;
  artwork_reference: string | null;
  is_current: boolean;
  approval_status: string;
  submitted_by: number | null;
  submitted_at: string | null;
  approved_at: string | null;
  approved_by: number | null;
  reviewed_by: number | null;
  review_notes: string | null;
  superseded_at: string | null;
  superseded_by_id: number | null;
  notes: string | null;
  created_at: string;
}

export interface PackShotListRow extends PackShotRow {
  brand_name: string | null;
  sku_code: string | null;
  file_name: string | null;
  file_path: string | null;
  mime_type: string | null;
  usage_count: number;
}

export const PACK_SHOT_STALE_REASON = "Pack shot updated — document may need revision";

const REVIEWER_ROLE_SLUGS = [
  "tenant-admin",
  "compliance-officer",
  "medical-reviewer",
  "regulatory-reviewer",
  "legal-reviewer",
  "regulatory-approver",
  "medical-approver",
];

/** Pack-shot mini-approval is gated on any review/approval-capable role. */
export async function isPackShotReviewer(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<boolean> {
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id AND r.tenant_id = ur.tenant_id
      WHERE ur.tenant_id = ? AND ur.user_id = ?
        AND r.slug = ANY(?)`,
    [tenantId, userId, REVIEWER_ROLE_SLUGS],
  );
  return (row?.n ?? 0) > 0;
}

const LIST_SELECT = `
  SELECT ps.*,
         b.name AS brand_name,
         s.code AS sku_code,
         a.file_name, a.file_path, a.mime_type,
         (SELECT COUNT(*) FROM asset_usage au
           WHERE au.asset_id = ps.asset_id AND au.tenant_id = ps.tenant_id AND au.is_active = true) AS usage_count
    FROM pack_shots ps
    LEFT JOIN brands b ON b.id = ps.brand_id AND b.tenant_id = ps.tenant_id
    LEFT JOIN skus   s ON s.id = ps.sku_id   AND s.tenant_id = ps.tenant_id
    LEFT JOIN assets a ON a.id = ps.asset_id AND a.tenant_id = ps.tenant_id
`;

export interface PackShotFilters {
  brandId?: number;
  countryCode?: string;
  isCurrent?: boolean;
  approvalStatus?: string;
}

export async function listPackShots(
  db: Db,
  tenantId: number,
  filters: PackShotFilters = {},
): Promise<PackShotListRow[]> {
  // Optional filters are appended conditionally: a parameterised `? IS NULL`
  // against a genuinely-null bind value fails in Postgres with "could not
  // determine data type of parameter".
  const where: string[] = ["ps.tenant_id = ?"];
  const params: unknown[] = [tenantId];
  if (filters.brandId != null) { where.push("ps.brand_id = ?"); params.push(filters.brandId); }
  if (filters.countryCode) { where.push("ps.country_code = ?"); params.push(filters.countryCode); }
  if (filters.isCurrent != null) { where.push("ps.is_current = ?"); params.push(filters.isCurrent); }
  if (filters.approvalStatus) { where.push("ps.approval_status = ?"); params.push(filters.approvalStatus); }
  return db.all<PackShotListRow>(
    `${LIST_SELECT} WHERE ${where.join(" AND ")}
      ORDER BY b.name NULLS LAST, ps.country_code, ps.version DESC`,
    params,
  );
}

export async function getPackShot(
  db: Db,
  tenantId: number,
  id: number,
): Promise<PackShotListRow | undefined> {
  return db.get<PackShotListRow>(`${LIST_SELECT} WHERE ps.tenant_id = ? AND ps.id = ?`, [tenantId, id]);
}

async function nextVersion(
  db: Db,
  tenantId: number,
  brandId: number,
  countryCode: string,
): Promise<number> {
  const row = await db.get<{ max_v: number | null }>(
    "SELECT MAX(version) AS max_v FROM pack_shots WHERE tenant_id = ? AND brand_id = ? AND country_code = ?",
    [tenantId, brandId, countryCode],
  );
  return (row?.max_v ?? 0) + 1;
}

export interface CreatePackShotInput {
  brandId: number;
  skuId?: number | null;
  countryCode: string;
  assetId: number;
  artworkReference?: string | null;
  notes?: string | null;
  createdBy: number;
}

/**
 * Create the next version for a (brand, country) pair. The previous current
 * row is superseded and every document using ITS asset is flagged for review.
 */
export async function createPackShot(
  db: Db,
  tenantId: number,
  input: CreatePackShotInput,
): Promise<PackShotListRow> {
  const version = await nextVersion(db, tenantId, input.brandId, input.countryCode);
  const previous = await db.get<{ id: number; asset_id: number }>(
    `SELECT id, asset_id FROM pack_shots
      WHERE tenant_id = ? AND brand_id = ? AND country_code = ? AND is_current = true
      ORDER BY version DESC LIMIT 1`,
    [tenantId, input.brandId, input.countryCode],
  );

  const inserted = await db.run(
    `INSERT INTO pack_shots
       (tenant_id, brand_id, sku_id, country_code, asset_id, version, artwork_reference,
        is_current, approval_status, notes, submitted_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, true, 'pending', ?, ?)`,
    [
      tenantId, input.brandId, input.skuId ?? null, input.countryCode, input.assetId,
      version, input.artworkReference ?? null, input.notes ?? null, input.createdBy,
    ],
  );
  const newId = Number(inserted.lastInsertRowid);

  if (previous) {
    await db.run(
      `UPDATE pack_shots
          SET is_current = false, superseded_at = NOW(), superseded_by_id = ?
        WHERE tenant_id = ? AND id = ?`,
      [newId, tenantId, previous.id],
    );
    await flagDocumentsUsingAsset(db, tenantId, previous.asset_id);
  }

  await db.run("UPDATE assets SET asset_type = 'packshot' WHERE id = ? AND tenant_id = ?", [
    input.assetId,
    tenantId,
  ]);

  const created = await getPackShot(db, tenantId, newId);
  if (!created) throw new Error("pack_shot_create_failed");
  return created;
}

export async function supersedePackShot(
  db: Db,
  tenantId: number,
  id: number,
  input: { assetId: number; artworkReference?: string | null; notes?: string | null; createdBy: number },
): Promise<PackShotListRow> {
  const current = await db.get<PackShotRow>(
    "SELECT * FROM pack_shots WHERE tenant_id = ? AND id = ?",
    [tenantId, id],
  );
  if (!current) throw new Error("not_found");
  return createPackShot(db, tenantId, {
    brandId: current.brand_id,
    skuId: current.sku_id,
    countryCode: current.country_code,
    assetId: input.assetId,
    artworkReference: input.artworkReference ?? current.artwork_reference,
    notes: input.notes ?? null,
    createdBy: input.createdBy,
  });
}

/**
 * Mark every document that currently uses an asset as needing re-review. Uses
 * the existing documents.needs_re_review / re_review_reason pair rather than
 * inventing a second flagging mechanism.
 */
export async function flagDocumentsUsingAsset(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<number> {
  const docs = await findDocumentsUsingAsset(db, tenantId, assetId);
  if (docs.length === 0) return 0;
  let flagged = 0;
  for (const doc of docs) {
    const res = await db.run(
      "UPDATE documents SET needs_re_review = 1, re_review_reason = ? WHERE id = ? AND tenant_id = ?",
      [PACK_SHOT_STALE_REASON, doc.id, tenantId],
    );
    flagged += res.changes;
  }
  return flagged;
}

export interface DocumentUsageRow {
  id: number;
  document_number: string;
  title: string;
  needs_re_review: number;
  usage_type: string | null;
}

/** Documents referencing an asset — both library usage and direct ownership. */
export async function findDocumentsUsingAsset(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<DocumentUsageRow[]> {
  return db.all<DocumentUsageRow>(
    `SELECT d.id, d.document_number, d.title, d.needs_re_review, u.usage_type
       FROM documents d
       JOIN (
         SELECT document_id, MIN(usage_type) AS usage_type
           FROM asset_usage
          WHERE tenant_id = ? AND asset_id = ? AND is_active = true
          GROUP BY document_id
         UNION
         SELECT id AS document_id, 'primary' AS usage_type
           FROM documents
          WHERE tenant_id = ?
            AND id IN (SELECT document_id FROM assets WHERE tenant_id = ? AND id = ? AND document_id IS NOT NULL)
       ) u ON u.document_id = d.id
      WHERE d.tenant_id = ?
      ORDER BY d.id`,
    [tenantId, assetId, tenantId, tenantId, assetId, tenantId],
  );
}

export async function getPackShotUsage(
  db: Db,
  tenantId: number,
  id: number,
): Promise<DocumentUsageRow[]> {
  const ps = await db.get<{ asset_id: number }>(
    "SELECT asset_id FROM pack_shots WHERE tenant_id = ? AND id = ?",
    [tenantId, id],
  );
  if (!ps) return [];
  return findDocumentsUsingAsset(db, tenantId, ps.asset_id);
}

export interface OutdatedUsageRow {
  document_id: number;
  document_number: string;
  title: string;
  pack_shot_id: number;
  brand_name: string | null;
  country_code: string;
  superseded_version: number;
  current_version: number | null;
}

/** Documents still pointing at a superseded pack shot's asset. */
export async function getOutdatedPackShotUsage(
  db: Db,
  tenantId: number,
): Promise<OutdatedUsageRow[]> {
  return db.all<OutdatedUsageRow>(
    `SELECT d.id AS document_id, d.document_number, d.title,
            ps.id AS pack_shot_id, b.name AS brand_name, ps.country_code,
            ps.version AS superseded_version,
            (SELECT MAX(cur.version) FROM pack_shots cur
              WHERE cur.tenant_id = ps.tenant_id AND cur.brand_id = ps.brand_id
                AND cur.country_code = ps.country_code AND cur.is_current = true) AS current_version
       FROM pack_shots ps
       JOIN asset_usage au ON au.asset_id = ps.asset_id AND au.tenant_id = ps.tenant_id AND au.is_active = true
       JOIN documents d ON d.id = au.document_id AND d.tenant_id = ps.tenant_id
       LEFT JOIN brands b ON b.id = ps.brand_id AND b.tenant_id = ps.tenant_id
      WHERE ps.tenant_id = ? AND ps.is_current = false
      ORDER BY d.id`,
    [tenantId],
  );
}

export async function submitPackShot(
  db: Db,
  tenantId: number,
  id: number,
  userId: number,
): Promise<PackShotListRow | undefined> {
  await db.run(
    `UPDATE pack_shots
        SET approval_status = 'submitted', submitted_by = ?, submitted_at = NOW()
      WHERE tenant_id = ? AND id = ?`,
    [userId, tenantId, id],
  );
  return getPackShot(db, tenantId, id);
}

export async function approvePackShot(
  db: Db,
  tenantId: number,
  id: number,
  userId: number,
  notes?: string | null,
): Promise<PackShotListRow | undefined> {
  await db.run(
    `UPDATE pack_shots
        SET approval_status = 'approved', approved_by = ?, approved_at = NOW(),
            reviewed_by = ?, review_notes = ?, is_current = true
      WHERE tenant_id = ? AND id = ?`,
    [userId, userId, notes ?? null, tenantId, id],
  );
  const ps = await getPackShot(db, tenantId, id);
  if (ps) {
    await db.run(
      `UPDATE pack_shots SET is_current = false
        WHERE tenant_id = ? AND brand_id = ? AND country_code = ? AND id <> ?`,
      [tenantId, ps.brand_id, ps.country_code, id],
    );
    await db.run(
      "UPDATE assets SET asset_status = 'approved', approved_at = NOW(), approved_by = ? WHERE id = ? AND tenant_id = ?",
      [userId, ps.asset_id, tenantId],
    );
  }
  return getPackShot(db, tenantId, id);
}

export async function rejectPackShot(
  db: Db,
  tenantId: number,
  id: number,
  userId: number,
  notes: string,
): Promise<PackShotListRow | undefined> {
  await db.run(
    `UPDATE pack_shots
        SET approval_status = 'pending', reviewed_by = ?, review_notes = ?, is_current = false
      WHERE tenant_id = ? AND id = ?`,
    [userId, notes, tenantId, id],
  );
  return getPackShot(db, tenantId, id);
}

export async function listPendingApproval(
  db: Db,
  tenantId: number,
): Promise<PackShotListRow[]> {
  return db.all<PackShotListRow>(
    `${LIST_SELECT} WHERE ps.tenant_id = ? AND ps.approval_status = 'submitted'
      ORDER BY ps.submitted_at NULLS LAST, ps.id`,
    [tenantId],
  );
}

export async function getPackShotVersions(
  db: Db,
  tenantId: number,
  brandId: number,
  countryCode: string,
): Promise<PackShotListRow[]> {
  return db.all<PackShotListRow>(
    `${LIST_SELECT} WHERE ps.tenant_id = ? AND ps.brand_id = ? AND ps.country_code = ?
      ORDER BY ps.version DESC`,
    [tenantId, brandId, countryCode],
  );
}
