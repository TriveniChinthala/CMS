import type { TenantDb } from "../db/pg/tenantDb.js";

// CMS-250: "warn if a file with the same name already exists for this brand",
// before a batch upload starts. Exact, case-insensitive file-name match against
// files on documents of that brand. Advisory only — it never blocks an upload.

export const MAX_FILENAME_CHECK = 100;

export interface ClashDocument { id: number; document_number: string; title: string }
export interface FilenameClash { file_name: string; documents: ClashDocument[] }

/**
 * Which of `fileNames` already exist on a document of `brandId`. Only documents
 * `canReadDocument` allows are reported, so the warning cannot reveal a document
 * the caller could not open (another brand team's or division's).
 */
export async function findFilenameClashes(
  tdb: TenantDb,
  brandId: number,
  fileNames: string[],
  canReadDocument: (documentId: number) => Promise<ClashDocument | null>,
): Promise<FilenameClash[]> {
  const names = [...new Set(fileNames.filter((n) => n.trim() !== ""))];
  if (names.length === 0) return [];
  const rows = await tdb.all<{ lname: string; document_id: number }>(
    `SELECT DISTINCT lower(a.file_name) AS lname, a.document_id
       FROM assets a JOIN documents d ON d.id = a.document_id
      WHERE d.brand_id = ? AND lower(a.file_name) = ANY(?)`,
    [brandId, names.map((n) => n.toLowerCase())],
  );
  const readable = new Map<number, ClashDocument | null>();
  for (const id of new Set(rows.map((r) => r.document_id))) readable.set(id, await canReadDocument(id));

  return names
    .map((fileName) => ({
      file_name: fileName,
      documents: rows
        .filter((r) => r.lname === fileName.toLowerCase())
        .map((r) => readable.get(r.document_id))
        .filter((d): d is ClashDocument => Boolean(d)),
    }))
    .filter((m) => m.documents.length > 0);
}
