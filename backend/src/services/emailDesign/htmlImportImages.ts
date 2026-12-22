/**
 * Pasted HTML: outside pictures are copied into the asset library as DRAFT assets, so they are scanned,
 * processed and approved like any upload before an email may show them (see htmlImport.ts).
 */
import type { Db } from "../../db/pg/index.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { assertCapturableUrl } from "../webCapture/egress.js";
import { getStorageDriver } from "../storageConfig.js";
import { libraryAssetRelativePath } from "../dam/paths.js";
import { recordUploadForScan } from "../malwareScan.js";
import { runBackgroundAssetProcessing } from "../dam/processing.js";
import { writeAudit } from "../audit.js";
import type { OutsideImage } from "./htmlImport.js";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function sniffImage(buf: Buffer): { ext: string; mime: string } | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", mime: "image/png" };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" };
  if (buf.length > 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) return { ext: "gif", mime: "image/gif" };
  if (buf.length > 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return { ext: "webp", mime: "image/webp" };
  return null;
}

async function fetchImage(url: string): Promise<Buffer> {
  if (url.startsWith("data:")) {
    const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(url);
    if (!m) throw new Error("an embedded picture that is not base64");
    const buf = Buffer.from(m[1].replace(/\s+/g, ""), "base64");
    if (buf.length > MAX_IMAGE_BYTES) throw new Error("larger than 5 MB");
    return buf;
  }
  // The same guard as page capture: http(s), ports 80/443, public addresses only (no internal network).
  const safe = await assertCapturableUrl(url);
  const res = await fetch(safe, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw new Error("larger than 5 MB");
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no content");
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_IMAGE_BYTES) { await reader.cancel(); throw new Error("larger than 5 MB"); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Copy outside pictures into the asset library as DRAFT assets (scanned, processed and approved like any
 * upload; the email can use one only once it is approved and published for email). Never throws for one
 * picture: each result says what happened.
 */
export async function importOutsideImages(
  db: Db,
  tenantId: number,
  userId: number,
  images: OutsideImage[],
  label: string,
): Promise<Array<{ marker: string; url: string; assetId: number | null; error: string | null }>> {
  const results: Array<{ marker: string; url: string; assetId: number | null; error: string | null }> = [];
  const seen = new Map<string, number>();
  for (const img of images.slice(0, 40)) {
    const shown = img.url.startsWith("data:") ? "an embedded picture" : img.url.slice(0, 200);
    try {
      const again = seen.get(img.url);
      if (again) { results.push({ marker: img.marker, url: shown, assetId: again, error: null }); continue; }
      const buf = await fetchImage(img.url);
      const kind = sniffImage(buf);
      if (!kind) throw new Error("not a PNG, JPEG, GIF or WebP picture (SVG is not taken)");
      const driver = await getStorageDriver(tenantId, getTenantDb(db, tenantId));
      const name = (() => {
        if (img.url.startsWith("data:")) return `imported-${img.marker}.${kind.ext}`;
        const last = new URL(img.url).pathname.split("/").pop() || `imported-${img.marker}`;
        return /\.[a-z0-9]{2,5}$/i.test(last) ? last.slice(0, 120) : `${last.slice(0, 110)}.${kind.ext}`;
      })();
      const ins = await db.run(
        `INSERT INTO assets
           (tenant_id, document_id, file_name, mime_type, file_path, file_size, asset_version,
            uploaded_by, conversion_status, storage_provider, asset_status, description, alt_text)
         VALUES (?, NULL, ?, ?, '', ?, 1, ?, 'not_applicable', ?, 'draft', ?, NULL)`,
        [tenantId, name, kind.mime, buf.length, userId, driver.provider, `Imported from pasted email HTML (${label})`],
      );
      const assetId = Number(ins.lastInsertRowid);
      const relPath = libraryAssetRelativePath(tenantId, assetId, kind.ext);
      await db.run("UPDATE assets SET root_asset_id = ?, file_path = ? WHERE id = ? AND tenant_id = ?", [assetId, relPath, assetId, tenantId]);
      try {
        await driver.write(relPath, buf);
      } catch (err) {
        await db.run("DELETE FROM assets WHERE id = ? AND tenant_id = ?", [assetId, tenantId]);
        throw err;
      }
      await recordUploadForScan(db, tenantId, assetId, driver);
      runBackgroundAssetProcessing(tenantId, assetId);
      void writeAudit(db, {
        actorId: userId, actorType: "user", action: "dam.asset.upload", module: "dam",
        targetType: "asset", targetId: assetId, entityType: "asset", entityId: String(assetId), entityLabel: name,
        tenantId, after: { file_name: name, mime_type: kind.mime, file_size: buf.length, importedFrom: shown }, source: "api",
      });
      seen.set(img.url, assetId);
      results.push({ marker: img.marker, url: shown, assetId, error: null });
    } catch (err) {
      results.push({ marker: img.marker, url: shown, assetId: null, error: err instanceof Error ? err.message : "could not be copied" });
    }
  }
  return results;
}
