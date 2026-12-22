import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { flagDocumentsUsingAsset, findDocumentsUsingAsset } from "./packshot-service.js";
import { unpublishFromCdn } from "./cdn-service.js";
import { retireEmailAssetsForAsset } from "./emailPublicAssets.js";
import { malwareBlock } from "../malwareScan.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface AssetRightsRow {
  id: number;
  tenant_id: number;
  asset_id: number;
  source_type: string;
  source_name: string | null;
  source_reference: string | null;
  license_type: string | null;
  license_start_date: string | null;
  license_expiry_date: string | null;
  license_cost: string | null;
  license_currency: string | null;
  cost_center: string | null;
  geographic_restrictions: string[];
  channel_restrictions: string[];
  duration_restriction: string | null;
  exclusivity: string | null;
  max_impressions: number | null;
  max_uses: number | null;
  usage_notes: string | null;
  model_release_status: string;
  model_release_file_path: string | null;
  model_release_expiry: string | null;
  model_name: string | null;
  patient_consent_status: string;
  patient_consent_file_path: string | null;
  patient_consent_scope: string | null;
  patient_consent_expiry: string | null;
  consent_withdrawal_date: string | null;
  third_party_ip_present: boolean;
  third_party_ip_details: string | null;
  ip_clearance_status: string;
  ip_clearance_notes: string | null;
  credit_required: boolean;
  credit_text: string | null;
  is_active: boolean;
}

export async function getAssetRights(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<AssetRightsRow | undefined> {
  return db.get<AssetRightsRow>(
    "SELECT * FROM asset_rights WHERE tenant_id = ? AND asset_id = ? ORDER BY id DESC LIMIT 1",
    [tenantId, assetId],
  );
}

const RIGHTS_TEXT_FIELDS = [
  "source_type", "source_name", "source_reference", "license_type", "license_currency",
  "cost_center", "duration_restriction", "exclusivity", "usage_notes",
  "model_release_status", "model_release_file_path", "model_name",
  "patient_consent_status", "patient_consent_file_path", "patient_consent_scope",
  "third_party_ip_details", "ip_clearance_status", "ip_clearance_notes", "credit_text",
] as const;
const RIGHTS_DATE_FIELDS = [
  "license_start_date", "license_expiry_date", "model_release_expiry",
  "patient_consent_expiry", "consent_withdrawal_date",
] as const;
const RIGHTS_JSON_FIELDS = ["geographic_restrictions", "channel_restrictions"] as const;
const RIGHTS_INT_FIELDS = ["max_impressions", "max_uses"] as const;
const RIGHTS_BOOL_FIELDS = ["third_party_ip_present", "credit_required", "is_active"] as const;

/** Create or update the asset's rights record (one active record per asset). */
export async function upsertAssetRights(
  db: Db,
  tenantId: number,
  assetId: number,
  patch: Record<string, unknown>,
): Promise<AssetRightsRow | undefined> {
  const existing = await getAssetRights(db, tenantId, assetId);
  if (!existing) {
    await db.run(
      "INSERT INTO asset_rights (tenant_id, asset_id, source_type) VALUES (?, ?, ?)",
      [tenantId, assetId, typeof patch.source_type === "string" ? patch.source_type : "internal"],
    );
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  for (const field of RIGHTS_TEXT_FIELDS) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(patch[field] == null || patch[field] === "" ? null : String(patch[field]));
    }
  }
  for (const field of RIGHTS_DATE_FIELDS) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(patch[field] ? String(patch[field]) : null);
    }
  }
  for (const field of RIGHTS_JSON_FIELDS) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(JSON.stringify(Array.isArray(patch[field]) ? patch[field] : []));
    }
  }
  for (const field of RIGHTS_INT_FIELDS) {
    if (field in patch) {
      const n = Number(patch[field]);
      sets.push(`${field} = ?`);
      params.push(Number.isFinite(n) ? Math.trunc(n) : null);
    }
  }
  for (const field of RIGHTS_BOOL_FIELDS) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(patch[field] === true || patch[field] === "true");
    }
  }
  if ("license_cost" in patch) {
    const n = Number(patch.license_cost);
    sets.push("license_cost = ?");
    params.push(Number.isFinite(n) ? n : null);
  }
  if (sets.length > 0) {
    sets.push("updated_at = NOW()");
    params.push(tenantId, assetId);
    await db.run(
      `UPDATE asset_rights SET ${sets.join(", ")} WHERE tenant_id = ? AND asset_id = ?`,
      params,
    );
  }
  return getAssetRights(db, tenantId, assetId);
}

// ---------------------------------------------------------------------------
// Download enforcement
// ---------------------------------------------------------------------------

