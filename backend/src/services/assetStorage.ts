import fs from "node:fs";
import path from "node:path";
import { UPLOADS_ROOT } from "../lib/appPaths";

// Re-exported so existing importers (storageConfig, support-requests,
// conversionRunner, …) keep resolving the same canonical uploads root.
export { UPLOADS_ROOT };

// ---------------------------------------------------------------------------
// Step 12B file type tiers
// ---------------------------------------------------------------------------
//
// Tier 1 (render inline natively): pdf + raster images. Watermark applies.
// Tier 2 (server convert -> PDF):   Office formats. Watermark applies to the
//                                   CONVERTED PDF; the original is preserved.
// Tier 2.5 (native browser play):   video + audio. No watermark in v1.
// Tier 3 (download-only):           Adobe source, archives, metadata files.
//                                   No preview, no watermark.
//
// SVG (CMS-248) is accepted as Tier 3, download-only, and every response
// serving one is sandboxed (lib/svgSandbox.ts), because an SVG can carry script.
// Anything not in this allowlist is rejected with 415 — including
// executables (.exe/.dmg/.app/.msi/.bat/.sh/.ps1) and arbitrary scripts.

export const TIER1_EXTENSIONS = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp"]);
export const TIER2_EXTENSIONS = new Set(["pptx", "ppt", "docx", "doc", "xlsx", "xls"]);
export const TIER2_5_VIDEO    = new Set(["mp4", "webm", "mov"]);
export const TIER2_5_AUDIO    = new Set(["mp3", "aac", "wav", "ogg"]);
export const TIER_HTML_EXTENSIONS = new Set(["html"]);
export const TIER3_EXTENSIONS = new Set([
  "indd", "idml", "ai", "psd", "eps",
  "afdesign", "afpub",
  "zip",
  "txt", "csv", "json",
  // CMS-248. Download-only on purpose: an SVG can carry script, so it is never
  // rendered inline by the document viewer, and every response serving one is
  // sandboxed (app.ts).
  "svg",
]);

export const ALLOWED_EXTENSIONS = new Set<string>([
  ...TIER1_EXTENSIONS,
  ...TIER2_EXTENSIONS,
  ...TIER2_5_VIDEO,
  ...TIER2_5_AUDIO,
  ...TIER3_EXTENSIONS,
  ...TIER_HTML_EXTENSIONS,
]);

export const EXTENSION_TO_MIME: Record<string, string> = {
  // Tier 1
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  // Tier 2
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt:  "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc:  "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls:  "application/vnd.ms-excel",
  // Tier 2.5 video
  mp4:  "video/mp4",
  webm: "video/webm",
  mov:  "video/quicktime",
  // Tier 2.5 audio
  mp3:  "audio/mpeg",
  aac:  "audio/aac",
  wav:  "audio/wav",
  ogg:  "audio/ogg",
  html: "text/html",
  // Tier 3
  indd: "application/x-indesign",
  idml: "application/vnd.adobe.indesign-idml-package",
  ai:   "application/postscript",
  psd:  "image/vnd.adobe.photoshop",
  eps:  "application/postscript",
  afdesign: "application/octet-stream",
  afpub:    "application/octet-stream",
  zip:  "application/zip",
  txt:  "text/plain",
  csv:  "text/csv",
  json: "application/json",
  svg:  "image/svg+xml",
};

export type AssetTier =
  | "tier1"
  | "tier2"
  | "tier2_5_video"
  | "tier2_5_audio"
  | "tier_html"
  | "tier3";

  export function tierForExt(ext: string): AssetTier | null {
    if (TIER1_EXTENSIONS.has(ext)) return "tier1";
    if (TIER2_EXTENSIONS.has(ext)) return "tier2";
    if (TIER2_5_VIDEO.has(ext)) return "tier2_5_video";
    if (TIER2_5_AUDIO.has(ext)) return "tier2_5_audio";
    if (TIER_HTML_EXTENSIONS.has(ext)) return "tier_html";
    if (TIER3_EXTENSIONS.has(ext)) return "tier3";
    return null;
  }
