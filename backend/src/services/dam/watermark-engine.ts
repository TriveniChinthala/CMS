import sharp from "sharp";

/**
 * DRAFT watermark for UNAPPROVED assets.
 *
 * Deliberately separate from services/watermark.ts + assetWatermarkRunner.ts,
 * which stamp the "APPROVED FOR DISTRIBUTION" mark with an approval code onto
 * an asset at approval time and lock it. That mechanism is untouched: this one
 * only ever produces the transient draft rendition served in place of the clean
 * bytes while an asset is not yet approved.
 */
const DRAFT_TEXT = "DRAFT — NOT FOR DISTRIBUTION";

export function buildDraftWatermarkSvg(width: number, height: number): string {
  // Scale the type to the image so the mark stays legible on a thumbnail and
  // doesn't become a wall of text on a poster.
  const fontSize = Math.max(14, Math.round(Math.min(width, height) / 14));
  const tileW = Math.round(fontSize * 22);
  const tileH = Math.round(fontSize * 6);
  return `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <pattern id="wm" x="0" y="0" width="${tileW}" height="${tileH}"
      patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
      <text x="0" y="${Math.round(tileH / 2)}" font-family="Helvetica, Arial, sans-serif"
        font-size="${fontSize}" fill="rgba(255,0,0,0.30)" font-weight="bold">${DRAFT_TEXT}</text>
    </pattern>
  </defs>
  <rect width="100%" height="100%" fill="url(#wm)"/>
</svg>`;
}

/**
 * Rasterise the pattern to EXACTLY width x height. Handing sharp the raw SVG
 * instead lets its renderer round the viewport up by a pixel, and composite
 * then rejects the overlay ("must have same dimensions or smaller").
 */
export async function renderDraftOverlay(width: number, height: number): Promise<Buffer> {
  return sharp(Buffer.from(buildDraftWatermarkSvg(width, height)))
    .resize(width, height, { fit: "fill" })
    .png()
    .toBuffer();
}

/** Composite the repeating draft mark over an image buffer. */
export async function applyDraftWatermark(input: Buffer): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const overlay = await renderDraftOverlay(meta.width ?? 1200, meta.height ?? 800);
  return sharp(input).composite([{ input: overlay }]).toBuffer();
}

export async function writeDraftWatermarked(srcPath: string, dstPath: string): Promise<void> {
  const meta = await sharp(srcPath).metadata();
  const overlay = await renderDraftOverlay(meta.width ?? 1200, meta.height ?? 800);
  await sharp(srcPath).composite([{ input: overlay }]).toFile(dstPath);
}
