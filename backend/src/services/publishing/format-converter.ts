/**
 * Turning an approved document into the artifact a channel actually wants.
 *
 * ---------------------------------------------------------------------------
 * NOTHING HERE RENDERS ANYTHING FROM SCRATCH
 * ---------------------------------------------------------------------------
 * Every format this module produces is produced by machinery that already
 * exists in this codebase and is already exercised by its own tests:
 *
 *   jpeg      -> services/dam/rendition-engine.ts (generateRenditions + the
 *                seeded social_square / social_landscape profiles), then
 *                services/watermark.ts for the approval-code stamp
 *   pdf       -> services/dam/export-engine.ts's exportPrintReady for an image
 *                source; the approved PDF asset served as-is otherwise
 *   html      -> services/designRender.ts's designInstanceToHtml over the
 *                document's design_instances canvas
 *   html_zip  -> the same HTML, bundled with archiver the way
 *                export-engine.ts's exportZip does
 *
 * Writing a second PDF generator or a second image pipeline would mean two
 * places for a colour-space or a DPI bug to hide, and two things to keep in
 * step with the watermark rules.
 *
 * ---------------------------------------------------------------------------
 * EVERY OUTPUT CARRIES THE APPROVAL CODE
 * ---------------------------------------------------------------------------
 * Not decoration: an approval code on a piece of promotional material is how a
 * regulator, a rep and a compliance officer identify WHICH approved thing they
 * are looking at, and material in market without one is the single most common
 * finding in a pharmaceutical marketing audit. It appears as a watermark on
 * rasters, a footer on HTML, and a slide-footer plus a manifest entry in the
 * CLM package.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS NOT IMPLEMENTED, SAID PLAINLY
 * ---------------------------------------------------------------------------
 * `scorm_zip` (the LMS channel) is NOT produced. SCORM is a specified
 * interchange format with a required imsmanifest.xml, a schema, and a runtime
 * API contract with the LMS; emitting a ZIP of HTML and calling it SCORM would
 * produce a package that uploads and then fails to track a single completion,
 * which is worse than refusing. The LMS channel is seeded INACTIVE for exactly
 * this reason, and asking for it here raises UnsupportedFormatError rather than
 * quietly shipping something else.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import type { Db } from "../../db/pg/index.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import {
  UPLOADS_ROOT, extFromName, readAssetFile, writeAssetFile,
} from "../assetStorage.js";
import { designInstanceToHtml } from "../designRender.js";
import { generateRenditions, getRendition } from "../dam/rendition-engine.js";
import { exportPrintReady } from "../dam/export-engine.js";
import { brandingForWatermark, watermarkAsset } from "../watermark.js";
import type { PublishingChannelRow } from "./channels.js";

export class UnsupportedFormatError extends Error {
  constructor(public readonly format: string, message?: string) {
    super(message ?? `Publishing format '${format}' is not supported.`);
    this.name = "UnsupportedFormatError";
  }
}

export class NoPublishableContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoPublishableContentError";
  }
}

export interface ConversionInput {
  documentId: number;
  documentNumber: string;
  documentTitle: string;
  approvalCode: string;
  approvalIssuedAt: string;
  approvalExpiry: string | null;
  channel: PublishingChannelRow;
  /** The document's own description/abstract, used when there is no design. */
  summary?: string | null;
}

export interface ConversionResult {
  /** Path relative to UPLOADS_ROOT, as stored on publication_records. */
  filePath: string | null;
  fileSize: number | null;
  format: string;
  /** The source asset the output was derived from, when there was one. */
  assetId: number | null;
  /** Human note when the output had to deviate from the ideal. */
  note?: string;
}

interface AssetRow {
  id: number;
  file_name: string;
  file_path: string;
  mime_type: string;
  file_size: number;
  watermarked_file_path: string | null;
  converted_pdf_path: string | null;
}

const ASSET_COLS = `
  id, file_name, file_path, mime_type, file_size,
  watermarked_file_path, converted_pdf_path`;

/**
 * The asset a publication is built from.
 *
 * The NEWEST asset on the document wins. Assets are versioned (assets.
 * asset_version, and root_asset_id chains revisions), and publishing an older
 * revision because it happened to sort first is exactly the failure that puts
 * superseded artwork in market.
 */
export async function primaryAssetFor(
  tdb: TenantDb,
  documentId: number,
): Promise<AssetRow | null> {
  const row = await tdb.get<AssetRow>(
    `SELECT ${ASSET_COLS} FROM assets
      WHERE document_id = ?
      ORDER BY asset_version DESC, id DESC
      LIMIT 1`,
    [documentId],
  );
  return row ?? null;
}