/**
 * Absolute fallback ceiling, used only when no tenant_settings row exists yet.
 * The real limit is per-tenant (`tenant_settings.max_upload_mb`) — see
 * getMaxUploadMb below. Kept exported because non-asset upload paths still
 * reference it.
 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Default per-tenant upload limit, in whole megabytes (CMS-250; migration 114). */
export const DEFAULT_MAX_UPLOAD_MB = 500;

/**
 * Above this the admin UI asks for confirmation before saving. Not enforced
 * server-side — a tenant admin may deliberately go higher.
 */
export const CONFIRM_ABOVE_MB = 50;

/**
 * Input-sanity bound, not a policy ceiling: a mistyped value must not let one
 * request fill the temp disk. Mirrors the CHECK constraint in migration 010.
 */
export const SANITY_MAX_MB = 2048;

/**
 * Per-tenant upload limit in whole megabytes. Falls back to the default when
 * the settings row is missing (fresh tenant) so uploads never fail closed on a
 * bootstrap gap.
 */
export async function getMaxUploadMb(tdb: {
  get: <T>(sql: string, params?: unknown[]) => Promise<T | undefined>;
}): Promise<number> {
  const row = await tdb.get<{ max_upload_mb: number }>(
    "SELECT max_upload_mb FROM tenant_settings",
  );
  const mb = Number(row?.max_upload_mb);
  if (!Number.isFinite(mb) || mb < 1) return DEFAULT_MAX_UPLOAD_MB;
  return Math.min(Math.floor(mb), SANITY_MAX_MB);
}

