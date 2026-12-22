// ---------------------------------------------------------------------------
// Roadmap #87 — "Write approval code, brand, country into file XMP/PDF
// metadata on approval."
//
// When a stage transition issues an approval code, the approved PDF should
// carry that code, the brand and the target country in its own document
// properties — so that a file which has travelled outside the system (emailed
// to an agency, printed, dropped in a shared drive) can still be identified
// and traced back without the CMS.
//
// This complements the visual watermark rather than duplicating it: a
// watermark survives printing but not text extraction, and metadata survives
// automated processing but not a screenshot. Regulators and internal audit ask
// for both.
//
// ---------------------------------------------------------------------------
// XMP vs the Info dictionary
// ---------------------------------------------------------------------------
// The roadmap says "XMP/PDF metadata". This writes the PDF INFO DICTIONARY
// (Title / Subject / Keywords / Producer), not an XMP packet, because pdf-lib
// — already a dependency, and the library every other PDF path here uses —
// exposes setTitle/setSubject/setKeywords/setProducer and has NO API for
// arbitrary XMP or custom metadata keys. Checked against the installed
// version's own type definitions rather than assumed.
//
// Writing raw XMP would mean hand-assembling an XML packet and splicing it in
// as a metadata stream beneath pdf-lib's abstractions. That is a real thing to
// do if a tenant's downstream tooling requires XMP specifically, but it is not
// what "so the file identifies itself" needs: the Info dictionary is what
// Acrobat's Document Properties, Windows Explorer, macOS Finder, `pdfinfo`,
// `exiftool` and every DAM ingest path read first. The Info dictionary is the
// smaller, more compatible, and fully reversible choice; XMP can be layered on
// later without changing this function's contract.
// ---------------------------------------------------------------------------

import { PDFDocument } from "pdf-lib";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { getDriverForAsset } from "./storageConfig.js";
import { logger } from "../lib/logger.js";

interface AssetRow {
  id: number;
  file_name: string;
  mime_type: string;
  file_path: string;
  is_locked: number;
  watermarked_file_path: string | null;
  converted_pdf_path: string | null;
  conversion_status: string | null;
  storage_provider: string;
}

interface DocContextRow {
  id: number;
  document_number: string;
  title: string;
  target_country: string | null;
  brand_name: string | null;
  country_name: string | null;
}

export interface EmbeddedMetadata {
  approvalCode: string;
  brandName: string | null;
  country: string | null;
  documentNumber: string;
  title: string;
}

export interface EmbedResult {
  written: number;
  skipped: number;
  failed: number;
}

/** The exact keyword prefixes written, exported so tests assert on the contract. */
export const KEYWORD_PREFIX = {
  approvalCode: "approval-code:",
  brand: "brand:",
  country: "country:",
  documentNumber: "document-number:",
} as const;

/**
 * Build the Info-dictionary values for one document.
 *
 * Pure, and exported, because the mapping from document to metadata is the
 * part worth testing directly — the rest of this module is I/O.
 *
 * Absent brand or country are written as the literal "—" rather than omitted,
 * so the set of keywords is the same shape on every approved file. A consumer
 * grepping for `brand:` should find it and learn the brand is unset, rather
 * than being unable to distinguish "no brand" from "an older file that
 * predates this feature".
 */
export function buildPdfMetadata(meta: EmbeddedMetadata): {
  title: string;
  subject: string;
  keywords: string[];
  producer: string;
} {
  const brand = meta.brandName?.trim() || "—";
  const country = meta.country?.trim() || "—";
  return {
    title: `${meta.documentNumber} — ${meta.title}`,
    subject:
      `Approved. Approval code ${meta.approvalCode}. ` +
      `Brand: ${brand}. Country: ${country}.`,
    keywords: [
      `${KEYWORD_PREFIX.approvalCode}${meta.approvalCode}`,
      `${KEYWORD_PREFIX.brand}${brand}`,
      `${KEYWORD_PREFIX.country}${country}`,
      `${KEYWORD_PREFIX.documentNumber}${meta.documentNumber}`,
    ],
    producer: "Sciagen CMS",
  };
}

/**
 * Which file on this asset is the one that gets distributed, if it is a PDF.
 *
 * Mirrors resolveExportFile in services/documentExport.ts, which is the
 * existing answer to the same question, and is the reason this does NOT simply
 * use `file_path`:
 *
 *   * a locked (post-approval) asset is distributed as its WATERMARKED copy;
 *   * an Office file is distributed as its CONVERTED pdf;
 *   * otherwise the original.
 *
 * Returning the watermarked path also settles an ordering hazard. The
 * watermark pass loads the ORIGINAL and re-saves it, so metadata written to
 * file_path before watermarking would not necessarily reach the file anyone
 * receives. Writing to the distributed copy, after watermarking, does.
 *
 * Returns null when this asset has no PDF worth stamping — which is the
 * documented, non-error outcome for images, video and Office sources whose
 * conversion has not finished.
 */
