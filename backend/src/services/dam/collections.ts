import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { Db } from "../../db/pg/index.js";
import { BCRYPT_COST } from "../userProvisioning.js";
import { searchAssets, type AssetSearchFilters, type AssetSearchRow } from "./asset-library.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface CollectionRow {
  id: number;
  tenant_id: number;
  name: string;
  description: string | null;
  collection_type: string;
  smart_rules: Record<string, unknown> | null;
  cover_asset_id: number | null;
  is_public: boolean;
  created_by: number;
  created_at: string;
  asset_count?: number;
  created_by_name?: string | null;
}

export async function listCollections(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<CollectionRow[]> {
  return db.all<CollectionRow>(
    `SELECT c.*, u.name AS created_by_name,
            (SELECT COUNT(*) FROM asset_collection_items i WHERE i.collection_id = c.id) AS asset_count
       FROM asset_collections c
       LEFT JOIN users u ON u.id = c.created_by AND u.tenant_id = c.tenant_id
      WHERE c.tenant_id = ? AND (c.is_public = true OR c.created_by = ?)
      ORDER BY c.name`,
    [tenantId, userId],
  );
}

export async function getCollection(
  db: Db,
  tenantId: number,
  id: number,
): Promise<CollectionRow | undefined> {
  return db.get<CollectionRow>(
    `SELECT c.*, (SELECT COUNT(*) FROM asset_collection_items i WHERE i.collection_id = c.id) AS asset_count
       FROM asset_collections c WHERE c.tenant_id = ? AND c.id = ?`,
    [tenantId, id],
  );
}

export async function createCollection(
  db: Db,
  tenantId: number,
  input: {
    name: string;
    description?: string | null;
    collectionType?: string;
    smartRules?: unknown;
    isPublic?: boolean;
    createdBy: number;
  },
): Promise<number> {
  const res = await db.run(
    `INSERT INTO asset_collections (tenant_id, name, description, collection_type, smart_rules, is_public, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      tenantId,
      input.name,
      input.description ?? null,
      input.collectionType === "smart" ? "smart" : "manual",
      input.smartRules ? JSON.stringify(input.smartRules) : null,
      input.isPublic !== false,
      input.createdBy,
    ],
  );
  return Number(res.lastInsertRowid);
}

export async function updateCollection(
  db: Db,
  tenantId: number,
  id: number,
  patch: Record<string, unknown>,
): Promise<number> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if ("name" in patch) { sets.push("name = ?"); params.push(String(patch.name)); }
  if ("description" in patch) { sets.push("description = ?"); params.push(patch.description ? String(patch.description) : null); }
  if ("is_public" in patch) { sets.push("is_public = ?"); params.push(patch.is_public === true); }
  if ("cover_asset_id" in patch) {
    const n = Number(patch.cover_asset_id);
    sets.push("cover_asset_id = ?");
    params.push(Number.isInteger(n) && n > 0 ? n : null);
  }
  if ("smart_rules" in patch) {
    sets.push("smart_rules = ?");
    params.push(patch.smart_rules ? JSON.stringify(patch.smart_rules) : null);
  }
  if ("collection_type" in patch) {
    sets.push("collection_type = ?");
    params.push(patch.collection_type === "smart" ? "smart" : "manual");
  }
  if (sets.length === 0) return 0;
  sets.push("updated_at = NOW()");
  params.push(id, tenantId);
  const res = await db.run(
    `UPDATE asset_collections SET ${sets.join(", ")} WHERE id = ? AND tenant_id = ?`,
    params,
  );
  return res.changes;
}

export async function deleteCollection(db: Db, tenantId: number, id: number): Promise<number> {
  const res = await db.run("DELETE FROM asset_collections WHERE id = ? AND tenant_id = ?", [id, tenantId]);
  return res.changes;
}

export async function addAssetsToCollection(
  db: Db,
  tenantId: number,
  collectionId: number,
  assetIds: number[],
  addedBy: number,
): Promise<number> {
  let added = 0;
  for (const assetId of assetIds) {
    const owned = await db.get<{ id: number }>(
      "SELECT id FROM assets WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL",
      [assetId, tenantId],
    );
    if (!owned) continue;
    const res = await db.run(
      `INSERT INTO asset_collection_items (collection_id, asset_id, added_by)
       VALUES (?, ?, ?) ON CONFLICT (collection_id, asset_id) DO NOTHING`,
      [collectionId, assetId, addedBy],
    );
    added += res.changes;
  }
  return added;
}

export async function removeAssetFromCollection(
  db: Db,
  collectionId: number,
  assetId: number,
): Promise<number> {
  const res = await db.run(
    "DELETE FROM asset_collection_items WHERE collection_id = ? AND asset_id = ?",
    [collectionId, assetId],
  );
  return res.changes;
}

/**
 * Manual collections list their explicit members; smart collections run their
 * stored rules through the library search so membership stays live.
 */
export async function getCollectionAssets(
  db: Db,
  tenantId: number,
  collectionId: number,
): Promise<AssetSearchRow[]> {
  const collection = await getCollection(db, tenantId, collectionId);
  if (!collection) return [];
  if (collection.collection_type === "smart" && collection.smart_rules) {
    const rules = collection.smart_rules as Record<string, unknown>;
    const filters: AssetSearchFilters = {
      q: typeof rules.q === "string" ? rules.q : undefined,
      assetTypes: Array.isArray(rules.asset_type) ? (rules.asset_type as string[]) : undefined,
      statuses: Array.isArray(rules.status) ? (rules.status as string[]) : undefined,
      brandIds: Array.isArray(rules.brand_id) ? (rules.brand_id as number[]).map(Number) : undefined,
      countryCodes: Array.isArray(rules.country_code) ? (rules.country_code as string[]) : undefined,
      channels: Array.isArray(rules.channel) ? (rules.channel as string[]) : undefined,
      formats: Array.isArray(rules.format) ? (rules.format as string[]) : undefined,
      rightsStatus: typeof rules.rights_status === "string" ? rules.rights_status : undefined,
      pageSize: 200,
    };
    return (await searchAssets(db, tenantId, filters)).assets;
  }
  return (await searchAssets(db, tenantId, { collectionId, pageSize: 200 })).assets;
}

// ---------------------------------------------------------------------------
// Share links
// ---------------------------------------------------------------------------

export interface ShareLinkRow {
  id: number;
  tenant_id: number;
  asset_id: number | null;
  collection_id: number | null;
  share_token: string;
  shared_by: number;
  shared_with_email: string | null;
  password_hash: string | null;
  expires_at: string;
  max_downloads: number | null;
  download_count: number;
  is_active: boolean;
  created_at: string;
}

export interface CreateShareInput {
  assetId?: number | null;
  collectionId?: number | null;
  expiresInDays: number;
  password?: string | null;
  maxDownloads?: number | null;
  sharedWithEmail?: string | null;
  sharedBy: number;
}

export async function createShareLink(
  db: Db,
  tenantId: number,
  input: CreateShareInput,
): Promise<{ token: string; share_url: string; id: number }> {
  // crypto.randomBytes, never Math.random — this token is the only thing
  // standing between an unauthenticated caller and the asset bytes.
  const token = crypto.randomBytes(32).toString("base64url");
  const passwordHash = input.password
    ? await bcrypt.hash(input.password, BCRYPT_COST)
    : null;
  const days = Math.max(1, Math.min(365, Math.trunc(input.expiresInDays || 7)));
  const res = await db.run(
    `INSERT INTO asset_share_links
       (tenant_id, asset_id, collection_id, share_token, shared_by, shared_with_email,
        password_hash, expires_at, max_downloads)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW() + make_interval(days => ?), ?)`,
    [
      tenantId,
      input.assetId ?? null,
      input.collectionId ?? null,
      token,
      input.sharedBy,
      input.sharedWithEmail ?? null,
      passwordHash,
      days,
      input.maxDownloads ?? null,
    ],
  );
  return { token, share_url: `/dam/shared/${token}`, id: Number(res.lastInsertRowid) };
}

export type ShareResolution =
  | { ok: true; link: ShareLinkRow }
  | { ok: false; reason: "not_found" | "expired" | "revoked" | "download_limit" | "password_required" | "password_invalid" };

/**
 * Public-endpoint gate. Looked up cross-tenant on purpose: the token is the
 * only identifier an anonymous caller has, and it carries its own tenant.
 */
export async function resolveShareLink(
  db: Db,
  token: string,
  password?: string | null,
): Promise<ShareResolution> {
  const link = await db.get<ShareLinkRow>(
    "SELECT * FROM asset_share_links WHERE share_token = ?",
    [token],
  );
  if (!link) return { ok: false, reason: "not_found" };
  if (!link.is_active) return { ok: false, reason: "revoked" };
  if (new Date(link.expires_at).getTime() < Date.now()) return { ok: false, reason: "expired" };
  if (link.max_downloads != null && link.download_count >= link.max_downloads) {
    return { ok: false, reason: "download_limit" };
  }
  if (link.password_hash) {
    if (!password) return { ok: false, reason: "password_required" };
    // bcrypt.compare is constant-time for a given hash — same primitive the
    // login path uses (routes/auth.ts), not a hand-rolled string comparison.
    const valid = await bcrypt.compare(password, link.password_hash);
    if (!valid) return { ok: false, reason: "password_invalid" };
  }
  return { ok: true, link };
}

export async function incrementShareDownload(db: Db, id: number): Promise<void> {
  await db.run("UPDATE asset_share_links SET download_count = download_count + 1 WHERE id = ?", [id]);
}

export async function listShareLinks(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<Array<Omit<ShareLinkRow, "password_hash"> & { has_password: boolean }>> {
  const rows = await db.all<ShareLinkRow>(
    `SELECT * FROM asset_share_links
      WHERE tenant_id = ? AND asset_id = ? AND is_active = true
      ORDER BY created_at DESC`,
    [tenantId, assetId],
  );
  return rows.map(({ password_hash, ...rest }) => ({ ...rest, has_password: password_hash != null }));
}

export async function revokeShareLink(db: Db, tenantId: number, id: number): Promise<number> {
  const res = await db.run(
    "UPDATE asset_share_links SET is_active = false WHERE id = ? AND tenant_id = ?",
    [id, tenantId],
  );
  return res.changes;
}

export async function collectionsForAsset(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<Array<{ id: number; name: string }>> {
  return db.all<{ id: number; name: string }>(
    `SELECT c.id, c.name
       FROM asset_collections c
       JOIN asset_collection_items i ON i.collection_id = c.id
      WHERE c.tenant_id = ? AND i.asset_id = ?
      ORDER BY c.name`,
    [tenantId, assetId],
  );
}