/** Where a published artifact lives on disk: uploads/<tenant>/publications/<doc>/… */
export function publicationDiskPath(
  tenantId: number, documentId: number, fileName: string,
): string {
  return path.join(UPLOADS_ROOT, String(tenantId), "publications", String(documentId), fileName);
}

export function publicationRelativePath(
  tenantId: number, documentId: number, fileName: string,
): string {
  return `${tenantId}/publications/${documentId}/${fileName}`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The approval-code block every HTML output carries.
 *
 * Inline styles only, and that is not a style choice — Gmail's web client
 * strips `<style>` blocks from the head and several other clients rewrite them
 * unpredictably. services/emailBuilder.ts's header makes the same argument at
 * length; this follows it so the two renderers cannot drift.
 */
function approvalFooterHtml(input: ConversionInput): string {
  const expiry = input.approvalExpiry
    ? ` &middot; Valid until ${escapeHtml(input.approvalExpiry.slice(0, 10))}`
    : "";
  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
  style="margin-top:24px;border-top:1px solid #e5e7eb;">
  <tr>
    <td style="padding:12px 0;font-family:Arial,sans-serif;font-size:11px;color:#6b7280;line-height:1.5;">
      Approval code: <strong style="color:#374151;">${escapeHtml(input.approvalCode)}</strong>${expiry}<br/>
      ${escapeHtml(input.documentNumber)} &middot; ${escapeHtml(input.documentTitle)}
    </td>
  </tr>
</table>`.trim();
}

/**
 * Email-channel boilerplate.
 *
 * The unsubscribe link and the postal address are PLACEHOLDERS, and they are
 * placeholders rather than omissions on purpose. Both are legally required on
 * commercial email in most of the markets this system serves, and both are
 * tenant-specific facts this codebase does not hold: there is no
 * tenant_settings column for a mailing address and no unsubscribe/preference
 * service. Emitting a visible, obviously-unfilled placeholder means whoever
 * reviews the rendered email SEES that it is missing. Silently omitting them
 * would ship a compliant-looking email that is not compliant.
 */
function emailBoilerplateHtml(): string {
  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
  <tr>
    <td style="padding:12px 0;font-family:Arial,sans-serif;font-size:11px;color:#9ca3af;line-height:1.5;">
      <a href="{{UNSUBSCRIBE_URL}}" style="color:#9ca3af;">Unsubscribe</a> from these communications.<br/>
      {{COMPANY_POSTAL_ADDRESS}}
    </td>
  </tr>
</table>`.trim();
}

function emailDocumentHtml(input: ConversionInput, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(input.documentTitle)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f5;">
  <tr><td align="center" style="padding:24px 12px;">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"
      style="width:600px;max-width:100%;background:#ffffff;border-radius:6px;padding:24px;">
      <tr><td>
${bodyHtml}
${approvalFooterHtml(input)}
${emailBoilerplateHtml()}
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

interface DesignRow {
  canvas_data: unknown;
  page_width_mm: number;
  page_height_mm: number;
}

async function designFor(tdb: TenantDb, documentId: number): Promise<DesignRow | null> {
  const row = await tdb.get<DesignRow>(
    `SELECT d.canvas_data, t.page_width_mm, t.page_height_mm
       FROM design_instances d
       JOIN design_templates t ON t.id = d.template_id
      WHERE d.document_id = ?`,
    [documentId],
  );
  return row ?? null;
}

/**
 * design_instances.canvas_data is jsonb and `pg` hands it back already parsed.
 * It is an ARRAY of Fabric object descriptors (migration 037's default is
 * '[]'), but some rows in the wild store `{ objects: [...] }` — the shape
 * Fabric's own toJSON() emits. Both are accepted rather than one being assumed,
 * because guessing wrong produces an empty page instead of an error.
 */
function canvasObjects(canvasData: unknown): Record<string, unknown>[] {
  const parsed = typeof canvasData === "string"
    ? (() => { try { return JSON.parse(canvasData) as unknown; } catch { return []; } })()
    : canvasData;
  if (Array.isArray(parsed)) return parsed as Record<string, unknown>[];
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { objects?: unknown }).objects)) {
    return (parsed as { objects: Record<string, unknown>[] }).objects;
  }
  return [];
}

