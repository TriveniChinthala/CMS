/**
 * Email-ready public copies of approved DAM images (migration 167).
 *
 * An email client fetches pictures with no session, and an approved email must never change after approval. So an
 * image is not served from its editable library file: publishing it "for email" writes a processed copy
 * (EXIF stripped, capped at 1200 px wide — twice the 600 px email width —, email-safe format) under
 * email-public/{tenant}/{sha256}.{ext}, named by its content and never overwritten. The public route
 * (routes/publicAsset.ts) serves it at GET /api/public-asset/{token}.{ext}: a CMS address, never a storage (S3)
 * address, with the headers webmail needs.
 *
 * A new version of the image produces a new sha256 and therefore a new row, a new token and a new URL; emails that
 * carry the old URL keep showing exactly what was approved. Recall flips `state` and the route answers 404 from
 * then on (best effort: mail apps may hold cached copies).
 */
import crypto from "node:crypto";
import path from "node:path";
import sharp from "sharp";
import type { Db } from "../../db/pg/index.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { getDriverForAsset, getStorageDriver } from "../storageConfig.js";
import { isLiveAssetStatus } from "./asset-approval.js";

/** Formats every mail client shows, served as they are. */
const EMAIL_SAFE = new Set(["png", "jpg", "jpeg", "gif"]);
/** Formats some mail clients refuse (webp, svg, ...): converted to PNG. */
const RASTERIZE = new Set(["webp", "svg", "bmp", "tiff", "tif"]);
/** Twice the 600 px email width: sharp on high-density screens, still small. */
const MAX_WIDTH = 1200;
/** Hard cap on the served copy. Gmail and doctors' phones do not want more. */
export const MAX_EMAIL_ASSET_BYTES = 1_500_000;

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif" };

export type EmailAssetErrorCode =
  | "not_found"
  | "not_approved"
  | "malware_detected"
  | "asset_expired"
  | "not_an_image"
  | "unreadable"
  | "too_large";

export class EmailAssetError extends Error {
  constructor(
    public readonly code: EmailAssetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EmailAssetError";
  }
}

export interface EmailPublicAssetRow {
  id: number;
  tenant_id: number;
  asset_id: number;
  token: string;
  sha256: string;
  ext: string;
  mime_type: string;
  byte_size: number;
  width_px: number | null;
  height_px: number | null;
  storage_path: string;
  storage_provider: string;
  state: "active" | "retired" | "recalled";
  reason: string | null;
  published_by: number | null;
  published_at: string;
  state_changed_at: string | null;
}

export const emailAssetStoragePath = (tenantId: number, sha256: string, ext: string): string =>
  `email-public/${tenantId}/${sha256}.${ext}`;

/** The public URL of a copy on a given CMS origin. */
export const emailAssetUrl = (baseUrl: string, row: Pick<EmailPublicAssetRow, "token" | "ext">): string =>
  `${baseUrl.replace(/\/+$/, "")}/api/public-asset/${row.token}.${row.ext}`;

/**
 * Turn the library file into the bytes the doctor's mail app gets. sharp strips metadata (EXIF, GPS) unless asked
 * to keep it, applies the EXIF orientation first (rotate()), and keeps transparency in PNG. GIF passes through
 * unchanged so an animation survives.
 */
async function toEmailBytes(
  original: Buffer,
  ext: string,
): Promise<{ bytes: Buffer; ext: string; width: number | null; height: number | null }> {
  try {
    if (ext === "gif") {
      const meta = await sharp(original).metadata();
      return { bytes: original, ext: "gif", width: meta.width ?? null, height: meta.height ?? null };
    }
    const base = sharp(original).rotate().resize({ width: MAX_WIDTH, withoutEnlargement: true });
    const out =
      ext === "jpg" || ext === "jpeg"
        ? await base.jpeg({ quality: 88 }).toBuffer({ resolveWithObject: true })
        : await base.png().toBuffer({ resolveWithObject: true });
    const outExt = ext === "jpg" || ext === "jpeg" ? "jpg" : "png";
    return { bytes: out.data, ext: outExt, width: out.info.width ?? null, height: out.info.height ?? null };
  } catch {
    throw new EmailAssetError("unreadable", "The image file could not be read or converted.");
  }
}

