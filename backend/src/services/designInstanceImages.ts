// Images a designer/marketer inserts directly into a Design Editor canvas.
// Deliberately local-disk only (no S3 driver integration) and capped at a
// fixed 5MB — this is a lightweight add-on for in-canvas creative images,
// not the tenant-configurable, S3-capable "source creative" pipeline the
// `assets` table and services/assetStorage.ts serve (one file per document,
// fingerprinted, versioned, MLR-tracked). If S3 support for these images is
// needed later, route it through services/storageConfig.ts's StorageDriver.
import path from "node:path";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { UPLOADS_ROOT, writeAssetFile, readAssetFile, extFromName } from "./assetStorage.js";

export const ALLOWED_IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};
export const MAX_DESIGN_IMAGE_BYTES = 5 * 1024 * 1024;

export interface DesignInstanceImageRow {
  id: number;
  tenant_id: number;
  document_id: number;
  uploaded_by: number;
  file_name: string;
  mime_type: string;
  file_size: number;
  created_at: string;
}

function diskPath(tenantId: number, documentId: number, imageId: number, ext: string): string {
  return path.join(UPLOADS_ROOT, String(tenantId), String(documentId), "design-images", `${imageId}.${ext}`);
}

export async function uploadDesignInstanceImage(
  tdb: TenantDb,
  args: { tenantId: number; documentId: number; uploadedBy: number; originalName: string; buffer: Buffer },
): Promise<DesignInstanceImageRow> {
  const ext = extFromName(args.originalName);
  const mimeType = ALLOWED_IMAGE_MIME_TYPES[ext];
  if (!mimeType) {
    throw new Error(`unsupported image type ".${ext}" — allowed: ${Object.keys(ALLOWED_IMAGE_MIME_TYPES).sort().join(", ")}`);
  }
  const row = await tdb.get<DesignInstanceImageRow>(
    `INSERT INTO design_instance_images (document_id, uploaded_by, file_name, mime_type, file_size)
     VALUES (?, ?, ?, ?, ?) RETURNING *`,
    [args.documentId, args.uploadedBy, args.originalName, mimeType, args.buffer.byteLength],
  );
  writeAssetFile(diskPath(args.tenantId, args.documentId, row!.id, ext), args.buffer);
  return row!;
}

export async function getDesignInstanceImage(tdb: TenantDb, imageId: number): Promise<DesignInstanceImageRow | undefined> {
  return tdb.get<DesignInstanceImageRow>("SELECT * FROM design_instance_images WHERE id = ?", [imageId]);
}

export function readDesignInstanceImageFile(tenantId: number, row: DesignInstanceImageRow): Buffer {
  const ext = extFromName(row.file_name) || "bin";
  return readAssetFile(diskPath(tenantId, row.document_id, row.id, ext));
}
