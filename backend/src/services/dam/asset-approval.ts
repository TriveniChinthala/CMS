/**
 * Who may move a library asset between statuses, and which moves exist (migration 167).
 *
 * Approving an asset is never a plain metadata edit: the CDN follows the status, so 'approved' makes the files
 * public, and the email copies (emailPublicAssets.ts) may only be made from an approved asset. The generic metadata
 * PATCH therefore no longer accepts status or approval fields; POST /api/dam/assets/:id/status is the only door,
 * and it asks this module first.
 *
 * Like the other DAM services this takes the raw Db plus an explicit tenantId (see packshot-service.ts for why).
 */
import type { Db } from "../../db/pg/index.js";

export const PERM_DAM_APPROVE_ASSET = "dam.approve_asset";

export const ASSET_STATUSES = ["draft", "in_review", "approved", "active", "withdrawn", "expired", "archived"] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

/** The moves that exist. 'expired' is only ever entered by the expiry sweep (rights-manager.ts), never by hand. */
const TRANSITIONS: Record<AssetStatus, AssetStatus[]> = {
  draft: ["in_review", "approved", "archived"],
  in_review: ["draft", "approved"],
  approved: ["active", "withdrawn", "draft", "archived"],
  active: ["approved", "withdrawn", "archived"],
  withdrawn: ["draft", "archived"],
  expired: ["draft", "archived"],
  archived: ["draft"],
};

const LIVE: ReadonlySet<string> = new Set(["approved", "active"]);
/** Approved or active: publicly servable (the /cdn rule, PUBLISHABLE_STATUSES in cdn-service.ts). */
export const isLiveAssetStatus = (s: string | null | undefined): boolean => LIVE.has(s ?? "draft");

/** Anyone may send a draft for review or take it back; every other move needs the approval permission. */
const needsPermission = (from: AssetStatus, to: AssetStatus): boolean =>
  !((from === "draft" && to === "in_review") || (from === "in_review" && to === "draft"));

/** Tenant admins always; other roles through the `dam.approve_asset` feature permission (Admin -> Roles). */
export async function canApproveAssets(db: Db, tenantId: number, userId: number): Promise<boolean> {
  const row = await db.get<{ n: number }>(
    `SELECT 1 AS n
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id AND r.tenant_id = ur.tenant_id
       LEFT JOIN role_permissions rp ON rp.role_id = r.id AND rp.permission_key = ?
      WHERE ur.tenant_id = ? AND ur.user_id = ? AND (r.slug = 'tenant-admin' OR rp.permission_key IS NOT NULL)
      LIMIT 1`,
    [PERM_DAM_APPROVE_ASSET, tenantId, userId],
  );
  return !!row;
}

async function allowsSelfApproval(db: Db, tenantId: number): Promise<boolean> {
  const row = await db.get<{ v: number }>(
    "SELECT dam_allow_self_approval AS v FROM tenant_settings WHERE tenant_id = ?",
    [tenantId],
  );
  return Number(row?.v ?? 0) === 1;
}

export interface AssetStatusSubject {
  asset_status: string | null;
  uploaded_by: number | null;
  scan_status: string | null;
  expiry_date: string | null;
}

export interface AssetStatusRefusal {
  status: number;
  error:
    | "invalid_transition"
    | "asset_approval_not_allowed"
    | "self_approval_not_allowed"
    | "malware_detected"
    | "asset_expired"
    | "reason_required";
  message: string;
}

const currentStatus = (a: { asset_status: string | null }): AssetStatus => {
  const s = (a.asset_status ?? "draft") as AssetStatus;
  return ASSET_STATUSES.includes(s) ? s : "draft";
};

export const isAssetStatus = (v: unknown): v is AssetStatus =>
  typeof v === "string" && (ASSET_STATUSES as readonly string[]).includes(v);

/** Why this user may not make this move, or null when they may. */
export async function refuseAssetStatusChange(
  db: Db,
  tenantId: number,
  userId: number,
  asset: AssetStatusSubject,
  to: AssetStatus,
  reason?: string | null,
): Promise<AssetStatusRefusal | null> {
  const from = currentStatus(asset);
  if (!TRANSITIONS[from].includes(to)) {
    return { status: 409, error: "invalid_transition", message: `An asset that is '${from}' cannot become '${to}'.` };
  }
  if (needsPermission(from, to) && !(await canApproveAssets(db, tenantId, userId))) {
    return {
      status: 403,
      error: "asset_approval_not_allowed",
      message: "You need the Asset Approver permission for this. A tenant admin grants it under Admin > Roles.",
    };
  }
  if (isLiveAssetStatus(to) && !isLiveAssetStatus(from)) {
    if (asset.scan_status === "infected") {
      return { status: 409, error: "malware_detected", message: "This file was flagged by the malware scan and cannot be approved." };
    }
    if (asset.expiry_date && new Date(asset.expiry_date).getTime() < Date.now()) {
      return { status: 409, error: "asset_expired", message: "This asset has passed its expiry date. Set a new date before approving it." };
    }
    if (asset.uploaded_by === userId && !(await allowsSelfApproval(db, tenantId))) {
      return {
        status: 403,
        error: "self_approval_not_allowed",
        message: "You uploaded this asset, so someone else has to approve it. A tenant admin can allow self-approval under Admin > Settings.",
      };
    }
  }
  if (to === "withdrawn" && !reason?.trim()) {
    return { status: 400, error: "reason_required", message: "Say why the asset is withdrawn." };
  }
  return null;
}

/** The moves this user can make now, for the panel's buttons. */
export async function allowedAssetStatusChanges(
  db: Db,
  tenantId: number,
  userId: number,
  asset: AssetStatusSubject,
): Promise<AssetStatus[]> {
  const out: AssetStatus[] = [];
  for (const to of TRANSITIONS[currentStatus(asset)]) {
    if (!(await refuseAssetStatusChange(db, tenantId, userId, asset, to, "any"))) out.push(to);
  }
  return out;
}

/**
 * Write the move. `from` guards against two people deciding at once: false means the status changed meanwhile
 * (or the asset is deleted), and nothing was written.
 */
export async function applyAssetStatusChange(
  db: Db,
  tenantId: number,
  assetId: number,
  userId: number,
  from: string | null,
  to: AssetStatus,
  opts: { reason?: string | null; approvalCode?: string | null } = {},
): Promise<boolean> {
  const sets = ["asset_status = ?"];
  const params: unknown[] = [to];
  if (isLiveAssetStatus(to) && !isLiveAssetStatus(from)) {
    sets.push("approved_by = ?", "approved_at = NOW()", "withdrawn_at = NULL", "withdrawal_reason = NULL");
    params.push(userId);
    if (opts.approvalCode?.trim()) {
      sets.push("approval_code = ?");
      params.push(opts.approvalCode.trim());
    }
  } else if (to === "draft" || to === "in_review") {
    sets.push("approved_by = NULL", "approved_at = NULL", "withdrawn_at = NULL", "withdrawal_reason = NULL");
  } else if (to === "withdrawn") {
    sets.push("withdrawn_at = NOW()", "withdrawal_reason = ?");
    params.push(opts.reason?.trim() ?? "");
  }
  const res = await db.run(
    `UPDATE assets SET ${sets.join(", ")}
      WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL AND COALESCE(asset_status, 'draft') = ?`,
    [...params, assetId, tenantId, from ?? "draft"],
  );
  return res.changes > 0;
}
