import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/pg/index";
import sharp from "sharp";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb";
import { logger } from "../lib/logger";
import { UPLOADS_ROOT, readAssetFile, extFromName } from "./assetStorage";
import { getDriverForAsset } from "./storageConfig";

// ---------------------------------------------------------------------------
// Duplicate detection (Step 29)
//
// On every asset upload we fingerprint the file and check the tenant's existing
// fingerprints across three dimensions:
//   1. exact content   — SHA-256 of the raw bytes (catches re-uploads / renames)
//   2. filename        — normalized name (catches revised-as-new-asset)
//   3. similar image   — 64-bit aHash within Hamming distance ≤5 (catches
//                        resizes / re-exports / minor edits of raster images)
//
// Detection only WARNS — it never blocks the upload. All queries run through the
// tenant-scoped db wrapper, so matching never crosses tenants.
// ---------------------------------------------------------------------------

export type DuplicateMatchType = "exact_content" | "filename" | "similar_image";
export type DuplicateConfidence = "exact" | "high" | "medium";

export interface DuplicateMatch {
  type: DuplicateMatchType;
  confidence: DuplicateConfidence;
  existingAsset: {
    id: number;
    fileName: string;
    documentId: number;
    documentNumber: string;
    documentTitle: string;
    uploadedAt: string;
    uploadedBy: string;
  };
  message: string;
}

export interface DuplicateCheckResult {
  hasDuplicates: boolean;
  matches: DuplicateMatch[];
}

export interface Fingerprint {
  contentHash: string;
  perceptualHash: string | null;
}

// Raster formats Sharp can decode for aHash. Vector / non-image formats get a
// NULL perceptual hash (only exact-content + filename matching applies to them).
const AHASH_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "tiff", "tif"]);

/** True when the file is a raster image we can compute an aHash for. */
export function isHashableImage(fileName: string, mimeType: string): boolean {
  if (mimeType.startsWith("image/") && mimeType !== "image/svg+xml") return true;
  return AHASH_EXTS.has(extFromName(fileName));
}