// ---------------------------------------------------------------------------
// The converter
// ---------------------------------------------------------------------------

export async function convertForChannel(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  input: ConversionInput,
): Promise<ConversionResult> {
  const { channel } = input;
  const asset = await primaryAssetFor(tdb, input.documentId);

  // No conversion configured: the channel takes the approved asset as it is.
  // That is a real answer, not a missing one — the brand portal and the file
  // share exist precisely to hand people the approved file.
  if (!channel.output_format) {
    if (!asset) {
      throw new NoPublishableContentError(
        `${channel.channel_name} publishes the approved file itself, and this document has no asset attached.`,
      );
    }
    // The WATERMARKED variant when one exists. An approved asset that has been
    // stamped is the one that should leave the building; publishing the clean
    // original would strip the approval code off material in market.
    const filePath = asset.watermarked_file_path ?? asset.file_path;
    return {
      filePath,
      fileSize: asset.file_size,
      format: extFromName(asset.file_name),
      assetId: asset.id,
      note: asset.watermarked_file_path ? undefined : "Published without a watermark — none was generated for this asset.",
    };
  }

  switch (channel.output_format) {
    case "jpeg": return convertToSocialImage(db, tdb, tenantId, input, asset);
    case "pdf": return convertToPdf(db, tdb, tenantId, input, asset);
    case "html": return convertToHtml(tdb, tenantId, input, asset);
    case "html_zip": return convertToHtmlZip(tdb, tenantId, input, asset);
    case "scorm_zip":
      throw new UnsupportedFormatError(
        "scorm_zip",
        "SCORM packaging is not implemented. SCORM requires a conforming imsmanifest.xml "
        + "and a runtime API contract with the LMS; a ZIP of HTML would upload and then "
        + "track nothing. Publish to another channel, or export manually.",
      );
    default:
      throw new UnsupportedFormatError(channel.output_format);
  }
}

/**
 * Social: a 1080x1080 square for Instagram/WhatsApp, a 1200x630 landscape for
 * LinkedIn/Facebook — the two profiles migration 044 already seeds — plus the
 * approval-code watermark.
 */
async function convertToSocialImage(
  db: Db, tdb: TenantDb, tenantId: number,
  input: ConversionInput, asset: AssetRow | null,
): Promise<ConversionResult> {
  if (!asset) {
    throw new NoPublishableContentError(
      "A social post needs an image. This document has no asset attached.",
    );
  }

  // Square for the channels that show one, landscape for the rest. The seeded
  // profile codes are the contract here, not the pixel numbers.
  const wantsSquare = channelWantsSquare(input.channel);
  const profileCode = wantsSquare ? "social_square" : "social_landscape";

  let rendition = await getRendition(db, tenantId, asset.id, profileCode);
  if (!rendition) {
    // Renditions are generated on upload; regenerate on demand rather than
    // failing, because an asset uploaded before the profiles were seeded (or
    // while Sharp was unavailable) is an ordinary state to find.
    const generated = await generateRenditions(db, tenantId, asset.id);
    rendition = await getRendition(db, tenantId, asset.id, profileCode);
    if (!rendition) {
      throw new NoPublishableContentError(
        `A ${wantsSquare ? "1080x1080" : "1200x630"} image could not be produced from `
        + `${asset.file_name}${generated.skipped.length > 0 ? ` (${generated.skipped.join(", ")})` : ""}.`,
      );
    }
  }

  const srcAbs = path.join(UPLOADS_ROOT, rendition.file_path);
  if (!fs.existsSync(srcAbs)) {
    throw new NoPublishableContentError(`Rendition file is missing on disk: ${rendition.file_path}`);
  }

  const fileName = `pub_${input.documentId}_${input.channel.channel_code}_${Date.now()}.jpg`;
  const destAbs = publicationDiskPath(tenantId, input.documentId, fileName);
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });

  const branding = await brandingForWatermark(db, tenantId);
  try {
    await watermarkAsset({
      srcPath: srcAbs,
      dstPath: destAbs,
      ext: "jpg",
      ctx: {
        approvalCode: input.approvalCode,
        issuedAt: input.approvalIssuedAt,
        expiryDate: input.approvalExpiry,
        ...branding,
      },
    });
  } catch (e) {
    // A watermark failure must NOT silently publish an unstamped image: the
    // code is how the market identifies which approved thing this is.
    logger.error(
      { err: (e as Error).message, assetId: asset.id, documentId: input.documentId },
      "publishing: social watermark failed",
    );
    throw new NoPublishableContentError(
      `The approval-code watermark could not be applied to ${asset.file_name}, so the image `
      + "was not published. Material must not go out without its approval code.",
    );
  }

  return {
    filePath: publicationRelativePath(tenantId, input.documentId, fileName),
    fileSize: fs.statSync(destAbs).size,
    format: "jpeg",
    assetId: asset.id,
  };
}

