// ---------------------------------------------------------------------------
// Shared document TEXT gathering for the AI pre-review agents (Features 1-5).
//
// One gatherer, used by:
//   * the deterministic terminology scan (Feature 1/2),
//   * the spelling & grammar agent (Feature 2),
//   * the phrase/safety agent (Feature 3),
//   * the document Q&A chat (Feature 4) and reviewer summary (Feature 5).
//
// Two properties matter and are the reason this is not inlined at each site:
//
//   1. SOURCE MARKERS. The combined text is not an anonymous blob — every
//      contributing piece is prefixed with a marker ([TITLE], [DESCRIPTION:x],
//      [CLAIM:12], [ASSET:3 p2]) and its character range is recorded. A finding
//      at offset N can therefore be turned back into a human location
//      ("Claim #12") without the model being asked to guess one.
//
//   2. PDF TEXT IS REUSED, NOT REIMPLEMENTED. services/claimScan.ts already
//      extracts per-page PDF text via pdfjs-dist (with its own mtime-keyed
//      cache) and already knows which rendition of an asset is the scannable
//      one (locked -> watermarked, Office -> converted PDF). Both are reused
//      verbatim here. Asset extraction is opt-in and time-budgeted because it
//      is the only genuinely slow part of building this context.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { extractPdfText, resolveScanPdfPath, type ScannableAssetRow } from "../claimScan.js";
import { getDriverForAsset, fetchToLocal } from "../storageConfig.js";

export interface TextSegment {
  /** Machine marker as it appears in `combined`, e.g. "[CLAIM:12]". */
  marker: string;
  /** Human-readable location shown to a reviewer, e.g. "Claim #12". */
  location: string;
  /** Broad bucket, useful for filtering findings. */
  source: "title" | "field" | "claim" | "asset";
  text: string;
  /** Character range of `text` (NOT the marker) inside `combined`. */
  start: number;
  end: number;
  claimId?: number;
  assetId?: number;
  page?: number;
}

export interface DocumentText {
  combined: string;
  segments: TextSegment[];
  assetsScanned: string[];
  assetsSkipped: { asset_id: number; file_name: string; reason: string }[];
}

interface GatherOptions {
  /** Extract text from the document's PDF-capable assets. Default false. */
  includeAssets?: boolean;
  /** Wall-clock budget for asset extraction only. Default 20s. */
  assetTimeBudgetMs?: number;
  maxPagesPerAsset?: number;
  /** Hard cap on the combined text handed to a model. Default 60k chars. */
  maxChars?: number;
}

const DEFAULT_ASSET_BUDGET_MS = 20_000;
const DEFAULT_MAX_PAGES = 40;
const DEFAULT_MAX_CHARS = 60_000;

class Builder {
  private parts: string[] = [];
  private len = 0;
  readonly segments: TextSegment[] = [];

  push(seg: Omit<TextSegment, "start" | "end">): void {
    const text = seg.text.trim();
    if (!text) return;
    const prefix = this.len === 0 ? `${seg.marker}\n` : `\n\n${seg.marker}\n`;
    this.parts.push(prefix);
    this.len += prefix.length;
    const start = this.len;
    this.parts.push(text);
    this.len += text.length;
    this.segments.push({ ...seg, text, start, end: this.len });
  }

  build(maxChars: number): { combined: string; segments: TextSegment[] } {
    const combined = this.parts.join("");
    if (combined.length <= maxChars) return { combined, segments: this.segments };
    // Truncating mid-segment would leave findings pointing past the end of the
    // text, so drop whole segments from the tail instead.
    const kept = this.segments.filter((s) => s.end <= maxChars);
    const cut = kept.length > 0 ? kept[kept.length - 1]!.end : 0;
    return { combined: combined.slice(0, cut), segments: kept };
  }
}