/**
 * Publish an approved image for email use. Idempotent: the same bytes give back the existing copy (a recalled one
 * is reactivated — republishing is a deliberate approver's act). Throws EmailAssetError when the asset is not fit.
 */
export async function publishEmailAsset(
  db: Db,
  tenantId: number,
  assetId: number,
  userId: number,
): Promise<EmailPublicAssetRow> {
  const asset = await db.get<{
    id: number;
    file_name: string;
    file_path: string;
    storage_provider: string | null;
    asset_status: string | null;
    scan_status: string | null;
    expiry_date: string | null;
    deleted_at: string | null;
  }>(
    `SELECT id, file_name, file_path, storage_provider, asset_status, scan_status, expiry_date::text AS expiry_date, deleted_at
       FROM assets WHERE id = ? AND tenant_id = ?`,
    [assetId, tenantId],
  );
  if (!asset || asset.deleted_at) throw new EmailAssetError("not_found", "Asset not found.");
  if (!isLiveAssetStatus(asset.asset_status)) {
    throw new EmailAssetError("not_approved", "Approve the asset first: only an approved or active image can be published for email.");
  }
  if (asset.scan_status === "infected") {
    throw new EmailAssetError("malware_detected", "This file was flagged by the malware scan and cannot be published.");
  }
  if (asset.expiry_date && new Date(asset.expiry_date).getTime() < Date.now()) {
    throw new EmailAssetError("asset_expired", "This asset has passed its expiry date.");
  }
  const srcExt = path.extname(asset.file_path || asset.file_name).slice(1).toLowerCase();
  if (!EMAIL_SAFE.has(srcExt) && !RASTERIZE.has(srcExt)) {
    throw new EmailAssetError("not_an_image", `Only images can be published for email (this file is .${srcExt || "?"}). For a video, publish a poster image.`);
  }

  const tdb = getTenantDb(db, tenantId);
  const readDriver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);
  let original: Buffer;
  try {
    original = await readDriver.read(asset.file_path);
  } catch {
    throw new EmailAssetError("unreadable", "The image file could not be read from storage.");
  }
  const out = await toEmailBytes(original, srcExt);
  if (out.bytes.length > MAX_EMAIL_ASSET_BYTES) {
    throw new EmailAssetError(
      "too_large",
      `The email copy would be ${Math.round(out.bytes.length / 1024)} KB; the limit is ${Math.round(MAX_EMAIL_ASSET_BYTES / 1024)} KB. Upload a smaller or more compressible image.`,
    );
  }
  const sha256 = crypto.createHash("sha256").update(out.bytes).digest("hex");

  const existing = await db.get<EmailPublicAssetRow>(
    "SELECT * FROM email_public_assets WHERE tenant_id = ? AND asset_id = ? AND sha256 = ?",
    [tenantId, assetId, sha256],
  );
  if (existing) {
    if (existing.state === "active") return existing;
    await db.run(
      "UPDATE email_public_assets SET state = 'active', reason = NULL, state_changed_by = ?, state_changed_at = NOW() WHERE id = ?",
      [userId, existing.id],
    );
    return (await db.get<EmailPublicAssetRow>("SELECT * FROM email_public_assets WHERE id = ?", [existing.id]))!;
  }

  // The copy is written with the tenant's current driver (which may differ from where the source sits).
  const writeDriver = await getStorageDriver(tenantId, tdb);
  const storagePath = emailAssetStoragePath(tenantId, sha256, out.ext);
  await writeDriver.write(storagePath, out.bytes, {
    contentType: MIME[out.ext],
    // The bytes never change, but a short public cache keeps a recall meaningful.
    cacheControl: "public, max-age=86400",
  });

  const token = crypto.randomBytes(16).toString("hex");
  try {
    const ins = await db.run(
      `INSERT INTO email_public_assets
         (tenant_id, asset_id, token, sha256, ext, mime_type, byte_size, width_px, height_px,
          storage_path, storage_provider, state, published_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [tenantId, assetId, token, sha256, out.ext, MIME[out.ext], out.bytes.length, out.width, out.height, storagePath, writeDriver.provider, userId],
    );
    return (await db.get<EmailPublicAssetRow>("SELECT * FROM email_public_assets WHERE id = ?", [Number(ins.lastInsertRowid)]))!;
  } catch (err) {
    // Two approvers publishing at once: the other insert won; serve theirs.
    if ((err as { code?: string }).code === "23505") {
      const raced = await db.get<EmailPublicAssetRow>(
        "SELECT * FROM email_public_assets WHERE tenant_id = ? AND asset_id = ? AND sha256 = ?",
        [tenantId, assetId, sha256],
      );
      if (raced) return raced;
    }
    throw err;
  }
}

/** Every active email-ready copy of the tenant, with its source asset's name — the builder's image picker. */
export async function listTenantEmailAssets(
  db: Db,
  tenantId: number,
): Promise<Array<EmailPublicAssetRow & { file_name: string; alt_text: string | null; brand_id: number | null }>> {
  return db.all(
    `SELECT e.*, a.file_name, a.alt_text, a.brand_id
       FROM email_public_assets e
       JOIN assets a ON a.id = e.asset_id AND a.tenant_id = e.tenant_id
      WHERE e.tenant_id = ? AND e.state = 'active' AND a.deleted_at IS NULL
      ORDER BY e.published_at DESC, e.id DESC`,
    [tenantId],
  );
}

export async function listEmailAssets(db: Db, tenantId: number, assetId: number): Promise<EmailPublicAssetRow[]> {
  return db.all<EmailPublicAssetRow>(
    "SELECT * FROM email_public_assets WHERE tenant_id = ? AND asset_id = ? ORDER BY published_at DESC, id DESC",
    [tenantId, assetId],
  );
}

/** Recall (or retire) one copy. Returns false when it is not there or already in that state. */
export async function setEmailAssetState(
  db: Db,
  tenantId: number,
  id: number,
  state: "active" | "retired" | "recalled",
  userId: number | null,
  reason: string | null,
): Promise<boolean> {
  const res = await db.run(
    "UPDATE email_public_assets SET state = ?, reason = ?, state_changed_by = ?, state_changed_at = NOW() WHERE id = ? AND tenant_id = ? AND state <> ?",
    [state, reason, userId, id, tenantId, state],
  );
  return res.changes > 0;
}

/**
 * When an asset stops being live (withdrawn, expired, erased, archived), its active email copies stop being served.
 * 'recalled' for a deliberate withdrawal, 'retired' otherwise. Returns how many were flipped.
 */
export async function retireEmailAssetsForAsset(
  db: Db,
  tenantId: number,
  assetId: number,
  state: "retired" | "recalled",
  reason: string | null,
  userId: number | null = null,
): Promise<number> {
  const res = await db.run(
    "UPDATE email_public_assets SET state = ?, reason = ?, state_changed_by = ?, state_changed_at = NOW() WHERE tenant_id = ? AND asset_id = ? AND state = 'active'",
    [state, reason, userId, tenantId, assetId],
  );
  return res.changes;
}

/** The row behind a public URL token, only while it is served. Tenant-less on purpose: the token is the lookup. */
export async function resolveEmailAsset(db: Db, token: string): Promise<EmailPublicAssetRow | null> {
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  const row = await db.get<EmailPublicAssetRow>("SELECT * FROM email_public_assets WHERE token = ?", [token]);
  return row && row.state === "active" ? row : null;
}

/** The served bytes of a resolved copy. */
export async function readEmailAssetBytes(db: Db, row: EmailPublicAssetRow): Promise<Buffer> {
  const tdb = getTenantDb(db, row.tenant_id);
  const driver = await getDriverForAsset(row.tenant_id, tdb, row.storage_provider);
  return driver.read(row.storage_path);
}
