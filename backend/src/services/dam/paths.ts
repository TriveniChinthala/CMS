/**
 * Storage-relative paths for DAM artefacts. All are relative to whatever the
 * tenant's StorageDriver roots at (UPLOADS_ROOT on local disk, the bucket
 * prefix on S3), and use their own top-level prefixes so they never collide
 * with the document-scoped `<tenant>/<doc>/<asset>.<ext>` layout of source
 * assets in services/assetStorage.ts.
 */

export function renditionRelativePath(
  tenantId: number,
  assetId: number,
  code: string,
  format: string,
): string {
  return `renditions/${tenantId}/${assetId}/${assetId}_${code}.${format}`;
}

/** Standalone library asset (assets.document_id IS NULL) — no owning document
 *  directory to live under. */
export function libraryAssetRelativePath(
  tenantId: number,
  assetId: number,
  ext: string,
): string {
  return `library/${tenantId}/${assetId}.${ext}`;
}

export function rightsDocumentRelativePath(
  tenantId: number,
  assetId: number,
  kind: "model_release" | "patient_consent",
  ext: string,
): string {
  return `rights/${tenantId}/${assetId}_${kind}.${ext}`;
}

export function captionRelativePath(
  tenantId: number,
  assetId: number,
  languageCode: string,
  format: string,
): string {
  const safeLang = languageCode.replace(/[^A-Za-z0-9_-]/g, "");
  return `captions/${tenantId}/${assetId}_${safeLang}.${format}`;
}

export function exportRelativePath(tenantId: number, fileName: string): string {
  const safe = fileName.replace(/[^A-Za-z0-9._-]/g, "_");
  return `dam-exports/${tenantId}/${safe}`;
}
