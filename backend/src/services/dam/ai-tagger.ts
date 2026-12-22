import sharp from "sharp";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { isAiAvailable, completeVision, visionMediaTypeFor } from "../aiClient.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { getDriverForAsset, fetchToLocal } from "../storageConfig.js";
import { extFromName, EXTENSION_TO_MIME } from "../assetStorage.js";
import { isImageExt, NO_RENDITION_EXTS } from "./metadata-extractor.js";

export interface AiImageAnalysis {
  tags: string[];
  description: string;
  image_type: string | null;
  contains_text: boolean;
  text_content: string | null;
  contains_people: boolean;
  medical_content: boolean;
}

const PROMPT = `Analyze this pharmaceutical image. Return ONLY JSON:
{"tags":["keyword1","keyword2"],"description":"one sentence",
 "image_type":"photograph|illustration|chart|diagram|logo|packshot",
 "contains_text":true/false,"text_content":"visible text",
 "contains_people":true/false,"medical_content":true/false}`;

/** Vision payloads are capped, and a 40MP source wastes tokens for no gain. */
const MAX_EDGE_PX = 1200;

const VALID_IMAGE_TYPES = new Set([
  "photograph",
  "illustration",
  "chart",
  "diagram",
  "logo",
  "packshot",
]);

function parseAnalysis(raw: string): AiImageAnalysis | null {
  // Models sometimes wrap JSON in prose or a fenced block; take the outermost
  // object rather than trusting the whole reply to parse.
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const tags = Array.isArray(parsed.tags)
    ? parsed.tags.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim())
    : [];
  const imageType = typeof parsed.image_type === "string" ? parsed.image_type.toLowerCase() : null;
  return {
    tags,
    description: typeof parsed.description === "string" ? parsed.description : "",
    image_type: imageType && VALID_IMAGE_TYPES.has(imageType) ? imageType : null,
    contains_text: parsed.contains_text === true,
    text_content: typeof parsed.text_content === "string" ? parsed.text_content : null,
    contains_people: parsed.contains_people === true,
    medical_content: parsed.medical_content === true,
  };
}

/** Downscale + normalise to a media type the vision API accepts. */
async function prepareImage(
  buffer: Buffer,
  mimeType: string,
): Promise<{ data: Buffer; mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp" }> {
  const direct = visionMediaTypeFor(mimeType);
  const resized = await sharp(buffer)
    .resize(MAX_EDGE_PX, MAX_EDGE_PX, { fit: "inside", withoutEnlargement: true });
  if (direct === "image/png") return { data: await resized.png().toBuffer(), mediaType: "image/png" };
  return { data: await resized.flatten({ background: "#ffffff" }).jpeg({ quality: 85 }).toBuffer(), mediaType: "image/jpeg" };
}

function mergeTags(existing: unknown, aiTags: string[]): string[] {
  const manual = Array.isArray(existing) ? existing.filter((t): t is string => typeof t === "string") : [];
  const seen = new Set(manual.map((t) => t.toLowerCase()));
  const merged = [...manual];
  for (const tag of aiTags) {
    if (!seen.has(tag.toLowerCase())) {
      seen.add(tag.toLowerCase());
      merged.push(tag);
    }
  }
  return merged;
}

export type TagOutcome =
  | { status: "tagged"; analysis: AiImageAnalysis }
  | { status: "skipped"; reason: string };

/**
 * Vision-tag one image asset and persist ai_tags / ai_description, merging the
 * AI keywords into `tags` without clobbering manually-entered ones. Silently
 * skipped when ANTHROPIC_API_KEY is unset or the asset isn't a decodable image.
 */
export async function autoTagImage(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<TagOutcome> {
  if (!isAiAvailable()) return { status: "skipped", reason: "ai_unavailable" };

  const asset = await db.get<{
    id: number;
    file_name: string;
    file_path: string;
    mime_type: string;
    storage_provider: string | null;
    tags: unknown;
  }>(
    "SELECT id, file_name, file_path, mime_type, storage_provider, tags FROM assets WHERE id = ? AND tenant_id = ?",
    [assetId, tenantId],
  );
  if (!asset) return { status: "skipped", reason: "not_found" };

  const ext = extFromName(asset.file_name);
  if (!isImageExt(ext) || NO_RENDITION_EXTS.has(ext)) {
    return { status: "skipped", reason: "not_an_image" };
  }

  let localised: { absPath: string; cleanup: () => void };
  try {
    const tdb = getTenantDb(db, tenantId);
    const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);
    localised = await fetchToLocal(driver, asset.file_path);
  } catch (err) {
    logger.warn({ assetId, err: (err as Error).message }, "dam: ai-tagger cannot read source");
    return { status: "skipped", reason: "source_unavailable" };
  }

  try {
    const mime = asset.mime_type || EXTENSION_TO_MIME[ext] || "image/jpeg";
    const source = await sharp(localised.absPath).toBuffer();
    const prepared = await prepareImage(source, mime);
    const raw = await completeVision({
      prompt: PROMPT,
      image: prepared.data,
      mediaType: prepared.mediaType,
      maxTokens: 1024,
    });
    const analysis = parseAnalysis(raw);
    if (!analysis) {
      logger.warn({ assetId }, "dam: ai-tagger response was not parseable JSON");
      return { status: "skipped", reason: "unparseable_response" };
    }

    const merged = mergeTags(asset.tags, analysis.tags);
    await db.run(
      `UPDATE assets
          SET ai_tags = ?, ai_description = ?, tags = ?,
              asset_type = COALESCE(?, asset_type),
              extracted_metadata = COALESCE(extracted_metadata, '{}'::jsonb) || ?::jsonb
        WHERE id = ? AND tenant_id = ?`,
      [
        JSON.stringify(analysis.tags),
        analysis.description || null,
        JSON.stringify(merged),
        analysis.image_type,
        JSON.stringify({
          ai_contains_text: analysis.contains_text,
          ai_text_content: analysis.text_content,
          ai_contains_people: analysis.contains_people,
          ai_medical_content: analysis.medical_content,
        }),
        assetId,
        tenantId,
      ],
    );
    return { status: "tagged", analysis };
  } catch (err) {
    logger.warn({ assetId, err: (err as Error).message }, "dam: ai tagging failed");
    return { status: "skipped", reason: "ai_error" };
  } finally {
    localised.cleanup();
  }
}

export interface StoredAiAnalysis {
  ai_tags: string[];
  ai_description: string | null;
  tags: string[];
  asset_type: string | null;
  dominant_colors: string[];
  extracted_metadata: Record<string, unknown>;
}

export async function getStoredAiAnalysis(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<StoredAiAnalysis | undefined> {
  return db.get<StoredAiAnalysis>(
    `SELECT ai_tags, ai_description, tags, asset_type, dominant_colors, extracted_metadata
       FROM assets WHERE id = ? AND tenant_id = ?`,
    [assetId, tenantId],
  );
}