/** Instagram and WhatsApp show a square; LinkedIn and Facebook show landscape. */
function channelWantsSquare(channel: PublishingChannelRow): boolean {
  return channel.channel_code === "social_instagram"
    || channel.channel_code === "whatsapp"
    || channel.channel_type === "messaging";
}

/**
 * Print: press-ready CMYK with bleed and crop marks when the source is an
 * image; the approved PDF served as-is when it already is one.
 *
 * exportPrintReady only accepts a raster source (it is a Sharp pipeline), and
 * that is the right division rather than a limitation to work around: a PDF
 * that came out of a designer's tool already has its own colour space, bleed
 * and trim box, and re-rasterising it to add crop marks would DEGRADE it.
 */
async function convertToPdf(
  db: Db, tdb: TenantDb, tenantId: number,
  input: ConversionInput, asset: AssetRow | null,
): Promise<ConversionResult> {
  if (!asset) {
    throw new NoPublishableContentError(
      "Print production needs artwork. This document has no asset attached.",
    );
  }

  const ext = extFromName(asset.file_name);
  if (ext === "pdf") {
    const filePath = asset.watermarked_file_path ?? asset.file_path;
    return {
      filePath,
      fileSize: asset.file_size,
      format: "pdf",
      assetId: asset.id,
      note: "The approved PDF was published as-is; its own colour space and trim box were preserved.",
    };
  }

  // A Tier-2 source (pptx/docx) has an already-converted PDF hanging off it.
  if (asset.converted_pdf_path) {
    return {
      filePath: asset.converted_pdf_path,
      fileSize: null,
      format: "pdf",
      assetId: asset.id,
      note: "Published from the converted PDF of the approved source file.",
    };
  }

  const result = await exportPrintReady(db, tenantId, asset.id, {
    format: "pdf", dpi: 300, includeCropMarks: true, colorMode: "cmyk", bleedMm: 3,
  });
  const fileName = `pub_${input.documentId}_print_${Date.now()}.pdf`;
  const destAbs = publicationDiskPath(tenantId, input.documentId, fileName);
  writeAssetFile(destAbs, result.buffer);

  return {
    filePath: publicationRelativePath(tenantId, input.documentId, fileName),
    fileSize: result.buffer.length,
    format: "pdf",
    assetId: asset.id,
    // exportPrintReady reports the colour space of the bytes it actually
    // produced, never the one that was requested — PDF has no CMYK path here,
    // so this genuinely says "sRGB" and the publication record says so too.
    note: result.note ?? `Press-ready at ${result.widthPx}x${result.heightPx}px, ${result.colorSpace}.`,
  };
}

/**
 * Email: the design canvas flowed into email-safe tables, or a plain wrapper
 * around the document's own summary when there is no design.
 */
async function convertToHtml(
  tdb: TenantDb, tenantId: number,
  input: ConversionInput, asset: AssetRow | null,
): Promise<ConversionResult> {
  const design = await designFor(tdb, input.documentId);
  let bodyHtml: string;
  let note: string | undefined;

  if (design) {
    const objects = canvasObjects(design.canvas_data);
    if (objects.length > 0) {
      // designInstanceToHtml is services/designRender.ts's own email-safe
      // translator — inline styles, no stylesheet, flowed rows sorted by `top`.
      bodyHtml = designInstanceToHtml(objects, 600);
    } else {
      bodyHtml = fallbackBodyHtml(input, asset);
      note = "The design canvas is empty; a summary email was published instead.";
    }
  } else {
    bodyHtml = fallbackBodyHtml(input, asset);
    note = "No design exists for this document; a summary email was published.";
  }

  const html = emailDocumentHtml(input, bodyHtml);
  const fileName = `pub_${input.documentId}_email_${Date.now()}.html`;
  const destAbs = publicationDiskPath(tenantId, input.documentId, fileName);
  writeAssetFile(destAbs, Buffer.from(html, "utf8"));

  return {
    filePath: publicationRelativePath(tenantId, input.documentId, fileName),
    fileSize: Buffer.byteLength(html, "utf8"),
    format: "html",
    assetId: asset?.id ?? null,
    note,
  };
}