export function extFromName(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

export function isExtensionAllowed(ext: string): boolean {
  return ALLOWED_EXTENSIONS.has(ext);
}

/**
 * Map between an extension as declared by the client and what `file-type`
 * may report via magic-byte sniff. `file-type` doesn't recognise plain-text
 * formats (txt/csv/json) or proprietary binaries (indd/afdesign/afpub) — for
 * those we accept based on extension alone (Tier 3 is download-only, no
 * conversion, no rendering — so a wrong extension can at worst trip the
 * download).
 *
 * For formats where `file-type` IS reliable, byte-sniff must match.
 */
export function expectedDetectedExts(declaredExt: string): Set<string> | null {
  // Tier 1 raster + pdf — file-type reliable.
  if (declaredExt === "pdf")  return new Set(["pdf"]);
  if (declaredExt === "png")  return new Set(["png"]);
  if (declaredExt === "jpg" || declaredExt === "jpeg") return new Set(["jpg"]);
  if (declaredExt === "gif")  return new Set(["gif"]);
  if (declaredExt === "webp") return new Set(["webp"]);
  // Tier 2 — Office. All ZIP-based new formats sniff as ZIP; old binary
  // formats sniff as their own type. file-type ≥18 emits 'pptx'/'docx'/etc.
  // *if* it can peek inside the OOXML container, else 'zip'. Accept both.
  if (declaredExt === "pptx") return new Set(["pptx", "zip"]);
  if (declaredExt === "docx") return new Set(["docx", "zip"]);
  if (declaredExt === "xlsx") return new Set(["xlsx", "zip"]);
  if (declaredExt === "ppt")  return new Set(["cfb"]);  // OLE compound file binary
  if (declaredExt === "doc")  return new Set(["cfb"]);
  if (declaredExt === "xls")  return new Set(["cfb"]);
  // Tier 2.5 video/audio — file-type reliable for these container formats.
  if (declaredExt === "mp4")  return new Set(["mp4", "mov"]); // overlapping containers
  if (declaredExt === "mov")  return new Set(["mov", "mp4"]);
  if (declaredExt === "webm") return new Set(["webm"]);
  if (declaredExt === "mp3")  return new Set(["mp3"]);
  if (declaredExt === "aac")  return new Set(["aac", "m4a"]);
  if (declaredExt === "wav")  return new Set(["wav"]);
  if (declaredExt === "ogg")  return new Set(["ogg", "oga"]);
  // Tier 3 — binary Adobe formats. file-type has signatures for ai/psd/eps;
  // indd/idml/afdesign/afpub are not always recognised. Accept by extension.
  if (declaredExt === "psd")  return new Set(["psd"]);
  if (declaredExt === "ai")   return new Set(["ai", "pdf"]); // .ai is a PDF subset
  if (declaredExt === "eps")  return new Set(["eps", "ps"]);
  if (declaredExt === "zip")  return new Set(["zip"]);
  // SVG is text, which file-type does not detect; uploadedFile.detectFileExt
  // recognises the markup itself (CMS-248), so a .svg that is not an SVG fails.
  if (declaredExt === "svg")  return new Set(["svg"]);
  // No reliable magic-byte signature; trust the extension (Tier 3 only).
  if (declaredExt === "indd")    return null;
  if (declaredExt === "idml")    return null; // it's a ZIP underneath but spec'd Tier 3
  if (declaredExt === "afdesign") return null;
  if (declaredExt === "afpub")    return null;
  if (declaredExt === "txt")  return null;
  if (declaredExt === "csv")  return null;
  if (declaredExt === "json") return null;
  if (declaredExt === "html") return null;
  if (declaredExt === "html") return null;
  return new Set(); // unreachable for whitelisted exts, defensive
}

/**
 * Build the on-disk path for an asset.
 *
 * Path traversal is impossible: tenantId/docId/assetId are all integers and
 * `ext` is whitelisted. The original file_name from the client is never used
 * on disk (it is stored in the DB row for display only).
 *
 * Variants:
 *   original   -> "<id>.<ext>"
 *   watermarked-> "<id>_watermarked.<ext>"           (Tier 1)
 *   converted  -> "<id>_converted.pdf"               (Tier 2 -> PDF)
 *   converted_watermarked -> "<id>_converted_watermarked.pdf" (Tier 2 watermarked)
 */
export type AssetVariant = "original" | "watermarked" | "converted" | "converted_watermarked";

function variantFilename(assetId: number, ext: string, variant: AssetVariant): string {
  switch (variant) {
    case "original":             return `${assetId}.${ext}`;
    case "watermarked":          return `${assetId}_watermarked.${ext}`;
    case "converted":            return `${assetId}_converted.pdf`;
    case "converted_watermarked":return `${assetId}_converted_watermarked.pdf`;
  }
}

export function assetDiskPath(
  tenantId: number,
  documentId: number,
  assetId: number,
  ext: string,
  variant: AssetVariant = "original",
): string {
  if (!Number.isInteger(tenantId) || !Number.isInteger(documentId) || !Number.isInteger(assetId)) {
    throw new Error("assetDiskPath: ids must be integers");
  }
  if ((variant === "original" || variant === "watermarked") && !isExtensionAllowed(ext)) {
    throw new Error(`assetDiskPath: extension "${ext}" not allowed`);
  }
  return path.join(UPLOADS_ROOT, String(tenantId), String(documentId), variantFilename(assetId, ext, variant));
}

export function relativeAssetPath(
  tenantId: number,
  documentId: number,
  assetId: number,
  ext: string,
  variant: AssetVariant = "original",
): string {
  return `${tenantId}/${documentId}/${variantFilename(assetId, ext, variant)}`;
}

export function ensureDirFor(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export function writeAssetFile(filePath: string, buffer: Buffer): void {
  ensureDirFor(filePath);
  fs.writeFileSync(filePath, buffer);
}

export function readAssetFile(filePath: string): Buffer {
  return fs.readFileSync(filePath);
}

export function deleteAssetFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

export function humanizeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}
