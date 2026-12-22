import type { Db } from "../../db/pg/index.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface CaptionRow {
  id: number;
  tenant_id: number;
  asset_id: number;
  language_code: string;
  language_label: string;
  caption_format: string;
  caption_file_path: string;
  caption_text: string | null;
  is_default: boolean;
  uploaded_by: number;
  uploaded_at: string;
}

/**
 * Strip cue numbers, timestamps and WEBVTT/NOTE headers so the remaining
 * spoken text can be indexed for search.
 */
export function extractCaptionText(source: string): string {
  const lines = source.split(/\r?\n/);
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^WEBVTT/i.test(line)) continue;
    if (/^(NOTE|STYLE|REGION)\b/i.test(line)) continue;
    if (/^\d+$/.test(line)) continue;
    if (/-->/.test(line)) continue;
    out.push(line.replace(/<[^>]+>/g, ""));
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

export function detectCaptionFormat(fileName: string, source: string): "vtt" | "srt" {
  if (/^\s*WEBVTT/i.test(source)) return "vtt";
  if (/\.vtt$/i.test(fileName)) return "vtt";
  return "srt";
}

export async function listCaptions(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<CaptionRow[]> {
  return db.all<CaptionRow>(
    `SELECT * FROM asset_captions WHERE tenant_id = ? AND asset_id = ?
      ORDER BY is_default DESC, language_label`,
    [tenantId, assetId],
  );
}

export async function getCaption(
  db: Db,
  tenantId: number,
  captionId: number,
): Promise<CaptionRow | undefined> {
  return db.get<CaptionRow>("SELECT * FROM asset_captions WHERE tenant_id = ? AND id = ?", [
    tenantId,
    captionId,
  ]);
}

export async function upsertCaption(
  db: Db,
  tenantId: number,
  input: {
    assetId: number;
    languageCode: string;
    languageLabel: string;
    format: string;
    filePath: string;
    text: string;
    isDefault: boolean;
    uploadedBy: number;
  },
): Promise<CaptionRow | undefined> {
  await db.run(
    `INSERT INTO asset_captions
       (tenant_id, asset_id, language_code, language_label, caption_format,
        caption_file_path, caption_text, is_default, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (asset_id, language_code) DO UPDATE SET
       language_label = EXCLUDED.language_label,
       caption_format = EXCLUDED.caption_format,
       caption_file_path = EXCLUDED.caption_file_path,
       caption_text = EXCLUDED.caption_text,
       is_default = EXCLUDED.is_default,
       uploaded_by = EXCLUDED.uploaded_by,
       uploaded_at = NOW()`,
    [
      tenantId, input.assetId, input.languageCode, input.languageLabel, input.format,
      input.filePath, input.text, input.isDefault, input.uploadedBy,
    ],
  );
  if (input.isDefault) await setDefaultByLanguage(db, tenantId, input.assetId, input.languageCode);
  return db.get<CaptionRow>(
    "SELECT * FROM asset_captions WHERE tenant_id = ? AND asset_id = ? AND language_code = ?",
    [tenantId, input.assetId, input.languageCode],
  );
}

async function setDefaultByLanguage(
  db: Db,
  tenantId: number,
  assetId: number,
  languageCode: string,
): Promise<void> {
  await db.run(
    "UPDATE asset_captions SET is_default = (language_code = ?) WHERE tenant_id = ? AND asset_id = ?",
    [languageCode, tenantId, assetId],
  );
}

export async function setDefaultCaption(
  db: Db,
  tenantId: number,
  captionId: number,
): Promise<CaptionRow | undefined> {
  const caption = await getCaption(db, tenantId, captionId);
  if (!caption) return undefined;
  await setDefaultByLanguage(db, tenantId, caption.asset_id, caption.language_code);
  return getCaption(db, tenantId, captionId);
}

export async function deleteCaption(
  db: Db,
  tenantId: number,
  captionId: number,
): Promise<CaptionRow | undefined> {
  const caption = await getCaption(db, tenantId, captionId);
  if (!caption) return undefined;
  await db.run("DELETE FROM asset_captions WHERE tenant_id = ? AND id = ?", [tenantId, captionId]);
  return caption;
}