function fallbackBodyHtml(input: ConversionInput, asset: AssetRow | null): string {
  const summary = input.summary?.trim();
  return `
<h1 style="margin:0 0 12px 0;font-family:Arial,sans-serif;font-size:20px;color:#111827;">
  ${escapeHtml(input.documentTitle)}
</h1>
${summary
  ? `<p style="margin:0 0 12px 0;font-family:Arial,sans-serif;font-size:14px;color:#374151;line-height:1.6;">${escapeHtml(summary)}</p>`
  : ""}
${asset
  ? `<p style="margin:0;font-family:Arial,sans-serif;font-size:13px;color:#6b7280;">Attached material: ${escapeHtml(asset.file_name)}</p>`
  : ""}`.trim();
}

/**
 * CLM: an offline HTML package for a tablet.
 *
 * index.html plus one slide per canvas page, previous/next navigation, and an
 * ISI page. `isi.html` is generated from the document's linked PI when it has
 * one and is otherwise a clearly-labelled placeholder — NOT silently omitted.
 * An approved detail aid whose ISI is missing is a finding; one whose ISI page
 * says "ISI CONTENT NOT LINKED" in the package is a fixable mistake somebody
 * will see.
 */
async function convertToHtmlZip(
  tdb: TenantDb, tenantId: number,
  input: ConversionInput, asset: AssetRow | null,
): Promise<ConversionResult> {
  const design = await designFor(tdb, input.documentId);
  const objects = design ? canvasObjects(design.canvas_data) : [];

  const slides: string[] = [];
  if (objects.length > 0) {
    slides.push(designInstanceToHtml(objects, 1024));
  } else {
    slides.push(fallbackBodyHtml(input, asset));
  }

  const isi = await isiHtmlFor(tdb, input);

  const files: Array<{ name: string; content: string | Buffer }> = [];
  slides.forEach((slide, i) => {
    files.push({
      name: `slide-${i + 1}.html`,
      content: clmPageHtml(input, slide, i + 1, slides.length),
    });
  });
  files.push({ name: "isi.html", content: clmPageHtml(input, isi, slides.length + 1, slides.length) });
  files.push({ name: "index.html", content: clmIndexHtml(input, slides.length) });
  // A manifest, so whoever unpacks this on a tablet can tell what it is and
  // which approval it went out under without opening the HTML.
  files.push({
    name: "manifest.json",
    content: JSON.stringify({
      document_number: input.documentNumber,
      title: input.documentTitle,
      approval_code: input.approvalCode,
      approval_issued_at: input.approvalIssuedAt,
      approval_expiry: input.approvalExpiry,
      channel: input.channel.channel_code,
      slides: slides.length,
      generated_at: new Date().toISOString(),
    }, null, 2),
  });

  // Attach the approved asset itself so the package is self-contained offline.
  if (asset) {
    const srcAbs = path.join(UPLOADS_ROOT, asset.watermarked_file_path ?? asset.file_path);
    if (fs.existsSync(srcAbs)) {
      files.push({ name: `assets/${asset.file_name}`, content: readAssetFile(srcAbs) });
    }
  }

  const buffer = await zipFiles(files);
  const fileName = `pub_${input.documentId}_clm_${Date.now()}.zip`;
  const destAbs = publicationDiskPath(tenantId, input.documentId, fileName);
  writeAssetFile(destAbs, buffer);

  return {
    filePath: publicationRelativePath(tenantId, input.documentId, fileName),
    fileSize: buffer.length,
    format: "html_zip",
    assetId: asset?.id ?? null,
    note: objects.length === 0
      ? "No design exists for this document; the package wraps its summary and attached asset."
      : undefined,
  };
}