export type DownloadDecision =
  | { allowed: true; watermarked: boolean }
  | { allowed: false; reason: string; detail: string };

const DOWNLOADABLE_STATUSES = new Set(["active", "approved"]);
const BLOCKED_STATUSES = new Set(["expired", "withdrawn", "archived"]);

/**
 * Gate for every DAM download. Draft assets are downloadable but only as the
 * watermarked rendition; expired / withdrawn assets and rights violations are
 * refused outright.
 */
export async function checkDownloadPermission(
  db: Db,
  tenantId: number,
  assetId: number,
  context: { country?: string | null; channel?: string | null } = {},
): Promise<DownloadDecision> {
  const asset = await db.get<{
    asset_status: string | null; expiry_date: string | null; deleted_at: string | null; scan_status: string;
  }>(
    "SELECT asset_status, expiry_date, deleted_at, scan_status FROM assets WHERE id = ? AND tenant_id = ?",
    [assetId, tenantId],
  );
  if (!asset || asset.deleted_at) {
    return { allowed: false, reason: "not_found", detail: "Asset not found." };
  }
  const blocked = malwareBlock(asset);
  if (blocked) return { allowed: false, reason: blocked.error, detail: blocked.message };
  const status = asset.asset_status ?? "draft";
  if (BLOCKED_STATUSES.has(status)) {
    return { allowed: false, reason: "asset_not_distributable", detail: `Asset status is "${status}".` };
  }
  if (asset.expiry_date && new Date(asset.expiry_date) < new Date(new Date().toDateString())) {
    return { allowed: false, reason: "asset_expired", detail: `Asset expired on ${asset.expiry_date}.` };
  }

  const rights = await getAssetRights(db, tenantId, assetId);
  if (rights && rights.is_active) {
    const today = new Date(new Date().toDateString());
    if (rights.license_expiry_date && new Date(rights.license_expiry_date) < today) {
      return { allowed: false, reason: "license_expired", detail: `Licence expired on ${rights.license_expiry_date}.` };
    }
    if (rights.model_release_expiry && new Date(rights.model_release_expiry) < today) {
      return { allowed: false, reason: "model_release_expired", detail: "Model release has expired." };
    }
    if (rights.patient_consent_expiry && new Date(rights.patient_consent_expiry) < today) {
      return { allowed: false, reason: "patient_consent_expired", detail: "Patient consent has expired." };
    }
    if (rights.consent_withdrawal_date) {
      return { allowed: false, reason: "consent_withdrawn", detail: "Patient consent was withdrawn." };
    }
    const geo = Array.isArray(rights.geographic_restrictions) ? rights.geographic_restrictions : [];
    if (context.country && geo.includes(context.country)) {
      return { allowed: false, reason: "geographic_restriction", detail: `Not licensed for ${context.country}.` };
    }
    const channels = Array.isArray(rights.channel_restrictions) ? rights.channel_restrictions : [];
    if (context.channel && channels.includes(context.channel)) {
      return { allowed: false, reason: "channel_restriction", detail: `Not licensed for the ${context.channel} channel.` };
    }
    if (rights.max_uses != null) {
      const used = await db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM asset_downloads WHERE tenant_id = ? AND asset_id = ?",
        [tenantId, assetId],
      );
      if ((used?.n ?? 0) >= rights.max_uses) {
        return { allowed: false, reason: "max_uses_reached", detail: `Licence permits ${rights.max_uses} uses.` };
      }
    }
  }

  return { allowed: true, watermarked: !DOWNLOADABLE_STATUSES.has(status) };
}

export async function logDownload(
  db: Db,
  tenantId: number,
  input: {
    assetId: number;
    renditionId?: number | null;
    userId: number;
    purpose?: string | null;
    ipAddress?: string | null;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO asset_downloads (tenant_id, asset_id, rendition_id, downloaded_by, download_purpose, ip_address)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      tenantId, input.assetId, input.renditionId ?? null, input.userId,
      input.purpose ?? null, input.ipAddress ?? null,
    ],
  );
}

// ---------------------------------------------------------------------------
// Expiry engine
// ---------------------------------------------------------------------------

export const EXPIRY_THRESHOLDS = [90, 60, 30, 0] as const;

export interface ExpiryRunSummary {
  assetNotifications: number;
  assetsExpired: number;
  rightsDeactivated: number;
  releasesExpired: number;
  consentsExpired: number;
}

async function notificationAlreadySent(
  db: Db,
  tenantId: number,
  assetId: number,
  type: string,
): Promise<boolean> {
  const row = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM asset_expiry_notifications WHERE tenant_id = ? AND asset_id = ? AND notification_type = ?",
    [tenantId, assetId, type],
  );
  return (row?.n ?? 0) > 0;
}

