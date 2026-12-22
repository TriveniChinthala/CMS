import sharp from "sharp";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { computeAHash } from "../duplicate-detector.js";

/**
 * 64-bit average hash rendered as 16 hex chars.
 *
 * Reuses duplicate-detector's computeAHash (same 8x8 grayscale mean threshold)
 * and converts its "0"/"1" string to hex through BigInt. Number-based
 * parseInt("…", 2) cannot hold 64 bits — it silently loses the low-order bits
 * and makes distant images compare as identical — so every conversion and the
 * Hamming distance below go through BigInt.
 */
export async function computePerceptualHash(input: Buffer | string): Promise<string> {
  const buffer = typeof input === "string" ? await sharp(input).toBuffer() : input;
  const bits = await computeAHash(buffer);
  return BigInt(`0b${bits}`).toString(16).padStart(16, "0");
}

function popcount(v: bigint): number {
  let n = 0;
  let x = v;
  while (x > 0n) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** 1.0 = identical, 0.0 = every bit differs. */
export function computeSimilarity(hashA: string, hashB: string): number {
  if (!hashA || !hashB) return 0;
  let a: bigint;
  let b: bigint;
  try {
    a = BigInt(`0x${hashA}`);
    b = BigInt(`0x${hashB}`);
  } catch {
    return 0;
  }
  return 1 - popcount(a ^ b) / 64;
}

export interface SimilarAsset {
  asset_id: number;
  file_name: string;
  document_id: number | null;
  similarity: number;
}

/**
 * Compare one asset's phash against every other hashed asset in the tenant.
 * Results above `threshold` are cached in asset_similarity_cache (a,b ordered
 * low-id-first so the unique pair constraint holds regardless of direction).
 */
export async function findSimilarAssets(
  db: Db,
  tenantId: number,
  assetId: number,
  threshold = 0.7,
  limit = 10,
): Promise<SimilarAsset[]> {
  const self = await db.get<{ phash: string | null }>(
    "SELECT phash FROM assets WHERE id = ? AND tenant_id = ?",
    [assetId, tenantId],
  );
  if (!self?.phash) return [];

  const others = await db.all<{
    id: number;
    file_name: string;
    document_id: number | null;
    phash: string;
  }>(
    `SELECT id, file_name, document_id, phash
       FROM assets
      WHERE tenant_id = ? AND id <> ? AND phash IS NOT NULL AND deleted_at IS NULL`,
    [tenantId, assetId],
  );

  const scored = others
    .map((o) => ({
      asset_id: o.id,
      file_name: o.file_name,
      document_id: o.document_id,
      similarity: computeSimilarity(self.phash!, o.phash),
    }))
    .filter((s) => s.similarity >= threshold)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);

  for (const s of scored) {
    const [a, b] = assetId < s.asset_id ? [assetId, s.asset_id] : [s.asset_id, assetId];
    try {
      await db.run(
        `INSERT INTO asset_similarity_cache (tenant_id, asset_a_id, asset_b_id, similarity_score)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (asset_a_id, asset_b_id)
         DO UPDATE SET similarity_score = EXCLUDED.similarity_score, computed_at = NOW()`,
        [tenantId, a, b, s.similarity],
      );
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "dam: similarity cache write failed");
    }
  }
  return scored;
}

/** Near-duplicate warning emitted in the upload response. */
export interface SimilarityWarning {
  asset_id: number;
  file_name: string;
  similarity: number;
}

const NEAR_DUPLICATE_THRESHOLD = 0.85;

export async function checkNearDuplicates(
  db: Db,
  tenantId: number,
  assetId: number,
  phash: string,
): Promise<SimilarityWarning[]> {
  const others = await db.all<{ id: number; file_name: string; phash: string }>(
    `SELECT id, file_name, phash
       FROM assets
      WHERE tenant_id = ? AND id <> ? AND phash IS NOT NULL AND deleted_at IS NULL`,
    [tenantId, assetId],
  );
  return others
    .map((o) => ({
      asset_id: o.id,
      file_name: o.file_name,
      similarity: computeSimilarity(phash, o.phash),
    }))
    .filter((s) => s.similarity > NEAR_DUPLICATE_THRESHOLD)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 5);
}

function toHex(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
}

/**
 * Top dominant colours as hex. Downsamples to 10x10 and counts the coarsely
 * quantised pixels so near-identical shades collapse into one swatch.
 */
export async function extractDominantColors(input: Buffer | string, count = 5): Promise<string[]> {
  try {
    const { data, info } = await sharp(input)
      .resize(10, 10, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const channels = info.channels;
    const tally = new Map<string, { n: number; r: number; g: number; b: number }>();
    for (let i = 0; i + channels - 1 < data.length; i += channels) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      // Quantise to 32-step buckets so shading noise doesn't fragment the count.
      const key = `${r >> 5}-${g >> 5}-${b >> 5}`;
      const hit = tally.get(key);
      if (hit) {
        hit.n++;
        hit.r += r;
        hit.g += g;
        hit.b += b;
      } else {
        tally.set(key, { n: 1, r, g, b });
      }
    }
    return [...tally.values()]
      .sort((a, b) => b.n - a.n)
      .slice(0, count)
      .map((c) => `#${toHex(c.r / c.n)}${toHex(c.g / c.n)}${toHex(c.b / c.n)}`.toUpperCase());
  } catch (err) {
    logger.info({ err: (err as Error).message }, "dam: dominant colour extraction skipped");
    return [];
  }
}