export function resolvePdfPath(asset: AssetRow): string | null {
  if (asset.is_locked === 1 && asset.watermarked_file_path) {
    return asset.watermarked_file_path.toLowerCase().endsWith(".pdf")
      ? asset.watermarked_file_path
      : null;
  }
  if (asset.conversion_status === "completed" && asset.converted_pdf_path) {
    return asset.converted_pdf_path;
  }
  if (asset.mime_type === "application/pdf" || asset.file_path.toLowerCase().endsWith(".pdf")) {
    return asset.file_path;
  }
  return null;
}

/**
 * Embed the approval code, brand and country into every PDF this document
 * distributes.
 *
 * NEVER THROWS. Callers invoke it fire-and-forget after the transition has
 * already committed (routes/documents.ts, matching the `void ...` convention
 * used for audit and activity writes), and a metadata failure must never look
 * like an approval failure. Per-asset failures are counted and logged; a
 * failure to even read the document context resolves with everything zero.
 *
 * Idempotent: it sets fields to computed values rather than appending, so
 * running it twice on the same file produces the same bytes' worth of
 * metadata. Re-approval overwrites with the new code, which is correct — the
 * old code has been superseded in `approval_codes` by then anyway.
 */
export async function embedApprovalMetadata(
  tenantId: number,
  documentId: number,
  approvalCode: string,
): Promise<EmbedResult> {
  const result: EmbedResult = { written: 0, skipped: 0, failed: 0 };
  try {
    const tdb = getTenantDb(rawDb, tenantId);

    // One query for the whole context. The country JOIN is on the CODE, not an
    // id: documents.target_country holds countries_in_scope.country_code.
    const doc = await tdb.get<DocContextRow>(
      `SELECT d.id, d.document_number, d.title, d.target_country,
              b.name AS brand_name,
              c.country_name AS country_name
         FROM documents d
         LEFT JOIN brands b ON b.id = d.brand_id
         LEFT JOIN countries_in_scope c ON c.country_code = d.target_country
        WHERE d.id = ?`,
      [documentId],
    );
    if (!doc) {
      logger.warn({ tenantId, documentId }, "pdf-metadata: document not found");
      return result;
    }

    const meta = buildPdfMetadata({
      approvalCode,
      brandName: doc.brand_name,
      // Prefer the human-readable country name, fall back to the raw code.
      country: doc.country_name ?? doc.target_country,
      documentNumber: doc.document_number,
      title: doc.title,
    });

    const assets = await tdb.all<AssetRow>(
      `SELECT id, file_name, mime_type, file_path, is_locked,
              watermarked_file_path, converted_pdf_path, conversion_status,
              storage_provider
         FROM assets WHERE document_id = ?`,
      [documentId],
    );

    for (const asset of assets) {
      const relPath = resolvePdfPath(asset);
      if (!relPath) {
        // Non-PDF primary asset: skip cleanly, as the feature is PDF-specific.
        // Logged at debug because on an image-heavy tenant this is the normal
        // case, not a problem to investigate.
        logger.debug(
          { tenantId, documentId, assetId: asset.id, mimeType: asset.mime_type },
          "pdf-metadata: not a PDF, skipped",
        );
        result.skipped++;
        continue;
      }

      try {
        const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);
        const bytes = await driver.read(relPath);

        // ignoreEncryption matches services/dam/metadata-extractor.ts: a
        // permissions-encrypted PDF is common in pharma source material and
        // refusing to read it would turn a normal file into a failure.
        //
        // updateMetadata:false is NOT optional here. It is a LOAD-time option
        // (pdf-lib's save() has no such option — checked against the installed
        // source, because the name reads like a save concern). With the default
        // `true`, pdf-lib runs updateInfoDict() during load, which stomps
        // Producer with its own string and resets ModDate before this code has
        // touched anything. Leaving it at the default would also mean every
        // approved file silently reports pdf-lib as its producer.
        const pdf = await PDFDocument.load(bytes, {
          ignoreEncryption: true,
          updateMetadata: false,
        });
        pdf.setTitle(meta.title);
        pdf.setSubject(meta.subject);
        pdf.setKeywords(meta.keywords);
        pdf.setProducer(meta.producer);
        pdf.setModificationDate(new Date());

        await driver.write(relPath, Buffer.from(await pdf.save()));
        result.written++;
      } catch (err) {
        // Per-asset containment: one unreadable PDF must not stop the rest.
        result.failed++;
        logger.error(
          { tenantId, documentId, assetId: asset.id, relPath, err: (err as Error).message },
          "pdf-metadata: embed failed",
        );
      }
    }
  } catch (err) {
    // Runner-level failure (context query, asset list). Swallowed on purpose —
    // see the contract above.
    logger.error(
      { tenantId, documentId, err: (err as Error).message },
      "pdf-metadata: runner failed",
    );
  }
  return result;
}