/** Tenant admins plus the asset's uploader. */
async function notifyRecipients(
  db: Db,
  tenantId: number,
  uploaderId: number | null,
): Promise<number[]> {
  const admins = await db.all<{ user_id: number }>(
    `SELECT ur.user_id
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id AND r.tenant_id = ur.tenant_id
      WHERE ur.tenant_id = ? AND r.slug IN ('tenant-admin', 'compliance-officer')`,
    [tenantId],
  );
  const ids = new Set(admins.map((a) => a.user_id));
  if (uploaderId) ids.add(uploaderId);
  return [...ids];
}

async function recordNotification(
  db: Db,
  tenantId: number,
  assetId: number,
  type: string,
  message: string,
  uploaderId: number | null,
): Promise<void> {
  const recipients = await notifyRecipients(db, tenantId, uploaderId);
  await db.run(
    "INSERT INTO asset_expiry_notifications (tenant_id, asset_id, notification_type, notified_users) VALUES (?, ?, ?, ?)",
    [tenantId, assetId, type, JSON.stringify(recipients)],
  );
  for (const userId of recipients) {
    await db.run(
      "INSERT INTO in_app_notifications (tenant_id, user_id, type, message) VALUES (?, ?, ?, ?)",
      [tenantId, userId, type, message],
    );
  }
}

/**
 * Daily sweep for one tenant: asset expiry warnings at 90/60/30/0 days, licence
 * / model-release / patient-consent expiry, and auto-withdrawal of assets past
 * their expiry date (with dependent documents flagged for re-review).
 */
export async function checkExpiries(db: Db, tenantId: number): Promise<ExpiryRunSummary> {
  const summary: ExpiryRunSummary = {
    assetNotifications: 0,
    assetsExpired: 0,
    rightsDeactivated: 0,
    releasesExpired: 0,
    consentsExpired: 0,
  };

  // 1. Asset expiry warnings + auto-expiry.
  const assets = await db.all<{
    id: number;
    file_name: string;
    expiry_date: string;
    asset_status: string | null;
    uploaded_by: number | null;
    days_left: number;
  }>(
    `SELECT id, file_name, expiry_date::text AS expiry_date, asset_status, uploaded_by,
            (expiry_date - CURRENT_DATE) AS days_left
       FROM assets
      WHERE tenant_id = ? AND expiry_date IS NOT NULL AND deleted_at IS NULL
        AND expiry_date <= CURRENT_DATE + INTERVAL '90 days'`,
    [tenantId],
  );

  for (const asset of assets) {
    const daysLeft = Number(asset.days_left);
    // Every applicable-but-unsent threshold fires, matching how the existing
    // document expiry notifier (services/expiry.ts) walks WARN_THRESHOLDS.
    let reachedExpiry = false;
    for (const threshold of EXPIRY_THRESHOLDS) {
      const applies = threshold === 0 ? daysLeft <= 0 : daysLeft > 0 && daysLeft <= threshold;
      if (!applies) continue;
      if (threshold === 0) reachedExpiry = true;
      const type = threshold === 0 ? "asset_expired" : `asset_expiry_${threshold}d`;
      if (await notificationAlreadySent(db, tenantId, asset.id, type)) continue;
      const message =
        threshold === 0
          ? `Asset "${asset.file_name}" expired on ${asset.expiry_date} and is no longer distributable.`
          : `Asset "${asset.file_name}" expires on ${asset.expiry_date} (${daysLeft} days).`;
      await recordNotification(db, tenantId, asset.id, type, message, asset.uploaded_by);
      summary.assetNotifications++;
    }
    if (reachedExpiry && asset.asset_status !== "expired") {
      await db.run(
        "UPDATE assets SET asset_status = 'expired', withdrawn_at = NOW(), withdrawal_reason = 'Expiry date reached' WHERE id = ? AND tenant_id = ?",
        [asset.id, tenantId],
      );
      await flagDocumentsUsingAsset(db, tenantId, asset.id);
      // An expired asset must stop being served from the CDN immediately,
      // and its email copies stop too (new emails cannot use it; see
      // emailPublicAssets.ts — recall is best effort for already-sent mail).
      await unpublishFromCdn(db, tenantId, asset.id);
      await retireEmailAssetsForAsset(db, tenantId, asset.id, "retired", "Expiry date reached");
      summary.assetsExpired++;
    }
  }

  // 2. Licence expiry — deactivate so the library reads "restricted" and
  //    downloads are refused.
  const rights = await db.run(
    `UPDATE asset_rights
        SET is_active = false, updated_at = NOW()
      WHERE tenant_id = ? AND is_active = true
        AND license_expiry_date IS NOT NULL AND license_expiry_date < CURRENT_DATE`,
    [tenantId],
  );
  summary.rightsDeactivated = rights.changes;

  // 3. Model release / patient consent expiry.
  const releases = await db.run(
    `UPDATE asset_rights
        SET model_release_status = 'expired', updated_at = NOW()
      WHERE tenant_id = ? AND model_release_expiry IS NOT NULL
        AND model_release_expiry < CURRENT_DATE AND model_release_status <> 'expired'`,
    [tenantId],
  );
  summary.releasesExpired = releases.changes;

  const consents = await db.run(
    `UPDATE asset_rights
        SET patient_consent_status = 'expired', updated_at = NOW()
      WHERE tenant_id = ? AND patient_consent_expiry IS NOT NULL
        AND patient_consent_expiry < CURRENT_DATE AND patient_consent_status <> 'expired'`,
    [tenantId],
  );
  summary.consentsExpired = consents.changes;

  return summary;
}