/** SHA-256 of the raw file bytes (hex). */
export function computeContentHash(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/** Same SHA-256 as computeContentHash, streamed from disk (large uploads). */
export async function computeContentHashFromFile(absPath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(absPath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Average hash (aHash): resize to 8x8 grayscale, threshold each of the 64
 * pixels against the mean → a 64-char "0"/"1" string. Simple, robust to mild
 * compression / resize, and far cheaper than DCT-based pHash.
 */
export async function computeAHash(buffer: Buffer): Promise<string> {
  const pixels = await sharp(buffer)
    .resize(8, 8, { fit: "fill" })
    .grayscale()
    .raw()
    .toBuffer();

  let sum = 0;
  for (let i = 0; i < 64; i++) sum += pixels[i];
  const mean = sum / 64;

  let hash = "";
  for (let i = 0; i < 64; i++) hash += pixels[i] >= mean ? "1" : "0";
  return hash;
}

/** Bit-difference count between two equal-length hash strings. */
export function hammingDistance(h1: string, h2: string): number {
  if (h1.length !== h2.length) return Number.MAX_SAFE_INTEGER;
  let dist = 0;
  for (let i = 0; i < h1.length; i++) if (h1[i] !== h2[i]) dist++;
  return dist;
}

/**
 * Normalize a filename for "similar name" matching: drop the extension,
 * lowercase, trim, then repeatedly strip trailing version-ish tokens
 * (_v2, _final, _copy, _revised, _draft, " (1)", etc.) so "Zifi_VA_final (2).pdf"
 * and "zifi_va.pdf" collapse to the same key.
 */
export function normalizeFilename(name: string): string {
  let base = name.replace(/\.[A-Za-z0-9]+$/, "").toLowerCase().trim();
  let prev: string;
  do {
    prev = base;
    base = base.replace(/\s*\((\d+)\)\s*$/g, "");
    base = base.replace(/[\s_-]+(v\d+|final|copy|revised|draft|new|updated)\s*$/g, "");
    base = base.trim();
  } while (base !== prev);
  return base;
}

/** Compute the persisted fingerprint for a buffer (content hash + optional aHash). */
export async function computeFingerprint(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<Fingerprint> {
  const contentHash = computeContentHash(buffer);
  let perceptualHash: string | null = null;
  if (isHashableImage(fileName, mimeType)) {
    try {
      perceptualHash = await computeAHash(buffer);
    } catch (err) {
      logger.warn({ fileName, err: (err as Error).message }, "aHash failed; storing NULL perceptual hash");
      perceptualHash = null;
    }
  }
  return { contentHash, perceptualHash };
}

interface FpRow {
  asset_id: number;
  content_hash: string;
  file_name: string;
  perceptual_hash: string | null;
}

interface AssetInfoRow {
  id: number;
  file_name: string;
  uploaded_at: string;
  document_id: number;
  uploaded_by: number | null;
  document_number: string;
  document_title: string;
}

function formatDate(raw: string): string {
  // SQLite CURRENT_TIMESTAMP is "YYYY-MM-DD HH:MM:SS" in UTC. Normalize so the
  // Date constructor parses it, then render "Mon D, YYYY".
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

async function resolveExistingAsset(
  tdb: TenantDb,
  assetId: number,
): Promise<DuplicateMatch["existingAsset"] | null> {
  const a = await tdb.get<AssetInfoRow>(
    `SELECT a.id AS id, a.file_name AS file_name, a.uploaded_at AS uploaded_at,
            a.document_id AS document_id, a.uploaded_by AS uploaded_by,
            d.document_number AS document_number, d.title AS document_title
       FROM assets a
       JOIN documents d ON d.id = a.document_id
      WHERE a.id = ?`,
    [assetId],
  );
  if (!a) return null;

  let uploadedBy = "Unknown";
  if (a.uploaded_by != null) {
    const u = await tdb.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [a.uploaded_by]);
    if (u?.name) uploadedBy = u.name;
  }

  return {
    id: a.id,
    fileName: a.file_name,
    documentId: a.document_id,
    documentNumber: a.document_number,
    documentTitle: a.document_title,
    uploadedAt: a.uploaded_at,
    uploadedBy,
  };
}

/**
 * Check a candidate upload against the tenant's existing fingerprints.
 *
 * `fp` is the precomputed fingerprint of the candidate; `fileName` its original
 * name. `excludeAssetIds` removes assets that must not count as duplicates of
 * themselves (e.g. every member of the family being versioned).
 *
 * All reads are tenant-scoped. A single fingerprint scan feeds all three
 * methods — trivial at demo scale; the content_hash / perceptual_hash indexes
 * remain available for an indexed split if datasets ever grow large.
 */
export async function checkForDuplicates(
  tdb: TenantDb,
  fp: Fingerprint,
  fileName: string,
  excludeAssetIds: number[] = [],
  canReadDocument?: (documentId: number) => boolean | Promise<boolean>,
): Promise<DuplicateCheckResult> {
  const exclude = new Set(excludeAssetIds);
  const normName = normalizeFilename(fileName);

  const rows = await tdb.all<FpRow>(
    "SELECT asset_id, content_hash, file_name, perceptual_hash FROM asset_fingerprints",
  );

  const matches: DuplicateMatch[] = [];
  const matchedAssetIds = new Set<number>();

  // Authorization filter: even within a tenant, a caller may not be able to
  // read every document (e.g. brand-scoped DAC). A duplicate warning that
  // surfaced an out-of-scope document's number/title/uploader would leak
  // metadata, so each match's document is gated through the caller's read
  // predicate. Memoized per documentId to avoid re-checking across methods.
  const readCache = new Map<number, boolean>();
  const canShow = async (documentId: number): Promise<boolean> => {
    if (!canReadDocument) return true;
    let v = readCache.get(documentId);
    if (v === undefined) {
      v = await canReadDocument(documentId);
      readCache.set(documentId, v);
    }
    return v;
  };

  const pushMatch = async (
    assetId: number,
    type: DuplicateMatchType,
    confidence: DuplicateConfidence,
    makeMessage: (a: DuplicateMatch["existingAsset"]) => string,
  ): Promise<void> => {
    if (exclude.has(assetId) || matchedAssetIds.has(assetId)) return;
    const existing = await resolveExistingAsset(tdb, assetId);
    if (!existing) return;
    if (!(await canShow(existing.documentId))) {
      // Mark handled so a weaker method doesn't re-resolve the same denied asset.
      matchedAssetIds.add(assetId);
      return;
    }
    matchedAssetIds.add(assetId);
    matches.push({ type, confidence, existingAsset: existing, message: makeMessage(existing) });
  };

  // Method 1: exact content (SHA-256). Most severe; report first.
  for (const r of rows) {
    if (r.content_hash !== fp.contentHash) continue;
    await pushMatch(
      r.asset_id,
      "exact_content",
      "exact",
      (a) =>
        `This exact file was already uploaded to document ${a.documentNumber} (${a.documentTitle}) on ${formatDate(a.uploadedAt)}`,
    );
  }

  // Method 3 (evaluated before filename so a strong image match wins the slot):
  // perceptual image similarity. Only when both sides have an aHash and the
  // content differs (identical content already caught above).
  if (fp.perceptualHash) {
    const candidates: Array<{ assetId: number; dist: number }> = [];
    for (const r of rows) {
      if (!r.perceptual_hash) continue;
      if (r.content_hash === fp.contentHash) continue;
      const dist = hammingDistance(fp.perceptualHash, r.perceptual_hash);
      if (dist <= 5) candidates.push({ assetId: r.asset_id, dist });
    }
    candidates.sort((a, b) => a.dist - b.dist);
    for (const c of candidates) {
      const confidence: DuplicateConfidence = c.dist <= 2 ? "high" : "medium";
      await pushMatch(
        c.assetId,
        "similar_image",
        confidence,
        (a) =>
          `This image appears similar to '${a.fileName}' on document ${a.documentNumber}. The images may be variants of the same source.`,
      );
    }
  }

  // Method 2: filename match (normalized) — only when content differs.
  for (const r of rows) {
    if (r.content_hash === fp.contentHash) continue;
    if (normalizeFilename(r.file_name) !== normName) continue;
    await pushMatch(
      r.asset_id,
      "filename",
      "medium",
      (a) =>
        `A file with a similar name '${a.fileName}' exists on document ${a.documentNumber}. The content is different — this may be a newer version.`,
    );
  }

  return { hasDuplicates: matches.length > 0, matches };
}

/** Persist a fingerprint row for a freshly-saved asset (tenant-scoped insert). */
export async function insertFingerprint(
  tdb: TenantDb,
  assetId: number,
  fp: Fingerprint,
  fileName: string,
  fileSize: number,
  mimeType: string,
): Promise<void> {
  await tdb.run(
    `INSERT INTO asset_fingerprints
       (asset_id, content_hash, file_name, file_size, mime_type, perceptual_hash)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [assetId, fp.contentHash, fileName, fileSize, mimeType, fp.perceptualHash],
  );
}

interface BackfillRow {
  id: number;
  tenant_id: number;
  file_name: string;
  mime_type: string;
  file_path: string;
  storage_provider: string;
}

/**
 * One-time, idempotent backfill: compute + store fingerprints for any asset
 * that doesn't have one yet. Cross-tenant (uses the raw db) — each row carries
 * its asset's tenant_id. Per-asset failures (missing file, undecodable image)
 * are logged and skipped so a bad file never blocks startup.
 */
export async function backfillFingerprints(rawDb: Db): Promise<void> {
  const rows = (await rawDb.all(
    `SELECT a.id, a.tenant_id, a.file_name, a.mime_type, a.file_path, a.storage_provider
       FROM assets a
      WHERE a.file_path <> ''
        AND NOT EXISTS (SELECT 1 FROM asset_fingerprints f WHERE f.asset_id = a.id)`,
  )) as BackfillRow[];

  if (rows.length === 0) {
    logger.info("Fingerprint backfill: nothing to do");
    return;
  }

  let done = 0;
  let skipped = 0;
  for (const a of rows) {
    try {
      // Per-asset storage provider — S3-stored assets are read via their
      // tenant's driver; local ones straight from UPLOADS_ROOT.
      const buf =
        a.storage_provider === "s3"
          ? await (await getDriverForAsset(a.tenant_id, getTenantDb(rawDb, a.tenant_id), "s3")).read(a.file_path)
          : readAssetFile(path.join(UPLOADS_ROOT, a.file_path));
      const fp = await computeFingerprint(buf, a.file_name, a.mime_type);
      await rawDb.run(
        `INSERT INTO asset_fingerprints
           (tenant_id, asset_id, content_hash, file_name, file_size, mime_type, perceptual_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        [a.tenant_id, a.id, fp.contentHash, a.file_name, buf.length, a.mime_type, fp.perceptualHash],
      );
      done++;
    } catch (err) {
      skipped++;
      logger.warn({ assetId: a.id, err: (err as Error).message }, "Fingerprint backfill skipped asset");
    }
  }
  logger.info({ done, skipped }, "Fingerprint backfill complete");
}