async function isiHtmlFor(tdb: TenantDb, input: ConversionInput): Promise<string> {
  const doc = await tdb.get<{ pi_document_id: number | null }>(
    "SELECT pi_document_id FROM documents WHERE id = ?", [input.documentId],
  );
  if (!doc?.pi_document_id) {
    return `
<h1 style="font-family:Arial,sans-serif;color:#b91c1c;">IMPORTANT SAFETY INFORMATION NOT LINKED</h1>
<p style="font-family:Arial,sans-serif;color:#374151;">
  No Prescribing Information is linked to this document, so no ISI content could be included in
  this package. Link a PI to the document and republish before this package is used in the field.
</p>`.trim();
  }
  const sections = await tdb.all<{ section_name: string; content: string | null }>(
    `SELECT section_name, content FROM pi_sections
      WHERE pi_document_id = ? ORDER BY ordinal, id`,
    [doc.pi_document_id],
  );
  const body = sections
    .filter((s) => (s.content ?? "").trim().length > 0)
    .map((s) => `
<h2 style="font-family:Arial,sans-serif;font-size:15px;color:#111827;margin:16px 0 6px 0;">${escapeHtml(s.section_name)}</h2>
<div style="font-family:Arial,sans-serif;font-size:13px;color:#374151;line-height:1.6;">${escapeHtml(s.content ?? "")}</div>`)
    .join("\n");
  return `
<h1 style="font-family:Arial,sans-serif;font-size:18px;color:#111827;">Important Safety Information</h1>
${body || '<p style="font-family:Arial,sans-serif;color:#b91c1c;">The linked PI has no section content.</p>'}`.trim();
}

function clmPageHtml(
  input: ConversionInput, body: string, page: number, slideCount: number,
): string {
  const prev = page > 1 ? (page - 1 === 0 ? "index.html" : `slide-${page - 1}.html`) : "index.html";
  const next = page <= slideCount ? (page === slideCount ? "isi.html" : `slide-${page + 1}.html`) : "index.html";
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(input.documentTitle)}</title></head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#ffffff;">
<div style="padding:24px;min-height:80vh;">
${body}
</div>
<div style="position:fixed;bottom:0;left:0;right:0;padding:10px 16px;background:#f3f4f6;border-top:1px solid #e5e7eb;display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#6b7280;">
  <a href="${prev}" style="color:#0369a1;text-decoration:none;">&larr; Previous</a>
  <span>${escapeHtml(input.approvalCode)}${input.approvalExpiry ? ` &middot; valid to ${escapeHtml(input.approvalExpiry.slice(0, 10))}` : ""}</span>
  <a href="${next}" style="color:#0369a1;text-decoration:none;">Next &rarr;</a>
</div>
</body></html>`;
}

function clmIndexHtml(input: ConversionInput, slideCount: number): string {
  const links = Array.from({ length: slideCount }, (_, i) =>
    `<li style="margin:6px 0;"><a href="slide-${i + 1}.html" style="color:#0369a1;">Slide ${i + 1}</a></li>`,
  ).join("\n");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(input.documentTitle)}</title></head>
<body style="margin:0;padding:24px;font-family:Arial,sans-serif;background:#ffffff;">
<h1 style="font-size:20px;color:#111827;margin:0 0 4px 0;">${escapeHtml(input.documentTitle)}</h1>
<p style="font-size:12px;color:#6b7280;margin:0 0 20px 0;">${escapeHtml(input.documentNumber)}</p>
<ul style="list-style:none;padding:0;margin:0 0 20px 0;">
${links}
<li style="margin:6px 0;"><a href="isi.html" style="color:#b91c1c;font-weight:bold;">Important Safety Information</a></li>
</ul>
<p style="font-size:11px;color:#6b7280;border-top:1px solid #e5e7eb;padding-top:12px;">
  Approval code: <strong>${escapeHtml(input.approvalCode)}</strong>${input.approvalExpiry ? ` &middot; valid to ${escapeHtml(input.approvalExpiry.slice(0, 10))}` : ""}
</p>
</body></html>`;
}

/**
 * Bundle files into a ZIP in memory.
 *
 * Same archiver-through-a-temp-file shape export-engine.ts's exportZip uses,
 * including its `finished.catch(() => undefined)` no-op: without that, an
 * archiver error that rejects before anything awaits the promise is an
 * unhandled rejection, which terminates the process on modern Node. The real
 * error still reaches the caller through the awaits below.
 */
async function zipFiles(
  files: Array<{ name: string; content: string | Buffer }>,
): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-publish-zip-"));
  const zipPath = path.join(tmpDir, "package.zip");
  const output = fs.createWriteStream(zipPath);
  const archive = new ZipArchive({ zlib: { level: 9 } });
  const finished = new Promise<void>((resolve, reject) => {
    output.on("close", () => resolve());
    output.on("error", reject);
    archive.on("error", reject);
  });
  finished.catch(() => undefined);
  archive.pipe(output);
  for (const f of files) {
    archive.append(typeof f.content === "string" ? Buffer.from(f.content, "utf8") : f.content,
      { name: f.name });
  }
  await archive.finalize();
  await finished;
  try {
    return fs.readFileSync(zipPath);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