/** Entry point for the daily runner in index.ts — every tenant, never throws. */
export async function runDamExpiryChecks(db: Db): Promise<void> {
  const tenants = await db.all<{ id: number }>("SELECT id FROM tenants");
  for (const tenant of tenants) {
    try {
      const summary = await checkExpiries(db, tenant.id);
      if (summary.assetNotifications > 0 || summary.assetsExpired > 0) {
        logger.info({ tenantId: tenant.id, ...summary }, "dam: expiry sweep");
      }
    } catch (err) {
      logger.error({ tenantId: tenant.id, err: (err as Error).message }, "dam: expiry sweep failed");
    }
  }
}

export type ExpiringKind = "asset" | "rights" | "model" | "consent";

export interface ExpiringRow {
  asset_id: number;
  file_name: string;
  asset_type: string | null;
  brand_name: string | null;
  expires_on: string;
  days_left: number;
  kind: ExpiringKind;
  source_name?: string | null;
  license_type?: string | null;
}

export async function listExpiring(
  db: Db,
  tenantId: number,
  days: number,
  kind: ExpiringKind | "all" = "all",
): Promise<ExpiringRow[]> {
  const window = Math.max(0, Math.min(365, Math.trunc(days)));
  const out: ExpiringRow[] = [];

  if (kind === "all" || kind === "asset") {
    out.push(
      ...(await db.all<ExpiringRow>(
        `SELECT a.id AS asset_id, a.file_name, a.asset_type, b.name AS brand_name,
                a.expiry_date::text AS expires_on, (a.expiry_date - CURRENT_DATE) AS days_left,
                'asset' AS kind
           FROM assets a
           LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
           LEFT JOIN brands b ON b.id = COALESCE(a.brand_id, d.brand_id) AND b.tenant_id = a.tenant_id
          WHERE a.tenant_id = ? AND a.deleted_at IS NULL AND a.expiry_date IS NOT NULL
            AND a.expiry_date <= CURRENT_DATE + make_interval(days => ?)
          ORDER BY a.expiry_date`,
        [tenantId, window],
      )),
    );
  }

  const rightsKinds: Array<[ExpiringKind, string]> = [
    ["rights", "license_expiry_date"],
    ["model", "model_release_expiry"],
    ["consent", "patient_consent_expiry"],
  ];
  for (const [rightsKind, column] of rightsKinds) {
    if (kind !== "all" && kind !== rightsKind) continue;
    out.push(
      ...(await db.all<ExpiringRow>(
        `SELECT a.id AS asset_id, a.file_name, a.asset_type, b.name AS brand_name,
                r.${column}::text AS expires_on, (r.${column} - CURRENT_DATE) AS days_left,
                '${rightsKind}' AS kind, r.source_name, r.license_type
           FROM asset_rights r
           JOIN assets a ON a.id = r.asset_id AND a.tenant_id = r.tenant_id
           LEFT JOIN documents d ON d.id = a.document_id AND d.tenant_id = a.tenant_id
           LEFT JOIN brands b ON b.id = COALESCE(a.brand_id, d.brand_id) AND b.tenant_id = a.tenant_id
          WHERE r.tenant_id = ? AND a.deleted_at IS NULL AND r.${column} IS NOT NULL
            AND r.${column} <= CURRENT_DATE + make_interval(days => ?)
          ORDER BY r.${column}`,
        [tenantId, window],
      )),
    );
  }

  return out.sort((a, b) => Number(a.days_left) - Number(b.days_left));
}

export async function documentsAffectedByAsset(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<Array<{ id: number; document_number: string; title: string }>> {
  return findDocumentsUsingAsset(db, tenantId, assetId);
}