export async function gatherDocumentText(
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  opts: GatherOptions = {},
): Promise<DocumentText> {
  const b = new Builder();
  const assetsScanned: string[] = [];
  const assetsSkipped: { asset_id: number; file_name: string; reason: string }[] = [];

  const doc = await tdb.get<{ id: number; title: string; current_version_id: number | null }>(
    "SELECT id, title, current_version_id FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  b.push({ marker: "[TITLE]", location: "Title", source: "title", text: doc.title });

  // The "description / main content field" is not a fixed column in this
  // schema: document content lives in document_versions.data_json, keyed by
  // the object type's own field_definitions. Every non-empty string field is
  // taken, each as its own segment named after its slug.
  if (doc.current_version_id != null) {
    const v = await tdb.get<{ data_json: string }>(
      "SELECT data_json FROM document_versions WHERE id = ?",
      [doc.current_version_id],
    );
    if (v?.data_json) {
      try {
        const data = JSON.parse(v.data_json) as Record<string, unknown>;
        for (const [key, value] of Object.entries(data)) {
          if (typeof value !== "string" || !value.trim()) continue;
          b.push({
            marker: `[DESCRIPTION:${key}]`,
            location: `Field "${key}"`,
            source: "field",
            text: value,
          });
        }
      } catch {
        /* malformed data_json contributes no text */
      }
    }
  }

  const claims = await tdb.all<{ claim_id: number; claim_text: string; claim_type: string }>(
    `SELECT dc.claim_id, c.claim_text, c.claim_type
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ? ORDER BY dc.claim_id`,
    [documentId],
  );
  for (const c of claims) {
    b.push({
      marker: `[CLAIM:${c.claim_id}]`,
      location: `Claim #${c.claim_id} (${c.claim_type})`,
      source: "claim",
      text: c.claim_text,
      claimId: c.claim_id,
    });
  }

  if (opts.includeAssets) {
    const deadline = Date.now() + (opts.assetTimeBudgetMs ?? DEFAULT_ASSET_BUDGET_MS);
    const maxPages = opts.maxPagesPerAsset ?? DEFAULT_MAX_PAGES;
    // Latest version of each asset lineage only — same rule the claim scan uses.
    const assets = await tdb.all<ScannableAssetRow>(
      `SELECT a.id, a.file_name, a.file_path, a.watermarked_file_path,
              a.converted_pdf_path, a.conversion_status, a.is_locked, a.storage_provider
         FROM assets a
        WHERE a.document_id = ?
          AND a.asset_version = (
            SELECT MAX(v.asset_version) FROM assets v
             WHERE v.document_id = a.document_id
               AND COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
        ORDER BY a.id`,
      [documentId],
    );
    for (const asset of assets) {
      if (Date.now() > deadline) {
        assetsSkipped.push({ asset_id: asset.id, file_name: asset.file_name, reason: "time_budget_exceeded" });
        continue;
      }
      const relPath = resolveScanPdfPath(asset);
      if (!relPath) {
        assetsSkipped.push({ asset_id: asset.id, file_name: asset.file_name, reason: "no_pdf_rendition" });
        continue;
      }
      let local: { absPath: string; cleanup: () => void } | null = null;
      try {
        const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider ?? "local");
        local = await fetchToLocal(driver, relPath);
        const pages = (await extractPdfText(local.absPath)).slice(0, maxPages);
        assetsScanned.push(asset.file_name);
        for (const p of pages) {
          b.push({
            marker: `[ASSET:${asset.id} p${p.page}]`,
            location: `${asset.file_name}, page ${p.page}`,
            source: "asset",
            text: p.text,
            assetId: asset.id,
            page: p.page,
          });
        }
      } catch (err) {
        // An unreadable asset must never fail the whole pre-check.
        logger.warn(
          { err: (err as Error).message, assetId: asset.id, documentId },
          "ai document-content: asset text extraction failed",
        );
        assetsSkipped.push({ asset_id: asset.id, file_name: asset.file_name, reason: "extraction_failed" });
      } finally {
        local?.cleanup();
      }
    }
  }

  const { combined, segments } = b.build(opts.maxChars ?? DEFAULT_MAX_CHARS);
  return { combined, segments, assetsScanned, assetsSkipped };
}

/** The segment containing `offset` in `combined`, or null if it lands on a marker. */
export function segmentAt(dt: Pick<DocumentText, "segments">, offset: number): TextSegment | null {
  for (const s of dt.segments) {
    if (offset >= s.start && offset < s.end) return s;
  }
  return null;
}

/** A short window of text around [start, end), for showing a finding in context. */
export function contextSnippet(combined: string, start: number, end: number, pad = 60): string {
  const from = Math.max(0, start - pad);
  const to = Math.min(combined.length, end + pad);
  const prefix = from > 0 ? "…" : "";
  const suffix = to < combined.length ? "…" : "";
  return `${prefix}${combined.slice(from, to).replace(/\s+/g, " ").trim()}${suffix}`;
}
